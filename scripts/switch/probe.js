/**
 * 渠道并发延迟测速与 1-Token 真实流式健康检查（Node Web 端）
 */

import { proxyAwareFetch, resolveOfficialProvider, resolveProviderApiKey, validateOutboundUrl } from './presets-net.js'
import { detectFake200InSseChunk, sanitizeErrorText } from './rectifier.js'
import { ensurePlatformWebForDir, getPlatformWebForDir } from '../platform-web.js'

function mapWireProtocol(raw) {
  if (raw === 'anthropic-messages') return 'anthropic-messages'
  if (raw === 'openai-responses' || raw === 'openai-chatgpt-responses' || raw === 'azure-openai-responses') {
    return 'openai-responses'
  }
  if (raw === 'google-generative-ai') return 'google-generative-ai'
  return 'openai-completions'
}

function resolveOfficialWithVault(store, platformWeb = null) {
  const fromPanel = resolveOfficialProvider(store)
  if (fromPanel) return fromPanel
  const pw = platformWeb || getPlatformWebForDir(store?.openclawDir) || ensurePlatformWebForDir(store?.openclawDir)
  return pw?.getOfficialRouterProvider?.() || null
}

export async function probeProvider(provider, { timeoutMs = 8000, store = null } = {}) {
  const start = Date.now()
  const baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '')
  if (!baseUrl) {
    return { id: provider.id, ok: false, latencyMs: 0, httpStatus: 0, error: '未配置接口地址' }
  }
  try {
    validateOutboundUrl(baseUrl)
  } catch (err) {
    return { id: provider.id, ok: false, latencyMs: 0, httpStatus: 0, error: sanitizeErrorText(err.message) }
  }
  let apiKey = ''
  try {
    apiKey = String(resolveProviderApiKey(provider, store?.openclawDir || '') || '').trim()
  } catch (err) {
    return { id: provider.id, ok: false, latencyMs: 0, httpStatus: 0, error: sanitizeErrorText(err.message) }
  }

  const rawProto = provider.protocol || 'openai-completions'
  const proto = mapWireProtocol(rawProto)
  // Gemini 统一采用 x-goog-api-key 请求头传参，严禁在 URL 拼接 ?key= 明文密钥
  let url = `${baseUrl}/models`
  const headers = { accept: 'application/json' }
  if (proto === 'anthropic-messages') {
    url = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (proto === 'google-generative-ai') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
  } else if (rawProto === 'azure-openai-responses') {
    if (apiKey) headers['api-key'] = apiKey
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
  }

  try {
    validateOutboundUrl(url)
  } catch (err) {
    return { id: provider.id, ok: false, latencyMs: 0, httpStatus: 0, error: sanitizeErrorText(err.message) }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await proxyAwareFetch(store, url, { method: 'GET', headers, signal: controller.signal })
    const latencyMs = Date.now() - start
    const ok = resp.status >= 200 && resp.status < 400
    const error = ok ? '' : `HTTP ${resp.status}`
    return { id: provider.id, ok, latencyMs, httpStatus: resp.status, error }
  } catch (err) {
    return {
      id: provider.id,
      ok: false,
      latencyMs: Date.now() - start,
      httpStatus: 0,
      error: err?.name === 'AbortError' ? '连接超时' : sanitizeErrorText(String(err?.message || err)).slice(0, 160),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeProviders(providers, options = {}) {
  return Promise.all((providers || []).map(p => probeProvider(p, options)))
}

function extractStreamPreview(protocol, text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return { valid: false, preview: '' }
  if (trimmed.startsWith('{')) {
    try {
      const v = JSON.parse(trimmed)
      if (v.choices || v.content || v.candidates || v.output) {
        const snippet = v.choices?.[0]?.message?.content
          || v.content?.[0]?.text
          || v.candidates?.[0]?.content?.parts?.[0]?.text
          || v.output_text
          || 'ok'
        return { valid: true, preview: String(snippet).slice(0, 120) }
      }
    } catch {}
  }

  let sawEvent = false
  let preview = ''
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const l = rawLine.trim()
    if (l.startsWith('event:')) {
      if (l.slice(6).trim()) sawEvent = true
      continue
    }
    if (!l.startsWith('data:')) continue
    const payload = l.slice(5).trim()
    if (!payload) continue
    if (payload === '[DONE]') { sawEvent = true; continue }
    let obj
    try { obj = JSON.parse(payload) } catch { continue }
    sawEvent = true
    let piece = ''
    if (protocol === 'anthropic-messages') piece = obj.delta?.text || obj.delta?.thinking || ''
    else if (protocol === 'openai-responses') piece = obj.delta || obj.response?.output_text || ''
    else if (protocol === 'google-generative-ai') piece = obj.candidates?.[0]?.content?.parts?.[0]?.text || ''
    else piece = obj.choices?.[0]?.delta?.content || obj.choices?.[0]?.delta?.reasoning_content || ''
    if (piece) {
      preview += piece
      if (preview.length >= 120) break
    }
  }
  return { valid: sawEvent, preview: preview.slice(0, 120) }
}

/** 真实 1-Token 流式健康检查（支持 4 协议、协议别名、SecretRef、出站代理与官网 DPoP 通道） */
export async function streamCheckProvider(store, { providerId, modelId = '', platformWeb = null } = {}) {
  const pid = String(providerId || '').trim()
  if (!pid) throw new Error('providerId 不能为空')

  const provider = pid === 'clawpanel-official'
    ? resolveOfficialWithVault(store, platformWeb)
    : store.getProviderPrivate(pid)
  if (!provider) throw new Error(`未找到线路: ${pid}`)

  const base = String(provider.baseUrl || '').replace(/\/+$/, '')
  if (!base) {
    return { ok: false, providerId: pid, protocol: provider.protocol, modelId: '', statusCode: 0, ttfbMs: 0, totalMs: 0, preview: '', error: '未配置接口地址' }
  }
  try {
    validateOutboundUrl(base)
  } catch (err) {
    return { ok: false, providerId: pid, protocol: provider.protocol, modelId: '', statusCode: 0, ttfbMs: 0, totalMs: 0, preview: '', error: sanitizeErrorText(err.message) }
  }

  const usePlatformDpop = pid === 'clawpanel-official' && provider.authMode === 'platform_dpop' && provider._platformWeb
  const apiKey = usePlatformDpop ? '' : String(resolveProviderApiKey(provider, store?.openclawDir || '') || '').trim()
  let targetModel = String(modelId || '').trim()
    || String(provider.defaultModel || '').trim()
    || String(provider.models?.[0]?.id || '').trim()

  if (pid === 'clawpanel-official' && Array.isArray(provider.models) && provider.models.length) {
    const eligible = provider.models.some(m => m?.id === targetModel)
    if (!eligible) targetModel = String(provider.models[0]?.id || '').trim()
  }
  if (!targetModel) {
    return { ok: false, providerId: pid, protocol: provider.protocol, modelId: '', statusCode: 0, ttfbMs: 0, totalMs: 0, preview: '', error: '请先配置默认模型 ID 或传入 modelId' }
  }

  const rawProto = provider.protocol || 'openai-completions'
  const wireProto = mapWireProtocol(rawProto)
  let url
  let body
  if (wireProto === 'anthropic-messages') {
    url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    body = { model: targetModel, max_tokens: 1, stream: true, messages: [{ role: 'user', content: 'hi' }] }
  } else if (wireProto === 'openai-responses') {
    url = `${base}/responses`
    body = { model: targetModel, input: 'hi', max_output_tokens: 16, stream: true }
  } else if (wireProto === 'google-generative-ai') {
    const enc = encodeURIComponent(targetModel)
    url = `${base}/models/${enc}:streamGenerateContent?alt=sse`
    body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1 } }
  } else {
    url = `${base}/chat/completions`
    body = { model: targetModel, max_tokens: 1, stream: true, messages: [{ role: 'user', content: 'hi' }] }
  }

  try {
    validateOutboundUrl(url)
  } catch (err) {
    return { ok: false, providerId: pid, protocol: rawProto, modelId: targetModel, statusCode: 0, ttfbMs: 0, totalMs: 0, preview: '', error: sanitizeErrorText(err.message) }
  }

  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
  }
  if (provider.providerConfig?.headers && typeof provider.providerConfig.headers === 'object') {
    for (const [k, v] of Object.entries(provider.providerConfig.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    }
  }
  if (wireProto === 'anthropic-messages') {
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (wireProto === 'google-generative-ai') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
  } else if (rawProto === 'azure-openai-responses') {
    if (apiKey) headers['api-key'] = apiKey
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  const started = Date.now()
  try {
    const resp = usePlatformDpop
      ? await provider._platformWeb.dispatchOfficialChat(body, {
        runtime: 'openclaw',
        signal: controller.signal,
        fetchFn: (u, init) => proxyAwareFetch(store, u, { ...init, connectTimeoutMs: 15000 }),
      })
      : await proxyAwareFetch(store, url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    const ttfbMs = Date.now() - started
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      const totalMs = Date.now() - started
      const cleanErr = sanitizeErrorText(errText.trim()).slice(0, 200)
      return {
        ok: false,
        providerId: pid,
        protocol: rawProto,
        modelId: targetModel,
        statusCode: resp.status,
        ttfbMs,
        totalMs,
        preview: '',
        error: cleanErr ? `HTTP ${resp.status}: ${cleanErr}` : `HTTP ${resp.status}`,
      }
    }

    let acc = ''
    let sawValid = false
    let preview = ''
    let fakeErr = null
    if (resp.body) {
      const decoder = new TextDecoder()
      const reader = resp.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          acc += decoder.decode(value, { stream: true })
          fakeErr = detectFake200InSseChunk(acc)
          if (fakeErr) break
          const parsed = extractStreamPreview(wireProto, acc)
          if (parsed.valid) {
            sawValid = true
            if (parsed.preview) {
              preview = parsed.preview
              break
            }
          }
          if (acc.length > 32768) break
        }
        acc += decoder.decode()
      } finally {
        reader.cancel().catch(() => {})
      }
    } else {
      acc = await resp.text().catch(() => '')
    }

    if (!fakeErr) fakeErr = detectFake200InSseChunk(acc)
    if (!sawValid && !fakeErr) {
      const parsed = extractStreamPreview(wireProto, acc)
      sawValid = parsed.valid
      if (!preview) preview = parsed.preview
    }

    const totalMs = Date.now() - started
    if (fakeErr) {
      return { ok: false, providerId: pid, protocol: rawProto, modelId: targetModel, statusCode: 502, ttfbMs, totalMs, preview: '', error: sanitizeErrorText(fakeErr) }
    }
    if (!sawValid) {
      return { ok: false, providerId: pid, protocol: rawProto, modelId: targetModel, statusCode: resp.status, ttfbMs, totalMs, preview: '', error: '上游未返回有效流式事件' }
    }
    return { ok: true, providerId: pid, protocol: rawProto, modelId: targetModel, statusCode: resp.status, ttfbMs, totalMs, preview, error: '' }
  } catch (err) {
    const totalMs = Date.now() - started
    return {
      ok: false,
      providerId: pid,
      protocol: rawProto,
      modelId: targetModel,
      statusCode: 0,
      ttfbMs: totalMs,
      totalMs,
      preview: '',
      error: err?.name === 'AbortError' ? '请求超时' : sanitizeErrorText(String(err?.message || err)).slice(0, 200),
    }
  } finally {
    clearTimeout(timer)
  }
}
