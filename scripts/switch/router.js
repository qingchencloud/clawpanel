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
import crypto from 'node:crypto'
import http from 'node:http'
import { CircuitBreakerRegistry, isFailoverStatus } from './circuit-breaker.js'
import {
  normalizeRectifierConfig,
  rectifyRequest,
  detectFake200Error,
  detectFake200InSseChunk,
  matchCustomPricing,
  estimateCostWithCache,
  isExplicitNonThinkingModel,
  sanitizeErrorText,
} from './rectifier.js'
import {
  proxyAwareFetch,
  resolveOfficialProvider,
  resolveProviderApiKey,
  validateOutboundUrl,
} from './presets-net.js'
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

function constantTimeTokenEq(expected, actual) {
  if (!expected || !actual) return false
  const a = crypto.createHash('sha256').update(String(expected), 'utf8').digest()
  const b = crypto.createHash('sha256').update(String(actual), 'utf8').digest()
  return crypto.timingSafeEqual(a, b)
}

function isValidLoopbackHost(hostHeader) {
  const s = String(hostHeader || '').trim()
  if (!s || /[\s@/?#]/.test(s)) return false
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end < 0) return false
    const inner = s.slice(1, end)
    if (inner !== '::1') return false
    const rest = s.slice(end + 1)
    if (!rest) return true
    if (!rest.startsWith(':')) return false
    const port = Number(rest.slice(1))
    return Number.isInteger(port) && port >= 1 && port <= 65535
  }
  const colonIdx = s.indexOf(':')
  let hostPart = s
  if (colonIdx >= 0) {
    const portStr = s.slice(colonIdx + 1)
    if (portStr.includes(':') || !/^\d+$/.test(portStr)) return false
    const port = Number(portStr)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
    hostPart = s.slice(0, colonIdx)
  }
  return hostPart === '127.0.0.1' || hostPart.toLowerCase() === 'localhost'
}

/** 校验本地请求入口安全门禁：合法回环 Host + 拦截浏览器 Origin 与 Fetch Metadata 跨站头 */
function checkRequestSecurity(req, isHealth) {
  const hostHeader = req.headers.host
  if (!hostHeader || Array.isArray(hostHeader) || String(hostHeader).includes(',') || !isValidLoopbackHost(hostHeader)) {
    return {
      status: 403,
      code: 'host_denied',
      message: 'Non-loopback Host header is not allowed on local router',
    }
  }
  if (req.headers.origin) {
    return {
      status: 403,
      code: 'origin_denied',
      message: 'Browser origin is not allowed on local router',
    }
  }
  const sfs = req.headers['sec-fetch-site']
  if (sfs && (!isHealth || String(sfs).trim().toLowerCase() !== 'none')) {
    return {
      status: 403,
      code: 'cross_site_denied',
      message: 'Browser cross-site request is not allowed on local router',
    }
  }
  const sfm = req.headers['sec-fetch-mode']
  if (sfm) {
    const mode = String(sfm).trim().toLowerCase()
    // Node.js undici fetch() 会自动附带 Sec-Fetch-Mode: cors（无 Origin 与 Sec-Fetch-Site），
    // 仅放行 cors，真实浏览器的 cors 请求会被 Origin / Sec-Fetch-Site / Sec-Fetch-Dest 拦截
    const allowedMode = isHealth ? (mode === 'navigate' || mode === 'cors') : mode === 'cors'
    if (!allowedMode) {
      return {
        status: 403,
        code: 'browser_fetch_denied',
        message: 'Browser fetch request is not allowed on local router',
      }
    }
  }
  if (!isHealth && req.headers['sec-fetch-dest']) {
    return {
      status: 403,
      code: 'browser_fetch_denied',
      message: 'Browser fetch request is not allowed on local router',
    }
  }
  return null
}

/** 检查流式首包窥探是否已接收到至少一个完整有效载荷（跳过 : keepalive 注释行与空行） */
function hasCompleteFirstSsePayload(probeText) {
  const trimmed = String(probeText || '').trimStart()
  if (!trimmed) return false
  if (trimmed.startsWith('{')) {
    try {
      JSON.parse(trimmed)
      return true
    } catch {
      return false
    }
  }
  const dataLines = []
  for (const seg of String(probeText || '').split('\n')) {
    const line = seg.replace(/\r$/, '')
    if (!line.trim()) {
      if (dataLines.length > 0) return true
      continue
    }
    if (line.startsWith(':')) continue
    const ls = line.trimStart()
    if (ls.startsWith('data:')) {
      const rest = ls.slice(5)
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
      const joined = dataLines.join('\n').trim()
      if (joined === '[DONE]') return true
      try {
        JSON.parse(joined)
        return true
      } catch {}
    }
  }
  return false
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

function filterInboundAnthropicBeta(incoming, resolvedApiKey, authMode, targetModel, thinkingEnabled) {
  if (!incoming) return ''
  const allowOauth = String(resolvedApiKey || '').startsWith('sk-ant-oat')
    || String(authMode || '').toLowerCase() === 'oauth'
  const allowThinking = Boolean(thinkingEnabled) && !isExplicitNonThinkingModel(targetModel)
  const kept = []
  for (const raw of String(incoming).split(',')) {
    const t = raw.trim()
    if (!t) continue
    const low = t.toLowerCase()
    if (low.startsWith('oauth-') && !allowOauth) continue
    if (!allowThinking && (low.includes('interleaved-thinking') || low.includes('thinking'))) continue
    kept.push(t)
  }
  return kept.join(',')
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
  const cleanKey = String(resolvedApiKey || '').trim()
  if (/[\r\n]/.test(cleanKey)) {
    throw new Error('API Key 包含非法换行控制字符')
  }
  const base = String(provider.baseUrl || '').replace(/\/+$/, '')
  const headers = { 'content-type': 'application/json' }
  if (provider.providerConfig?.headers && typeof provider.providerConfig.headers === 'object') {
    for (const [k, v] of Object.entries(provider.providerConfig.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    }
  }
  const thinkingEnabled = Boolean(
    payloadObj?.thinking?.type === 'enabled' || payloadObj?.thinking?.type === 'adaptive'
  )
  if (targetProtocol === 'anthropic-messages') {
    const filteredBeta = filterInboundAnthropicBeta(
      inboundHeaders?.['anthropic-beta'],
      cleanKey,
      provider.authMode,
      payloadObj?.model || provider.defaultModel || '',
      thinkingEnabled
    )
    const merged = mergeBetaHeader(headers['anthropic-beta'], filteredBeta)
    if (merged) headers['anthropic-beta'] = merged
  } else if (targetProtocol === 'openai-completions' || targetProtocol === 'openai-responses') {
    const merged = mergeBetaHeader(headers['openai-beta'], inboundHeaders?.['openai-beta'])
    if (merged) headers['openai-beta'] = merged
  }

  let url
  if (targetProtocol === 'anthropic-messages') {
    url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    if (cleanKey) headers['x-api-key'] = cleanKey
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01'
  } else if (targetProtocol === 'openai-responses') {
    url = `${base}/responses`
    if (cleanKey) {
      if (rawProtocol === 'azure-openai-responses') headers['api-key'] = cleanKey
      else headers.authorization = `Bearer ${cleanKey}`
    }
  } else if (targetProtocol === 'google-generative-ai') {
    // 禁止通过 URL 查询参数 ?key= 传递 Gemini 密钥，改用请求头防日志/错误回显泄露
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
    url = `${base}/models/${encodeURIComponent(payloadObj.model || provider.defaultModel || '')}:${action}`
    if (cleanKey) headers['x-goog-api-key'] = cleanKey
  } else {
    url = `${base}/chat/completions`
    if (cleanKey) headers.authorization = `Bearer ${cleanKey}`
  }
  validateOutboundUrl(url)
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
    srv.closeAllConnections?.()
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
    const secErr = checkRequestSecurity(req, route.kind === 'health')
    if (secErr) {
      return sendJson(res, secErr.status, { error: { code: secErr.code, message: secErr.message } })
    }
    if (route.kind === 'health') {
      return sendJson(res, 200, { ok: true, port: this.port, app: 'clawpanel-switch-router' })
    }
    let settings
    try {
      settings = this.store.getRouterSettings()
    } catch {
      return sendJson(res, 503, { error: { code: 'auth_unavailable', message: 'Local router auth configuration is unavailable' } })
    }
    const expectedToken = String(settings?.token || '').trim()
    if (!expectedToken) {
      return sendJson(res, 401, { error: { code: 'auth_unconfigured', message: 'Local router token is not configured' } })
    }
    const clientToken = extractClientToken(req, route.url)
    if (!constantTimeTokenEq(expectedToken, clientToken)) {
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

    // 从接到请求体起全程保持单个 res.once('close') 绑定到当前 AbortController 与流读取器，避免中间超时/转站漏抓断流
    let clientAborted = Boolean(res.destroyed || res.closed || res.socket?.destroyed)
    let currentAttemptAbort = null
    let currentStreamReader = null
    const onRequestClose = () => {
      if (!res.writableFinished) {
        clientAborted = true
        try { currentAttemptAbort?.abort() } catch {}
        try { currentStreamReader?.cancel().catch(() => {}) } catch {}
      }
    }
    res.once('close', onRequestClose)

    try {
      const rawBuf = await readBodyBuffer(req)
      if (clientAborted) {
        if (!res.writableEnded) res.end()
        return
      }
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

      const candidateIds = orderedCandidates.map(p => p.id)
      const anyProbeInFlight = this.breakers.hasAnyProbeInFlight(candidateIds)
      const anyEligible = orderedCandidates.some(p => this.breakers.peekCanAttempt(p.id))
      let allOpenForced = false
      let attemptList
      if (!anyEligible) {
        // 只要仍有候选正处于半开试探在途，严禁 allOpenForced 放行并发击穿打向上游
        if (anyProbeInFlight) {
          return sendJson(res, 503, {
            error: { code: 'circuit_open', message: '上游线路正在半开试探恢复中，请稍后重试' },
          })
        }
        allOpenForced = true
        attemptList = [orderedCandidates[0]]
      } else {
        attemptList = orderedCandidates
      }

      const firstByteMs = rectifierCfg.firstByteTimeoutSecs * 1000
      // 非流式慢推理给予独立长超时（至少 180s），避免误判首包超时触发 Failover 双扣费
      const nonStreamMs = Math.max(firstByteMs, 180_000)
      const attemptTimeoutMs = isStream ? firstByteMs : nonStreamMs
      const streamIdleMs = rectifierCfg.streamIdleTimeoutSecs * 1000
      const primaryIsOfficial = binding?.activeProviderId === OFFICIAL_PROVIDER_ID
      const officialFallbackEnabled = Boolean(binding?.officialFallback)

      let lastStatus = 502
      let lastErrorCode = 'upstream_unavailable'
      let lastErrorMsg = 'All upstream providers failed'
      let lastProvider = attemptList[0]
      let lastUpstreamProto = attemptList[0].protocol
      let attemptedCount = 0

      for (let idx = 0; idx < attemptList.length; idx++) {
        if (clientAborted || res.destroyed || res.closed || res.socket?.destroyed) {
          clientAborted = true
          break
        }
        const provider = attemptList[idx]
        // 惰性单站抢锁：仅对当前实际尝试的这一站申请探针租约，不误占备站 HalfOpen 锁
        let leaseId = 0
        if (!allOpenForced) {
          const acq = this.breakers.tryAcquireAttempt(provider.id)
          if (!acq.allowed) continue
          leaseId = acq.leaseId || 0
        }
        attemptedCount += 1

        const isFailover = idx > 0
        const isOfficial = provider.id === OFFICIAL_PROVIDER_ID
        const isOfficialFallbackHit = isOfficial && (isFailover || (!primaryIsOfficial && officialFallbackEnabled))
        const rawProto = provider.protocol || 'openai-completions'
        const upstreamProto = mapWireProtocol(rawProto)
        const hasRemainingOfficial = attemptList.slice(idx + 1).some(n => n.id === OFFICIAL_PROVIDER_ID)
        const canFailoverNext = (idx + 1 < attemptList.length) && (binding?.failoverEnabled !== false || (officialFallbackEnabled && hasRemainingOfficial))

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
              resolvedKey = String(resolveProviderApiKey(provider, this.store?.openclawDir || '') || '').trim()
            } catch (err) {
              lastStatus = 502
              lastErrorCode = 'secret_ref_unresolved'
              lastErrorMsg = sanitizeErrorText(err?.message || err).slice(0, 240)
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
        currentAttemptAbort = fetchAbort
        if (clientAborted) fetchAbort.abort()
        const firstByteTimer = setTimeout(() => fetchAbort.abort(), attemptTimeoutMs)

        let upstreamResp
        try {
          if (usePlatformDpop) {
            upstreamResp = await provider._platformWeb.dispatchOfficialChat(upstreamPayload, {
              runtime: route.appId || 'openclaw',
              signal: fetchAbort.signal,
              fetchFn: (url, init) => proxyAwareFetch(this.store, url, {
                ...init,
                connectTimeoutMs: Math.min(attemptTimeoutMs, 15000),
              }),
            })
          } else {
            let upstreamReq
            try {
              upstreamReq = buildUpstreamRequest(
                provider,
                rawProto,
                upstreamProto,
                resolvedKey,
                req.headers,
                upstreamPayload,
                { stream: isStream }
              )
            } catch (reqErr) {
              clearTimeout(firstByteTimer)
              lastStatus = 400
              lastErrorCode = 'invalid_upstream_request'
              lastErrorMsg = sanitizeErrorText(reqErr?.message || reqErr).slice(0, 240)
              this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
              settled = true
              if (canFailoverNext) continue
              break
            }
            upstreamResp = await proxyAwareFetch(this.store, upstreamReq.url, {
              method: 'POST',
              headers: upstreamReq.headers,
              body: upstreamReq.body,
              signal: fetchAbort.signal,
              connectTimeoutMs: Math.min(attemptTimeoutMs, 15000),
            })
          }
        } catch (err) {
          clearTimeout(firstByteTimer)
          if (clientAborted || res.destroyed || res.closed || res.socket?.destroyed) {
            clientAborted = true
            break
          }
          const isTimeout = err?.name === 'AbortError'
          lastStatus = isTimeout ? 504 : 502
          lastErrorCode = isTimeout ? 'first_byte_timeout' : 'connect_error'
          lastErrorMsg = isTimeout
            ? (isStream
              ? `上游首字节响应超时 (${Math.round(attemptTimeoutMs / 1000)}s)`
              : `上游非流式推理超时 (${Math.round(attemptTimeoutMs / 1000)}s)`)
            : sanitizeErrorText(err?.message || err).slice(0, 240)
          this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
          settled = true
          if (canFailoverNext) continue
          break
        }
        clearTimeout(firstByteTimer)

        const ttfbMs = Date.now() - attemptStart

        if (!upstreamResp.ok) {
          const errText = await upstreamResp.text().catch(() => '')
          lastStatus = upstreamResp.status
          lastErrorCode = `http_${upstreamResp.status}`
          lastErrorMsg = sanitizeErrorText(errText).slice(0, 300) || `HTTP ${upstreamResp.status}`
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

        // 流式分支：先窥探首包（跳过 : keepalive 注释）检测伪 200 错误，再提交 recordSuccess() 与 HTTP 200 响应头
        if (isStream && !isJsonResp && upstreamResp.body) {
          const reader = upstreamResp.body.getReader()
          currentStreamReader = reader
          const firstChunks = []
          const probeDecoder = new TextDecoder()
          let probeText = ''
          let streamErr = null

          while (true) {
            if (clientAborted) {
              streamErr = { clientAborted: true }
              break
            }
            let chunkRes
            try {
              chunkRes = await readChunkWithTimeout(reader, firstByteMs)
            } catch (err) {
              if (clientAborted) {
                streamErr = { clientAborted: true }
                break
              }
              const isTimeout = err?.code === 'TIMEOUT'
              streamErr = {
                status: isTimeout ? 504 : 502,
                code: isTimeout ? 'first_byte_timeout' : 'stream_error',
                message: isTimeout
                  ? `上游流式首包超时 (${rectifierCfg.firstByteTimeoutSecs}s)`
                  : sanitizeErrorText(err?.message || err),
              }
              break
            }
            if (chunkRes.done) {
              if (clientAborted) {
                streamErr = { clientAborted: true }
                break
              }
              if (!firstChunks.length) {
                streamErr = { status: 502, code: 'empty_stream', message: '上游返回空流式响应' }
              } else if (rectifierCfg.enabled && rectifierCfg.detectFake200Error) {
                const fakeErr = detectFake200InSseChunk(probeText)
                if (fakeErr) {
                  streamErr = { status: 502, code: 'fake_200_error', message: fakeErr }
                }
              }
              break
            }
            if (!chunkRes.value?.length) continue
            firstChunks.push(chunkRes.value)
            if (probeText.length < 32768) {
              probeText += probeDecoder.decode(chunkRes.value, { stream: true })
            }
            if (!hasCompleteFirstSsePayload(probeText) && probeText.length < 32768) {
              continue
            }
            if (rectifierCfg.enabled && rectifierCfg.detectFake200Error) {
              const fakeErr = detectFake200InSseChunk(probeText)
              if (fakeErr) {
                streamErr = { status: 502, code: 'fake_200_error', message: fakeErr }
              }
            }
            break
          }

          if (streamErr?.clientAborted) {
            reader.cancel().catch(() => {})
            currentStreamReader = null
            break
          }
          if (streamErr) {
            reader.cancel().catch(() => {})
            currentStreamReader = null
            lastStatus = streamErr.status
            lastErrorCode = streamErr.code
            lastErrorMsg = sanitizeErrorText(streamErr.message).slice(0, 300)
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

          let midErrCode = ''
          let midErrMsg = ''
          const sniffer = passthrough ? new SseUsageSniffer(inboundProto) : null
          const translator = useLiveSseTranslation ? new CrossProtocolSseTranslator(upstreamProto, inboundProto, mappedModel) : null

          try {
            for (const c of firstChunks) {
              if (clientAborted) break
              if (passthrough) {
                sniffer.pushBytes(c)
                res.write(c)
              } else {
                for (const frame of translator.pushBytes(c)) res.write(frame)
                if (translator.streamError && !midErrCode) {
                  midErrCode = 'stream_error'
                  midErrMsg = sanitizeErrorText(translator.streamError).slice(0, 240)
                }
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
                if (translator.streamError && !midErrCode) {
                  midErrCode = 'stream_error'
                  midErrMsg = sanitizeErrorText(translator.streamError).slice(0, 240)
                }
              }
            }
            if (!clientAborted && !passthrough) {
              for (const frame of translator.finish()) res.write(frame)
              if (translator.streamError && !midErrCode) {
                midErrCode = 'stream_error'
                midErrMsg = sanitizeErrorText(translator.streamError).slice(0, 240)
              }
            }
          } catch (err) {
            if (!clientAborted) {
              const isTimeout = err?.code === 'TIMEOUT'
              midErrCode = isTimeout ? 'stream_idle_timeout' : 'stream_error'
              midErrMsg = isTimeout
                ? `流式空闲超时 (${rectifierCfg.streamIdleTimeoutSecs}s)`
                : sanitizeErrorText(err?.message || err).slice(0, 240)
            }
          } finally {
            currentStreamReader = null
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

        // 非流式直通 / 流式收到 JSON 错体 / 跨协议单次响应（非流式按长超时守护）
        let respText = ''
        const bodyTimer = setTimeout(() => fetchAbort.abort(), attemptTimeoutMs)
        try {
          respText = await upstreamResp.text()
        } catch (err) {
          clearTimeout(bodyTimer)
          if (clientAborted) break
          const isTimeout = err?.name === 'AbortError'
          lastStatus = isTimeout ? 504 : 502
          lastErrorCode = isTimeout ? 'body_timeout' : 'read_body_error'
          lastErrorMsg = isTimeout ? '读取上游响应正文超时' : sanitizeErrorText(err?.message || err).slice(0, 240)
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
          if (!settled && leaseId > 0) this.breakers.releaseProbe(provider.id, leaseId)
          currentAttemptAbort = null
        }
      }

      if (clientAborted) {
        if (!res.writableEnded) res.end()
        return
      }
      if (attemptedCount === 0) {
        return sendJson(res, 503, {
          error: { code: 'circuit_open', message: '所有候选线路正处于半开试探保护或不可用状态，请稍后重试' },
        })
      }

      lastErrorMsg = sanitizeErrorText(lastErrorMsg)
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
    } finally {
      res.off('close', onRequestClose)
    }
  }
}

function appendOfficialFallbackIfEnabled(list, candidates, binding) {
  if (binding?.officialFallback && !list.some(p => p.id === OFFICIAL_PROVIDER_ID)) {
    const off = candidates.find(p => p.id === OFFICIAL_PROVIDER_ID)
    if (off) return [...list, off]
  }
  return list
}

function providerDeclaresModel(p, modelLow) {
  if (!modelLow) return false
  if (String(p.defaultModel || '').toLowerCase() === modelLow) return true
  return Array.isArray(p.models) && p.models.some(m => {
    const id = typeof m === 'string' ? m : m?.id
    return String(id || '').toLowerCase() === modelLow
  })
}

/** 聚合模式模型路由解析：优先完整模型名匹配（避免误拆带 / 模型名），命中后保留 officialFallback */
function selectAggregateCandidates(requestedModel, candidates, binding = null) {
  const reqStr = String(requestedModel || '')
  const reqLow = reqStr.trim().toLowerCase()
  const fullExact = candidates.filter(p => providerDeclaresModel(p, reqLow))
  if (fullExact.length) {
    return {
      effectiveModel: reqStr,
      orderedCandidates: appendOfficialFallbackIfEnabled(fullExact, candidates, binding),
    }
  }

  const slashIdx = reqStr.indexOf('/')
  if (slashIdx > 0) {
    const pid = reqStr.slice(0, slashIdx)
    const realModel = reqStr.slice(slashIdx + 1)
    const realLow = realModel.trim().toLowerCase()
    const idx = candidates.findIndex(p => p.id === pid)
    if (idx >= 0) {
      const p = candidates[idx]
      if (!Array.isArray(p.models) || !p.models.length || providerDeclaresModel(p, realLow)) {
        return {
          effectiveModel: realModel,
          orderedCandidates: appendOfficialFallbackIfEnabled([p], candidates, binding),
        }
      }
    }
  }

  const mappedTarget = resolveMappedModel(reqStr, binding, null)
  const mapLow = String(mappedTarget || '').trim().toLowerCase()
  const exact = candidates.filter(p => (
    providerDeclaresModel(p, reqLow) || (mapLow && providerDeclaresModel(p, mapLow))
  ))
  return {
    effectiveModel: reqStr,
    orderedCandidates: exact.length
      ? appendOfficialFallbackIfEnabled(exact, candidates, binding)
      : candidates,
  }
}
