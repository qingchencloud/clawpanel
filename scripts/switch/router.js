/**
 * 通用本地智能路由代理（Node Web / Headless 端）
 *
 * 特性：
 * - 仅监听 127.0.0.1 回环，校验本机令牌并拒绝浏览器 Origin（防 DNS Rebinding / CSRF）；
 * - 原生支持 Transfer-Encoding: chunked 与最大 64MB 请求体；
 * - 4 协议入口（Anthropic / OpenAI Chat / OpenAI Responses / Gemini）+ `/app/:appId/...` 归因；
 * - 官方通道（`clawpanel-official`）一等主线路与兜底支持 + 非白名单模型自动映射；
 * - 全矩阵 12 组跨协议实时 SSE 流转译 + 增量 UTF-8/行缓冲 + Prompt Cache 计费与渠道倍率；
 * - 翻译后执行 Rectifier、伪 200 拦截与 HalfOpen 探针 try/finally 防死锁；
 * - 全量元数据写入 `switch.db` 的 `request_logs`（不记录对话正文）。
 */
import http from 'node:http'
import { CircuitBreakerRegistry, isFailoverStatus } from './circuit-breaker.js'
import {
  normalizeRectifierConfig,
  rectifyRequest,
  detectFake200Error,
  detectFake200InSseChunk,
  matchCustomPricing,
  estimateCostWithCache,
} from './rectifier.js'
import { proxyAwareFetch, resolveOfficialProvider, resolveProviderApiKey } from './presets-net.js'
import { ensurePlatformWebForDir, getPlatformWebForDir } from '../platform-web.js'
import {
  resolveMappedModel,
  decodeRequestToIr,
  encodeIrToRequest,
  decodeResponseToIr,
  encodeIrToResponse,
  encodeIrToSseFrames,
  SseUsageSniffer,
  CrossProtocolSseTranslator,
} from './wire-codec.js'
import { apiKeyMask } from './db.js'

const MAX_BODY_BYTES = 64 * 1024 * 1024
const OFFICIAL_PROVIDER_ID = 'clawpanel-official'

function mapWireProtocol(raw) {
  if (raw === 'anthropic-messages') return 'anthropic-messages'
  if (raw === 'openai-responses' || raw === 'openai-chatgpt-responses' || raw === 'azure-openai-responses') {
    return 'openai-responses'
  }
  if (raw === 'google-generative-ai') return 'google-generative-ai'
  return 'openai-completions'
}

function queryLocalTodaySummary(store) {
  const startLocal = new Date()
  startLocal.setHours(0, 0, 0, 0)
  const endLocal = new Date(startLocal.getTime() + 86400_000)
  const r = store.db.prepare(
    `SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0) AS ok_count,
      COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0) AS avg_ttfb,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
      COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd,
      COALESCE(SUM(is_failover), 0) AS failovers
     FROM request_logs WHERE created_at >= ? AND created_at < ?`
  ).get(startLocal.toISOString(), endLocal.toISOString())
  const total = Number(r?.total || 0)
  const okCount = Number(r?.ok_count || 0)
  return {
    requests: total,
    successCount: okCount,
    successRate: total > 0 ? Math.round((okCount / total) * 1000) / 10 : 100.0,
    avgTtfbMs: Math.round(Number(r?.avg_ttfb || 0)),
    inputTokens: Number(r?.input_tokens || 0),
    outputTokens: Number(r?.output_tokens || 0),
    cacheReadTokens: Number(r?.cache_read_tokens || 0),
    cacheWriteTokens: Number(r?.cache_write_tokens || 0),
    estimatedCostUsd: Math.round(Number(r?.cost_usd || 0) * 10000) / 10000,
    failoverCount: Number(r?.failovers || 0),
  }
}

function readBodyBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体超过 64MB 上限'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function parseInboundRoute(rawUrl) {
  const url = new URL(rawUrl || '/', 'http://127.0.0.1')
  const pathname = url.pathname
  let appId = 'default'
  let rest = pathname
  const appMatch = pathname.match(/^\/app\/([a-zA-Z0-9_-]+)(\/.*)$/)
  if (appMatch) {
    appId = appMatch[1]
    rest = appMatch[2]
  }
  if (rest === '/health') return { kind: 'health', appId, url }
  if (rest === '/v1/models' || rest === '/models') return { kind: 'models', appId, url }
  if (rest === '/v1/messages' || rest === '/messages') {
    return { kind: 'chat', appId, protocol: 'anthropic-messages', url }
  }
  if (rest === '/v1/chat/completions' || rest === '/chat/completions') {
    return { kind: 'chat', appId, protocol: 'openai-completions', url }
  }
  if (rest === '/v1/responses' || rest === '/responses') {
    return { kind: 'chat', appId, protocol: 'openai-responses', url }
  }
  const gemMatch = rest.match(/^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/)
  if (gemMatch) {
    return {
      kind: 'chat',
      appId,
      protocol: 'google-generative-ai',
      modelFromPath: decodeURIComponent(gemMatch[1]),
      streamFromPath: gemMatch[2] === 'streamGenerateContent',
      url,
    }
  }
  return { kind: 'unknown', appId, rest, url }
}

function mergeBetaHeader(existing, incoming) {
  const parts = []
  const seen = new Set()
  for (const src of [existing, incoming]) {
    if (!src) continue
    for (const item of String(src).split(',')) {
      const t = item.trim()
      if (!t) continue
      const low = t.toLowerCase()
      if (!seen.has(low)) {
        seen.add(low)
        parts.push(t)
      }
    }
  }
  return parts.length ? parts.join(',') : ''
}

function buildUpstreamRequest(
  provider,
  rawProtocol,
  targetProtocol,
  resolvedApiKey,
  inboundHeaders,
  payloadObj,
  { stream = false } = {}
) {
  const base = String(provider.baseUrl || '').replace(/\/+$/, '')
  const headers = { 'content-type': 'application/json' }
  if (provider.providerConfig?.headers && typeof provider.providerConfig.headers === 'object') {
    for (const [k, v] of Object.entries(provider.providerConfig.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    }
  }
  for (const betaKey of ['anthropic-beta', 'openai-beta']) {
    const merged = mergeBetaHeader(headers[betaKey], inboundHeaders?.[betaKey])
    if (merged) headers[betaKey] = merged
  }

  let url
  if (targetProtocol === 'anthropic-messages') {
    url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    if (resolvedApiKey) headers['x-api-key'] = resolvedApiKey
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01'
  } else if (targetProtocol === 'openai-responses') {
    url = `${base}/responses`
    if (resolvedApiKey) {
      if (rawProtocol === 'azure-openai-responses') headers['api-key'] = resolvedApiKey
      else headers.authorization = `Bearer ${resolvedApiKey}`
    }
  } else if (targetProtocol === 'google-generative-ai') {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
    const sep = action.includes('?') ? '&' : '?'
    const keyPart = resolvedApiKey ? `${sep}key=${encodeURIComponent(resolvedApiKey)}` : ''
    url = `${base}/models/${encodeURIComponent(payloadObj.model || provider.defaultModel || '')}:${action}${keyPart}`
  } else {
    url = `${base}/chat/completions`
    if (resolvedApiKey) headers.authorization = `Bearer ${resolvedApiKey}`
  }
  const sendBody = targetProtocol === 'google-generative-ai'
    ? (() => { const copy = { ...payloadObj }; delete copy.model; return copy })()
    : payloadObj
  return { url, headers, body: JSON.stringify(sendBody) }
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.headersSent) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(data))
}

function extractClientToken(req, url) {
  const auth = String(req.headers.authorization || '')
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  if (req.headers['x-api-key']) return String(req.headers['x-api-key']).trim()
  if (req.headers['x-goog-api-key']) return String(req.headers['x-goog-api-key']).trim()
  return url.searchParams.get('key') || ''
}

function rewriteOfficialModel(mappedModel, binding, officialProvider) {
  const eligible = (officialProvider.models || []).map(m => m?.id).filter(Boolean)
  if (eligible.length) {
    if (mappedModel && eligible.includes(mappedModel)) return mappedModel
    if (binding?.activeModelId && eligible.includes(binding.activeModelId)) return binding.activeModelId
    if (officialProvider.defaultModel && eligible.includes(officialProvider.defaultModel)) {
      return officialProvider.defaultModel
    }
    return eligible[0]
  }
  if (officialProvider.defaultModel && !String(mappedModel || '').startsWith('official/')) {
    return officialProvider.defaultModel
  }
  return mappedModel
}

async function readChunkWithTimeout(reader, timeoutMs) {
  let timer = null
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('stream timeout'), { code: 'TIMEOUT' })), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export class LocalRouter {
  constructor(store, { platformWeb = null } = {}) {
    this.store = store
    this.platformWeb = platformWeb
    this.server = null
    this.port = 0
    this.running = false
    const settings = store.getRouterSettings()
    this.breakers = new CircuitBreakerRegistry({
      threshold: settings.failoverThreshold,
      cooldownSecs: settings.cooldownSecs,
    })
  }

  setPlatformWeb(platformWeb) {
    this.platformWeb = platformWeb || null
  }

  _resolveOfficialFromVault() {
    const pw = this.platformWeb
      || getPlatformWebForDir(this.store?.openclawDir)
      || ensurePlatformWebForDir(this.store?.openclawDir)
    return pw?.getOfficialRouterProvider?.() || null
  }

  getStatus() {
    const settings = this.store.getRouterSettings()
    const port = this.running ? this.port : settings.port
    return {
      running: this.running,
      port,
      configuredPort: settings.port,
      baseUrl: `http://127.0.0.1:${port}`,
      tokenMask: apiKeyMask(settings.token),
      autoStart: settings.autoStart,
      failoverThreshold: settings.failoverThreshold,
      cooldownSecs: settings.cooldownSecs,
      today: queryLocalTodaySummary(this.store),
      breakers: this.breakers.snapshot(),
    }
  }

  reloadSettings() {
    const s = this.store.getRouterSettings()
    this.breakers.configure({ threshold: s.failoverThreshold, cooldownSecs: s.cooldownSecs })
  }

  async start(preferredPort = null) {
    const settings = this.store.getRouterSettings()
    const targetPort = preferredPort ?? settings.port
    if (this.running && this.port === targetPort) return this.getStatus()
    if (this.running) await this.stop()

    this.reloadSettings()
    const server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch(err => {
        sendJson(res, err?.statusCode || 500, { error: { message: err?.message || 'router internal error' } })
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(targetPort, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    this.server = server
    this.port = typeof addr === 'object' && addr ? addr.port : targetPort
    this.running = true
    return this.getStatus()
  }

  async stop() {
    if (!this.server) {
      this.running = false
      return this.getStatus()
    }
    const srv = this.server
    this.server = null
    this.running = false
    await new Promise(resolve => srv.close(() => resolve()))
    return this.getStatus()
  }

  _resolveCandidates(appId) {
    const allProviders = this.store.listProvidersPrivate().filter(p => p.enabled && p.baseUrl)
    const byId = new Map(allProviders.map(p => [p.id, p]))
    const binding = this.store.getAppBinding(appId)
    const needOfficial = Boolean(
      binding?.activeProviderId === OFFICIAL_PROVIDER_ID
      || binding?.officialFallback
      || (binding?.failoverEnabled !== false && Array.isArray(binding?.failoverChain) && binding.failoverChain.includes(OFFICIAL_PROVIDER_ID))
      || binding?.routeMode === 'aggregate'
      || !allProviders.length
    )
    const officialProv = needOfficial
      ? (resolveOfficialProvider(this.store) || this._resolveOfficialFromVault())
      : null
    if (officialProv) byId.set(OFFICIAL_PROVIDER_ID, officialProv)

    const ordered = []
    const seen = new Set()
    const push = id => {
      if (!id || seen.has(id)) return
      const p = byId.get(id)
      if (p) { seen.add(id); ordered.push(p) }
    }
    if (binding?.activeProviderId) push(binding.activeProviderId)
    if (binding?.failoverEnabled !== false && Array.isArray(binding?.failoverChain)) {
      for (const id of binding.failoverChain) push(id)
    }
    if (binding?.routeMode === 'aggregate') {
      for (const p of allProviders) push(p.id)
      push(OFFICIAL_PROVIDER_ID)
    }
    if (binding?.officialFallback) push(OFFICIAL_PROVIDER_ID)
    if (!ordered.length) {
      for (const p of allProviders) push(p.id)
      if (!ordered.length) push(OFFICIAL_PROVIDER_ID)
    }
    return { binding, candidates: ordered }
  }

  _recordTrafficLog(entry, provider) {
    const inputTokens = Number(entry.inputTokens || 0)
    const outputTokens = Number(entry.outputTokens || 0)
    const cacheReadTokens = Number(entry.cacheReadTokens || 0)
    const cacheWriteTokens = Number(entry.cacheWriteTokens || 0)
    let estimatedCostUsd = Number(entry.estimatedCostUsd || 0)
    if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0) {
      const pricingRows = this.store.listModelPricing()
      const custom = matchCustomPricing(entry.modelId, pricingRows)
      const mult = provider?.costMultiplier ?? 1.0
      estimatedCostUsd = estimateCostWithCache(
        entry.modelId,
        { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
        custom,
        mult
      )
    }
    this.store.insertTrafficLog({
      ...entry,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      estimatedCostUsd,
    })
  }

  async _handleRequest(req, res) {
    const route = parseInboundRoute(req.url)
    if (req.headers.origin) {
      return sendJson(res, 403, { error: { code: 'origin_denied', message: 'Browser origin is not allowed on local router' } })
    }
    if (route.kind === 'health') {
      return sendJson(res, 200, { ok: true, port: this.port, app: 'clawpanel-switch-router' })
    }
    const settings = this.store.getRouterSettings()
    const clientToken = extractClientToken(req, route.url)
    if (settings.token && clientToken !== settings.token) {
      return sendJson(res, 401, { error: { code: 'unauthorized', message: 'Invalid local router token' } })
    }

    const { binding, candidates } = this._resolveCandidates(route.appId)
    const isAggregate = binding?.routeMode === 'aggregate'
    if (route.kind === 'models') {
      const models = []
      const seen = new Set()
      for (const p of candidates) {
        const ids = (p.models || []).map(m => m?.id).filter(Boolean)
        if (!ids.length && p.defaultModel) ids.push(p.defaultModel)
        for (const id of ids) {
          if (!seen.has(id)) {
            seen.add(id)
            models.push({ id, object: 'model', owned_by: p.name })
          }
          if (isAggregate) {
            const qualified = `${p.id}/${id}`
            if (!seen.has(qualified)) {
              seen.add(qualified)
              models.push({ id: qualified, object: 'model', owned_by: p.name, provider_id: p.id })
            }
          }
        }
      }
      return sendJson(res, 200, { object: 'list', data: models })
    }

    if (route.kind !== 'chat' || req.method !== 'POST') {
      return sendJson(res, 404, { error: { code: 'not_found', message: 'Unsupported local router endpoint' } })
    }
    if (!candidates.length) {
      const isOfficialPrimary = binding?.activeProviderId === OFFICIAL_PROVIDER_ID
      return sendJson(res, 503, {
        error: {
          code: isOfficialPrimary ? 'official_unavailable' : 'no_provider',
          message: isOfficialPrimary
            ? 'ClawPanel 官方通道尚未在当前节点的 clawpanel.json 中配置令牌'
            : '没有可用的上游模型渠道，请在 ClawPanel 线路与路由页添加',
        },
      })
    }

    const rawBuf = await readBodyBuffer(req)
    let incomingBody
    try {
      incomingBody = JSON.parse(rawBuf.toString('utf8'))
    } catch {
      return sendJson(res, 400, { error: { code: 'invalid_json', message: 'Request body must be valid JSON' } })
    }

    const inboundProto = route.protocol
    const rectifierCfg = normalizeRectifierConfig(this.store.getMetaJson('router_rectifier'))
    const isStream = inboundProto === 'google-generative-ai'
      ? Boolean(route.streamFromPath)
      : Boolean(incomingBody.stream)
    const requestedModel = route.modelFromPath || incomingBody.model || ''
    const { effectiveModel, orderedCandidates } = (isAggregate && requestedModel)
      ? selectAggregateCandidates(requestedModel, candidates, binding)
      : { effectiveModel: requestedModel, orderedCandidates: candidates }
    const startedAt = Date.now()

    const available = orderedCandidates.filter(p => this.breakers.canAttempt(p.id))
    const allOpenForced = available.length === 0
    const attemptList = available.length ? available : [orderedCandidates[0]]

    const firstByteMs = rectifierCfg.firstByteTimeoutSecs * 1000
    const streamIdleMs = rectifierCfg.streamIdleTimeoutSecs * 1000
    const primaryIsOfficial = binding?.activeProviderId === OFFICIAL_PROVIDER_ID
    const officialFallbackEnabled = Boolean(binding?.officialFallback)

    let lastStatus = 502
    let lastErrorCode = 'upstream_unavailable'
    let lastErrorMsg = 'All upstream providers failed'
    let lastProvider = attemptList[0]
    let lastUpstreamProto = attemptList[0].protocol

    for (let idx = 0; idx < attemptList.length; idx++) {
      const provider = attemptList[idx]
      const isFailover = idx > 0
      const isOfficial = provider.id === OFFICIAL_PROVIDER_ID
      const isOfficialFallbackHit = isOfficial && (isFailover || (!primaryIsOfficial && officialFallbackEnabled))
      const rawProto = provider.protocol || 'openai-completions'
      const upstreamProto = mapWireProtocol(rawProto)
      const nextIsOfficialFallback = attemptList[idx + 1]?.id === OFFICIAL_PROVIDER_ID && officialFallbackEnabled
      const canFailoverNext = (idx + 1 < attemptList.length) && (binding?.failoverEnabled !== false || nextIsOfficialFallback)

      let mappedModel = resolveMappedModel(effectiveModel, binding, provider)
      if (isOfficial) mappedModel = rewriteOfficialModel(mappedModel, binding, provider)
      lastProvider = provider
      lastUpstreamProto = upstreamProto

      let settled = allOpenForced
      try {
        const usePlatformDpop = isOfficial && provider.authMode === 'platform_dpop' && provider._platformWeb
        let resolvedKey = ''
        if (!usePlatformDpop) {
          try {
            resolvedKey = resolveProviderApiKey(provider, this.store?.openclawDir || '')
          } catch (err) {
            lastStatus = 502
            lastErrorCode = 'secret_ref_unresolved'
            lastErrorMsg = String(err?.message || err).slice(0, 240)
            this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
            settled = true
            if (canFailoverNext) continue
            break
          }
        }

        const passthrough = inboundProto === upstreamProto
        const useLiveSseTranslation = !passthrough && isStream
        let upstreamPayload
        if (passthrough) {
          const copy = { ...incomingBody }
          if (mappedModel) copy.model = mappedModel
          upstreamPayload = rectifyRequest(upstreamProto, copy, rectifierCfg).body
        } else {
          const preRectified = rectifyRequest(inboundProto, incomingBody, rectifierCfg).body
          const ir = decodeRequestToIr(inboundProto, preRectified, {
            modelFromPath: route.modelFromPath,
            streamFromPath: route.streamFromPath,
          })
          ir.model = mappedModel || ir.model || provider.defaultModel
          ir.stream = isStream
          const encoded = encodeIrToRequest(upstreamProto, ir)
          upstreamPayload = rectifyRequest(upstreamProto, encoded, rectifierCfg).body
        }

        const attemptStart = Date.now()
        const fetchAbort = new AbortController()
        const firstByteTimer = setTimeout(() => fetchAbort.abort(), firstByteMs)
        const onPreDisconnect = () => fetchAbort.abort()
        res.on('close', onPreDisconnect)

        let upstreamResp
        try {
          if (usePlatformDpop) {
            upstreamResp = await provider._platformWeb.dispatchOfficialChat(upstreamPayload, {
              runtime: route.appId || 'openclaw',
              signal: fetchAbort.signal,
              fetchFn: (url, init) => proxyAwareFetch(this.store, url, {
                ...init,
                connectTimeoutMs: Math.min(firstByteMs, 15000),
              }),
            })
          } else {
            const upstreamReq = buildUpstreamRequest(
              provider,
              rawProto,
              upstreamProto,
              resolvedKey,
              req.headers,
              upstreamPayload,
              { stream: isStream }
            )
            upstreamResp = await proxyAwareFetch(this.store, upstreamReq.url, {
              method: 'POST',
              headers: upstreamReq.headers,
              body: upstreamReq.body,
              signal: fetchAbort.signal,
              connectTimeoutMs: Math.min(firstByteMs, 15000),
            })
          }
        } catch (err) {
          clearTimeout(firstByteTimer)
          res.off('close', onPreDisconnect)
          if (res.destroyed || req.destroyed) {
            // 客户端提前断开连接：释放探针但不算上游错误
            break
          }
          const isTimeout = err?.name === 'AbortError'
          lastStatus = isTimeout ? 504 : 502
          lastErrorCode = isTimeout ? 'first_byte_timeout' : 'connect_error'
          lastErrorMsg = isTimeout ? `上游首字节响应超时 (${rectifierCfg.firstByteTimeoutSecs}s)` : String(err?.message || err).slice(0, 240)
          this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
          settled = true
          if (canFailoverNext) continue
          break
        }
        clearTimeout(firstByteTimer)
        res.off('close', onPreDisconnect)

        const ttfbMs = Date.now() - attemptStart

        if (!upstreamResp.ok) {
          const errText = await upstreamResp.text().catch(() => '')
          lastStatus = upstreamResp.status
          lastErrorCode = `http_${upstreamResp.status}`
          lastErrorMsg = errText.slice(0, 300) || `HTTP ${upstreamResp.status}`
          if (isFailoverStatus(upstreamResp.status)) {
            this.breakers.recordFailure(provider.id, {
              immediateOpen: upstreamResp.status === 401 || upstreamResp.status === 403,
              error: lastErrorMsg,
            })
          }
          settled = true
          if (canFailoverNext && isFailoverStatus(upstreamResp.status)) continue
          this._recordTrafficLog({
            appId: route.appId,
            providerId: provider.id,
            providerName: provider.name,
            modelId: mappedModel,
            inboundProto,
            upstreamProto,
            statusCode: upstreamResp.status,
            ttfbMs,
            totalMs: Date.now() - startedAt,
            isFailover,
            isOfficialFallback: isOfficialFallbackHit,
            errorCode: lastErrorCode,
            errorSummary: lastErrorMsg,
          }, provider)
          res.writeHead(upstreamResp.status, {
            'Content-Type': upstreamResp.headers.get('content-type') || 'application/json; charset=utf-8',
            'X-ClawPanel-Provider': provider.id,
            ...(isFailover ? { 'X-ClawPanel-Failover': 'true' } : {}),
          })
          res.end(errText)
          return
        }

        const metaHeaders = {
          'X-ClawPanel-Provider': provider.id,
          'X-ClawPanel-Model': mappedModel,
          ...(isFailover ? { 'X-ClawPanel-Failover': 'true' } : {}),
          ...(isOfficialFallbackHit ? { 'X-ClawPanel-Route-Fallback': 'official' } : {}),
        }
        const ct = upstreamResp.headers.get('content-type') || ''
        const isJsonResp = ct.toLowerCase().includes('application/json')

        // 流式分支：先窥探首包检测伪 200 错误，再提交 recordSuccess() 与 HTTP 200 响应头
        if (isStream && !isJsonResp && upstreamResp.body) {
          const reader = upstreamResp.body.getReader()
          const firstChunks = []
          const probeDecoder = new TextDecoder()
          let probeText = ''
          let streamErr = null

          while (true) {
            let chunkRes
            try {
              chunkRes = await readChunkWithTimeout(reader, firstByteMs)
            } catch (err) {
              const isTimeout = err?.code === 'TIMEOUT'
              streamErr = {
                status: isTimeout ? 504 : 502,
                code: isTimeout ? 'first_byte_timeout' : 'stream_error',
                message: isTimeout ? `上游流式首包超时 (${rectifierCfg.firstByteTimeoutSecs}s)` : String(err?.message || err),
              }
              break
            }
            if (chunkRes.done) {
              if (!firstChunks.length) {
                streamErr = { status: 502, code: 'empty_stream', message: '上游返回空流式响应' }
              }
              break
            }
            if (!chunkRes.value?.length) continue
            firstChunks.push(chunkRes.value)
            if (probeText.length < 16384) {
              probeText += probeDecoder.decode(chunkRes.value, { stream: true })
            }
            const trimmed = probeText.trimStart()
            if (trimmed.startsWith('{') && probeText.length < 16384) {
              try { JSON.parse(trimmed) } catch { continue }
            }
            if (rectifierCfg.enabled && rectifierCfg.detectFake200Error) {
              const fakeErr = detectFake200InSseChunk(probeText)
              if (fakeErr) {
                streamErr = { status: 502, code: 'fake_200_error', message: fakeErr }
              }
            }
            break
          }

          if (streamErr) {
            reader.cancel().catch(() => {})
            lastStatus = streamErr.status
            lastErrorCode = streamErr.code
            lastErrorMsg = streamErr.message
            this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
            settled = true
            if (canFailoverNext) continue
            this._recordTrafficLog({
              appId: route.appId,
              providerId: provider.id,
              providerName: provider.name,
              modelId: mappedModel,
              inboundProto,
              upstreamProto,
              statusCode: lastStatus,
              ttfbMs,
              totalMs: Date.now() - startedAt,
              isFailover,
              isOfficialFallback: isOfficialFallbackHit,
              errorCode: lastErrorCode,
              errorSummary: lastErrorMsg,
            }, provider)
            return sendJson(res, lastStatus, { error: { code: lastErrorCode, message: lastErrorMsg } }, metaHeaders)
          }

          // 首包确认健康：标记熔断成功，提交探针守卫
          this.breakers.recordSuccess(provider.id)
          settled = true

          res.writeHead(200, {
            'Content-Type': passthrough ? (ct || 'text/event-stream; charset=utf-8') : 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            ...metaHeaders,
          })

          let clientAborted = false
          const onClientClose = () => {
            if (!res.writableEnded) {
              clientAborted = true
              reader.cancel().catch(() => {})
            }
          }
          res.on('close', onClientClose)

          let midErrCode = ''
          let midErrMsg = ''
          const sniffer = passthrough ? new SseUsageSniffer(inboundProto) : null
          const translator = useLiveSseTranslation ? new CrossProtocolSseTranslator(upstreamProto, inboundProto, mappedModel) : null

          try {
            for (const c of firstChunks) {
              if (passthrough) {
                sniffer.pushBytes(c)
                res.write(c)
              } else {
                for (const frame of translator.pushBytes(c)) res.write(frame)
              }
            }
            while (!clientAborted) {
              const { done, value } = await readChunkWithTimeout(reader, streamIdleMs)
              if (done) break
              if (passthrough) {
                sniffer.pushBytes(value)
                res.write(value)
              } else {
                for (const frame of translator.pushBytes(value)) res.write(frame)
              }
            }
            if (!clientAborted && !passthrough) {
              for (const frame of translator.finish()) res.write(frame)
            }
          } catch (err) {
            if (!clientAborted) {
              const isTimeout = err?.code === 'TIMEOUT'
              midErrCode = isTimeout ? 'stream_idle_timeout' : 'stream_error'
              midErrMsg = isTimeout ? `流式空闲超时 (${rectifierCfg.streamIdleTimeoutSecs}s)` : String(err?.message || err).slice(0, 240)
            }
          } finally {
            res.off('close', onClientClose)
            if (sniffer) sniffer.finish()
            if (!res.writableEnded) res.end()
            const usage = passthrough ? sniffer.usage : translator.usage
            this._recordTrafficLog({
              appId: route.appId,
              providerId: provider.id,
              providerName: provider.name,
              modelId: mappedModel,
              inboundProto,
              upstreamProto,
              statusCode: clientAborted ? 499 : (midErrCode ? 502 : 200),
              ttfbMs,
              totalMs: Date.now() - startedAt,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              isFailover,
              isOfficialFallback: isOfficialFallbackHit,
              errorCode: clientAborted ? 'client_aborted' : midErrCode,
              errorSummary: clientAborted ? '客户端主动断开连接' : midErrMsg,
            }, provider)
          }
          return
        }

        // 非流式直通 / 流式收到 JSON 错体 / 跨协议单次响应
        let respText = ''
        const bodyTimer = setTimeout(() => fetchAbort.abort(), firstByteMs)
        try {
          respText = await upstreamResp.text()
        } catch (err) {
          clearTimeout(bodyTimer)
          const isTimeout = err?.name === 'AbortError'
          lastStatus = isTimeout ? 504 : 502
          lastErrorCode = isTimeout ? 'body_timeout' : 'read_body_error'
          lastErrorMsg = isTimeout ? '读取上游响应正文超时' : String(err?.message || err).slice(0, 240)
          this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
          settled = true
          if (canFailoverNext) continue
          break
        } finally {
          clearTimeout(bodyTimer)
        }
        if (rectifierCfg.enabled && rectifierCfg.detectFake200Error) {
          const fakeErr = detectFake200Error(respText)
          if (fakeErr) {
            lastStatus = 502
            lastErrorCode = 'fake_200_error'
            lastErrorMsg = fakeErr
            this.breakers.recordFailure(provider.id, { error: fakeErr })
            settled = true
            if (canFailoverNext) continue
            this._recordTrafficLog({
              appId: route.appId,
              providerId: provider.id,
              providerName: provider.name,
              modelId: mappedModel,
              inboundProto,
              upstreamProto,
              statusCode: 502,
              ttfbMs,
              totalMs: Date.now() - startedAt,
              isFailover,
              isOfficialFallback: isOfficialFallbackHit,
              errorCode: lastErrorCode,
              errorSummary: lastErrorMsg,
            }, provider)
            return sendJson(res, 502, { error: { code: lastErrorCode, message: lastErrorMsg } }, metaHeaders)
          }
        }

        this.breakers.recordSuccess(provider.id)
        settled = true

        let respJson = null
        try { respJson = JSON.parse(respText) } catch {}

        if (passthrough) {
          const ir = respJson ? decodeResponseToIr(inboundProto, respJson) : null
          const usage = ir?.usage || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
          this._recordTrafficLog({
            appId: route.appId,
            providerId: provider.id,
            providerName: provider.name,
            modelId: mappedModel,
            inboundProto,
            upstreamProto,
            statusCode: 200,
            ttfbMs,
            totalMs: Date.now() - startedAt,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            isFailover,
            isOfficialFallback: isOfficialFallbackHit,
          }, provider)
          if (isStream) {
            const sseIr = ir || { id: 'msg', model: mappedModel, text: '', reasoning: '', toolCalls: [], stopReason: 'end_turn', usage }
            if (!sseIr.model) sseIr.model = mappedModel
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              ...metaHeaders,
            })
            for (const frame of encodeIrToSseFrames(inboundProto, sseIr)) res.write(frame)
            res.end()
            return
          }
          res.writeHead(200, {
            'Content-Type': ct || 'application/json; charset=utf-8',
            ...metaHeaders,
          })
          res.end(respText)
          return
        }

        const ir = decodeResponseToIr(upstreamProto, respJson || {})
        if (!ir.model) ir.model = mappedModel
        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            ...metaHeaders,
          })
          for (const frame of encodeIrToSseFrames(inboundProto, ir)) res.write(frame)
          res.end()
        } else {
          sendJson(res, 200, encodeIrToResponse(inboundProto, ir), metaHeaders)
        }
        this._recordTrafficLog({
          appId: route.appId,
          providerId: provider.id,
          providerName: provider.name,
          modelId: mappedModel,
          inboundProto,
          upstreamProto,
          statusCode: 200,
          ttfbMs,
          totalMs: Date.now() - startedAt,
          inputTokens: ir.usage.inputTokens,
          outputTokens: ir.usage.outputTokens,
          cacheReadTokens: ir.usage.cacheReadTokens,
          cacheWriteTokens: ir.usage.cacheWriteTokens,
          isFailover,
          isOfficialFallback: isOfficialFallbackHit,
        }, provider)
        return
      } finally {
        if (!settled) this.breakers.releaseProbe(provider.id)
      }
    }

    // 全部候选连接失败
    const lastIsOfficialFb = lastProvider.id === OFFICIAL_PROVIDER_ID && !primaryIsOfficial
    this._recordTrafficLog({
      appId: route.appId,
      providerId: lastProvider.id,
      providerName: lastProvider.name,
      modelId: requestedModel,
      inboundProto,
      upstreamProto: lastUpstreamProto,
      statusCode: lastStatus,
      ttfbMs: Date.now() - startedAt,
      totalMs: Date.now() - startedAt,
      isFailover: attemptList.length > 1,
      isOfficialFallback: lastIsOfficialFb,
      errorCode: lastErrorCode,
      errorSummary: lastErrorMsg,
    }, lastProvider)
    sendJson(res, lastStatus, { error: { code: lastErrorCode, message: lastErrorMsg } })
  }
}

/** 聚合模式模型路由解析：支持 tierModels 映射，精确匹配后不追加不匹配渠道 */
function selectAggregateCandidates(requestedModel, candidates, binding = null) {
  const slashIdx = String(requestedModel || '').indexOf('/')
  if (slashIdx > 0) {
    const pid = requestedModel.slice(0, slashIdx)
    const idx = candidates.findIndex(p => p.id === pid)
    if (idx >= 0) {
      return {
        effectiveModel: requestedModel.slice(slashIdx + 1),
        orderedCandidates: [candidates[idx]],
      }
    }
  }
  const mappedTarget = resolveMappedModel(requestedModel, binding, null)
  const reqLow = String(requestedModel || '').trim().toLowerCase()
  const mapLow = String(mappedTarget || '').trim().toLowerCase()
  const exact = candidates.filter(p => {
    const defLow = String(p.defaultModel || '').toLowerCase()
    const match = id => {
      const low = String(id || '').toLowerCase()
      return low === reqLow || (mapLow && low === mapLow)
    }
    return match(defLow) || (Array.isArray(p.models) && p.models.some(m => match(typeof m === 'string' ? m : m?.id)))
  })
  return {
    effectiveModel: requestedModel,
    orderedCandidates: exact.length ? exact : candidates,
  }
}
