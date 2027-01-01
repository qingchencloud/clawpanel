/**
 * 通用本地智能路由代理（Node Web / Headless 端）
 *
 * 特性：
 * - 仅监听 127.0.0.1 回环，校验本机令牌并拒绝浏览器 Origin（防 DNS Rebinding / CSRF）；
 * - 原生支持 Transfer-Encoding: chunked 与最大 64MB 请求体；
 * - 4 协议入口（Anthropic / OpenAI Chat / OpenAI Responses / Gemini）+ `/app/:appId/...` 归因；
 * - 同协议零拷贝直通、跨协议 Canonical IR 转换（含实时 SSE 流转译）；
 * - 首字节前 3 态熔断自动 Failover；首字节发出后绝不中途切换上游；
 * - 全量元数据写入 `switch.db` 的 `request_logs`（不记录对话正文）。
 */
import http from 'node:http'
import { CircuitBreakerRegistry, isFailoverStatus, estimateCostUsd } from './circuit-breaker.js'
import { normalizeRectifierConfig, rectifyRequest, detectFake200Error } from './rectifier.js'
import { proxyAwareFetch } from './presets-net.js'
import {
  resolveMappedModel,
  decodeRequestToIr,
  encodeIrToRequest,
  decodeResponseToIr,
  encodeIrToResponse,
  encodeIrToSseFrames,
  sniffUsageFromSseChunk,
  OpenAiToAnthropicSseTranslator,
} from './wire-codec.js'
import { apiKeyMask } from './db.js'

const MAX_BODY_BYTES = 64 * 1024 * 1024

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

function buildUpstreamRequest(provider, targetProtocol, payloadObj, { stream = false } = {}) {
  const base = String(provider.baseUrl || '').replace(/\/+$/, '')
  const headers = { 'content-type': 'application/json' }
  if (provider.providerConfig?.headers && typeof provider.providerConfig.headers === 'object') {
    for (const [k, v] of Object.entries(provider.providerConfig.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    }
  }
  let url
  if (targetProtocol === 'anthropic-messages') {
    url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    if (provider.apiKey) headers['x-api-key'] = provider.apiKey
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01'
  } else if (targetProtocol === 'openai-responses') {
    url = `${base}/responses`
    if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`
  } else if (targetProtocol === 'google-generative-ai') {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
    const sep = action.includes('?') ? '&' : '?'
    const keyPart = provider.apiKey ? `${sep}key=${encodeURIComponent(provider.apiKey)}` : ''
    url = `${base}/models/${encodeURIComponent(payloadObj.model || provider.defaultModel || '')}:${action}${keyPart}`
  } else {
    url = `${base}/chat/completions`
    if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`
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

export class LocalRouter {
  constructor(store) {
    this.store = store
    this.server = null
    this.port = 0
    this.running = false
    const settings = store.getRouterSettings()
    this.breakers = new CircuitBreakerRegistry({
      threshold: settings.failoverThreshold,
      cooldownSecs: settings.cooldownSecs,
    })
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
      today: this.store.queryTodaySummary(),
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
    // 聚合模式（aggregate）：合并全部已启用渠道，支持统一 /v1/models 与按模型名动态路由
    if (binding?.routeMode === 'aggregate') {
      for (const p of allProviders) push(p.id)
    }
    if (!ordered.length) {
      for (const p of allProviders) push(p.id)
    }
    return { binding, candidates: ordered }
  }

  async _handleRequest(req, res) {
    const route = parseInboundRoute(req.url)
    // 禁止带浏览器 Origin 的跨站请求（防止 DNS Rebinding / 恶意网页访问本地代理）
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
      return sendJson(res, 503, { error: { code: 'no_provider', message: '没有可用的上游模型渠道，请在 ClawPanel 线路与路由页添加' } })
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
    incomingBody = rectifyRequest(inboundProto, incomingBody, rectifierCfg).body
    const isStream = inboundProto === 'google-generative-ai'
      ? Boolean(route.streamFromPath)
      : Boolean(incomingBody.stream)
    const requestedModel = route.modelFromPath || incomingBody.model || ''
    const { effectiveModel, orderedCandidates } = (isAggregate && requestedModel)
      ? selectAggregateCandidates(requestedModel, candidates)
      : { effectiveModel: requestedModel, orderedCandidates: candidates }
    const startedAt = Date.now()

    // 若全部被熔断，允许按优先级退化尝试主渠道避免全员假死
    const available = orderedCandidates.filter(p => this.breakers.canAttempt(p.id))
    const attemptList = available.length ? available : [orderedCandidates[0]]

    let lastStatus = 502
    let lastErrorCode = 'upstream_unavailable'
    let lastErrorMsg = 'All upstream providers failed'
    let lastProvider = attemptList[0]
    let lastUpstreamProto = attemptList[0].protocol

    for (let idx = 0; idx < attemptList.length; idx++) {
      const provider = attemptList[idx]
      const isFailover = idx > 0
      const upstreamProto = provider.protocol === 'ollama' ? 'openai-completions' : (provider.protocol || 'openai-completions')
      const mappedModel = (isAggregate && effectiveModel)
        ? effectiveModel
        : resolveMappedModel(effectiveModel, binding, provider)
      lastProvider = provider
      lastUpstreamProto = upstreamProto

      const passthrough = inboundProto === upstreamProto
      let upstreamPayload
      let useLiveSseTranslation = false
      if (passthrough) {
        upstreamPayload = { ...incomingBody }
        if (mappedModel && inboundProto !== 'google-generative-ai') upstreamPayload.model = mappedModel
      } else {
        const ir = decodeRequestToIr(inboundProto, incomingBody, {
          modelFromPath: route.modelFromPath,
          streamFromPath: route.streamFromPath,
        })
        ir.model = mappedModel || ir.model || provider.defaultModel
        // Claude Code (anthropic) -> OpenAI Chat 流式走实时逐帧翻译，其余跨协议流式拉取完整上游后等价投影
        useLiveSseTranslation = isStream && inboundProto === 'anthropic-messages' && upstreamProto === 'openai-completions'
        ir.stream = useLiveSseTranslation
        upstreamPayload = encodeIrToRequest(upstreamProto, ir)
      }

      const upstreamReq = buildUpstreamRequest(provider, upstreamProto, upstreamPayload, {
        stream: passthrough ? isStream : useLiveSseTranslation,
      })

      const attemptStart = Date.now()
      let upstreamResp
      try {
        upstreamResp = await proxyAwareFetch(this.store, upstreamReq.url, {
          method: 'POST',
          headers: upstreamReq.headers,
          body: upstreamReq.body,
        })
      } catch (err) {
        lastStatus = 502
        lastErrorCode = 'connect_error'
        lastErrorMsg = String(err?.message || err).slice(0, 240)
        this.breakers.recordFailure(provider.id, { error: lastErrorMsg })
        if (binding?.failoverEnabled !== false && idx + 1 < attemptList.length) continue
        break
      }

      const ttfbMs = Date.now() - attemptStart

      // 首字节前错误：按策略决定是否 Failover 到下一个备用渠道
      if (!upstreamResp.ok) {
        const errText = await upstreamResp.text().catch(() => '')
        lastStatus = upstreamResp.status
        lastErrorCode = `http_${upstreamResp.status}`
        lastErrorMsg = errText.slice(0, 300) || `HTTP ${upstreamResp.status}`
        const canRetry = binding?.failoverEnabled !== false && isFailoverStatus(upstreamResp.status)
        if (isFailoverStatus(upstreamResp.status)) {
          this.breakers.recordFailure(provider.id, {
            immediateOpen: upstreamResp.status === 401 || upstreamResp.status === 403,
            error: lastErrorMsg,
          })
        }
        if (canRetry && idx + 1 < attemptList.length) continue
        // 不可重试或已是最后一个候选，直接向客户端返回真实错误并落账
        this.store.insertTrafficLog({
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
          errorCode: lastErrorCode,
          errorSummary: lastErrorMsg,
        })
        res.writeHead(upstreamResp.status, {
          'Content-Type': upstreamResp.headers.get('content-type') || 'application/json; charset=utf-8',
          'X-ClawPanel-Provider': provider.id,
          ...(isFailover ? { 'X-ClawPanel-Failover': 'true' } : {}),
        })
        res.end(errText)
        return
      }

      // === 首字节已成功：此后严禁中途 Failover，标记渠道健康 ===
      this.breakers.recordSuccess(provider.id)
      const metaHeaders = {
        'X-ClawPanel-Provider': provider.id,
        'X-ClawPanel-Model': mappedModel,
        ...(isFailover ? { 'X-ClawPanel-Failover': 'true' } : {}),
      }

      if (passthrough && isStream && upstreamResp.body) {
        res.writeHead(200, {
          'Content-Type': upstreamResp.headers.get('content-type') || 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          ...metaHeaders,
        })
        const usage = { inputTokens: 0, outputTokens: 0 }
        const decoder = new TextDecoder()
        const reader = upstreamResp.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const text = decoder.decode(value, { stream: true })
            sniffUsageFromSseChunk(inboundProto, text, usage)
            res.write(value)
          }
        } finally {
          res.end()
        }
        this.store.insertTrafficLog({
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
          estimatedCostUsd: estimateCostUsd(mappedModel, usage.inputTokens, usage.outputTokens),
          isFailover,
        })
        return
      }

      if (useLiveSseTranslation && upstreamResp.body) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          ...metaHeaders,
        })
        const translator = new OpenAiToAnthropicSseTranslator(mappedModel)
        const decoder = new TextDecoder()
        const reader = upstreamResp.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const text = decoder.decode(value, { stream: true })
            for (const frame of translator.push(text)) res.write(frame)
          }
          for (const frame of translator.finish()) res.write(frame)
        } finally {
          res.end()
        }
        this.store.insertTrafficLog({
          appId: route.appId,
          providerId: provider.id,
          providerName: provider.name,
          modelId: mappedModel,
          inboundProto,
          upstreamProto,
          statusCode: 200,
          ttfbMs,
          totalMs: Date.now() - startedAt,
          inputTokens: translator.usage.inputTokens,
          outputTokens: translator.usage.outputTokens,
          estimatedCostUsd: estimateCostUsd(mappedModel, translator.usage.inputTokens, translator.usage.outputTokens),
          isFailover,
        })
        return
      }

      // 非流式直通 或 跨协议非实时投影
      const respText = await upstreamResp.text()
      if (rectifierCfg.enabled && rectifierCfg.detectFake200Error) {
        const fakeErr = detectFake200Error(respText)
        if (fakeErr) {
          lastStatus = 502
          lastErrorCode = 'fake_200_error'
          lastErrorMsg = fakeErr
          this.breakers.recordFailure(provider.id, { error: fakeErr })
          if (binding?.failoverEnabled !== false && idx + 1 < attemptList.length) continue
        }
      }
      let respJson = null
      try { respJson = JSON.parse(respText) } catch {}

      if (passthrough) {
        const ir = respJson ? decodeResponseToIr(inboundProto, respJson) : null
        const inputTokens = ir?.usage?.inputTokens || 0
        const outputTokens = ir?.usage?.outputTokens || 0
        res.writeHead(200, {
          'Content-Type': upstreamResp.headers.get('content-type') || 'application/json; charset=utf-8',
          ...metaHeaders,
        })
        res.end(respText)
        this.store.insertTrafficLog({
          appId: route.appId,
          providerId: provider.id,
          providerName: provider.name,
          modelId: mappedModel,
          inboundProto,
          upstreamProto,
          statusCode: 200,
          ttfbMs,
          totalMs: Date.now() - startedAt,
          inputTokens,
          outputTokens,
          estimatedCostUsd: estimateCostUsd(mappedModel, inputTokens, outputTokens),
          isFailover,
        })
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
      this.store.insertTrafficLog({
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
        estimatedCostUsd: estimateCostUsd(mappedModel, ir.usage.inputTokens, ir.usage.outputTokens),
        isFailover,
      })
      return
    }

    // 全部候选连接失败
    this.store.insertTrafficLog({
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
      errorCode: lastErrorCode,
      errorSummary: lastErrorMsg,
    })
    sendJson(res, lastStatus, { error: { code: lastErrorCode, message: lastErrorMsg } })
  }
}

/** 聚合模式模型路由解析：优先 `<provider_id>/<model>` 显式前缀，其次精确模型匹配，最后兜底原候选顺序 */
function selectAggregateCandidates(requestedModel, candidates) {
  const slashIdx = String(requestedModel || '').indexOf('/')
  if (slashIdx > 0) {
    const pid = requestedModel.slice(0, slashIdx)
    const realModel = requestedModel.slice(slashIdx + 1)
    const idx = candidates.findIndex(p => p.id === pid)
    if (idx >= 0) {
      return {
        effectiveModel: realModel,
        orderedCandidates: [candidates[idx], ...candidates.filter((_, i) => i !== idx)],
      }
    }
  }
  const reqLow = String(requestedModel || '').trim().toLowerCase()
  const exact = []
  const rest = []
  for (const p of candidates) {
    const owns = String(p.defaultModel || '').toLowerCase() === reqLow
      || (Array.isArray(p.models) && p.models.some(m => String(m?.id || '').toLowerCase() === reqLow))
    if (owns) exact.push(p)
    else rest.push(p)
  }
  return {
    effectiveModel: requestedModel,
    orderedCandidates: exact.length ? [...exact, ...rest] : candidates,
  }
}
