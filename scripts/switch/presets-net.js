/**
 * Milestone 5：厂商预设目录、一键拉取上游模型、多端点并行测速、安全声明式余额查询与全局出站代理（Node Web 端）
 *
 * 与 Rust 桌面端 `presets_net.rs` 共用 `scripts/switch/provider-presets.json` 并保持 100% 契约对等。
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isKeepSentinel, normalizeProtocol } from './db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PRESETS_PATH = path.join(__dirname, 'provider-presets.json')

let _cachedPresets = null
export function providerPresetsDoc() {
  if (!_cachedPresets) {
    try {
      _cachedPresets = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'))
    } catch {
      _cachedPresets = { presets: [], balanceTemplates: [] }
    }
  }
  return _cachedPresets
}

export function getOutboundProxy(store) {
  return store.getMetaJson('outbound_proxy') || {
    enabled: false,
    url: '',
    noProxy: 'localhost,127.0.0.1,::1',
  }
}

export function saveOutboundProxy(store, cfg = {}) {
  const enabled = Boolean(cfg?.enabled)
  const url = String(cfg?.url || '').trim()
  const noProxy = String(cfg?.noProxy ?? 'localhost,127.0.0.1,::1').trim()
  if (enabled) {
    if (!url) throw new Error('启用出站代理时必须填写代理地址（如 http://127.0.0.1:7890）')
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('出站代理地址必须以 http:// 或 https:// 开头（例如 http://127.0.0.1:7890）')
    }
  }
  const normalized = { enabled, url, noProxy }
  store.setMetaJson('outbound_proxy', normalized)
  return normalized
}

function shouldBypassProxy(targetHost, noProxyStr) {
  const h = String(targetHost || '').toLowerCase()
  if (!h) return true
  const items = String(noProxyStr || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  for (const rule of items) {
    if (rule === '*') return true
    if (h === rule) return true
    if (rule.startsWith('.') && h.endsWith(rule)) return true
    if (h.endsWith(`.${rule}`)) return true
  }
  return false
}

/**
 * 零外部依赖的出站代理感知 HTTP/HTTPS 请求（直连走原生 fetch，启用代理走 HTTP CONNECT / 转发）
 */
export async function proxyAwareRequest(store, targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
  const proxyCfg = store ? getOutboundProxy(store) : { enabled: false }
  const parsed = new URL(targetUrl)
  if (!proxyCfg?.enabled || !proxyCfg?.url || shouldBypassProxy(parsed.hostname, proxyCfg.noProxy)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const resp = await fetch(targetUrl, {
        method,
        headers,
        body: body != null ? body : undefined,
        signal: controller.signal,
      })
      const buf = Buffer.from(await resp.arrayBuffer())
      return { status: resp.status, ok: resp.ok, text: buf.toString('utf8'), buffer: buf, headers: Object.fromEntries(resp.headers.entries()) }
    } finally {
      clearTimeout(timer)
    }
  }

  const proxyUrl = new URL(proxyCfg.url)
  const proxyAuth = proxyUrl.username || proxyUrl.password
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
    : ''
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)

  // HTTP 目标直接向代理发送完整绝对 URL
  if (parsed.protocol === 'http:') {
    return await new Promise((resolve, reject) => {
      const reqHeaders = { ...headers, host: parsed.host }
      if (proxyAuth) reqHeaders['proxy-authorization'] = proxyAuth
      const req = http.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method,
        path: targetUrl,
        headers: reqHeaders,
        timeout: timeoutMs,
      }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          const status = res.statusCode || 0
          resolve({ status, ok: status >= 200 && status < 300, text: buf.toString('utf8'), buffer: buf, headers: res.headers })
        })
      })
      req.on('timeout', () => { req.destroy(new Error('出站代理请求超时')) })
      req.on('error', reject)
      if (body != null) req.write(body)
      req.end()
    })
  }

  // HTTPS 目标通过代理建立 CONNECT 隧道
  const targetPort = Number(parsed.port) || 443
  return await new Promise((resolve, reject) => {
    const connectHeaders = { host: `${parsed.hostname}:${targetPort}` }
    if (proxyAuth) connectHeaders['proxy-authorization'] = proxyAuth
    const connectReq = (proxyUrl.protocol === 'https:' ? https : http).request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`,
      headers: connectHeaders,
      timeout: timeoutMs,
    })
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        return reject(new Error(`出站代理 CONNECT 握手失败 (HTTP ${res.statusCode})`))
      }
      const tlsSocket = tls.connect({ socket, servername: parsed.hostname })
      const req = https.request({
        host: parsed.hostname,
        port: targetPort,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: { ...headers, host: parsed.host },
        createConnection: () => tlsSocket,
        timeout: timeoutMs,
      }, upstreamRes => {
        const chunks = []
        upstreamRes.on('data', c => chunks.push(c))
        upstreamRes.on('end', () => {
          const buf = Buffer.concat(chunks)
          const status = upstreamRes.statusCode || 0
          resolve({ status, ok: status >= 200 && status < 300, text: buf.toString('utf8'), buffer: buf, headers: upstreamRes.headers })
        })
      })
      req.on('timeout', () => req.destroy(new Error('上游请求超时')))
      req.on('error', reject)
      if (body != null) req.write(body)
      req.end()
    })
    connectReq.on('timeout', () => connectReq.destroy(new Error('出站代理连接超时')))
    connectReq.on('error', reject)
    connectReq.end()
  })
}

function resolveCredentials(store, req = {}) {
  const providerId = String(req?.providerId || '').trim()
  const saved = providerId ? store.getProviderPrivate(providerId) : null
  const baseUrl = String(req?.baseUrl || '').trim() || saved?.baseUrl || ''
  const rawKey = String(req?.apiKey ?? '').trim()
  const apiKey = isKeepSentinel(rawKey) ? (saved?.apiKey || '') : rawKey
  const protocol = String(req?.protocol || '').trim()
    ? normalizeProtocol(req.protocol)
    : (saved?.protocol || 'openai-completions')
  if (!baseUrl) throw new Error('请先填写或选择一个有效的 Base URL')
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, protocol, saved }
}

export async function fetchProviderModels(store, req = {}) {
  const { baseUrl, apiKey, protocol } = resolveCredentials(store, req)
  let url = `${baseUrl}/models`
  const headers = { accept: 'application/json' }
  if (protocol === 'google-generative-ai') {
    url = apiKey ? `${baseUrl}/models?key=${encodeURIComponent(apiKey)}` : `${baseUrl}/models`
  } else if (protocol === 'anthropic-messages') {
    url = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
  }

  const started = Date.now()
  const resp = await proxyAwareRequest(store, url, { method: 'GET', headers, timeoutMs: 20000 })
  const latencyMs = Date.now() - started
  if (resp.status >= 400) {
    throw new Error(`上游返回 HTTP ${resp.status}: ${resp.text.slice(0, 240)}`)
  }
  let doc
  try {
    doc = JSON.parse(resp.text)
  } catch (err) {
    throw new Error(`解析模型列表 JSON 失败: ${err.message}`)
  }
  const items = Array.isArray(doc?.data) ? doc.data : (Array.isArray(doc?.models) ? doc.models : [])
  const set = new Set()
  for (const item of items) {
    const rawId = typeof item === 'string' ? item : String(item?.id || item?.name || '')
    const cleaned = rawId.trim().replace(/^models\//, '')
    if (cleaned) set.add(cleaned)
  }
  const models = Array.from(set).sort().map(id => ({ id }))
  return { ok: true, endpoint: url, status: resp.status, latencyMs, count: models.length, models }
}

/** 与标准 fetch 兼容的出站代理感知请求（直连走原生 fetch 零拷贝流式，开启出站代理自动走 HTTP CONNECT 隧道） */
export async function proxyAwareFetch(store, url, init = {}) {
  const proxyCfg = store ? getOutboundProxy(store) : { enabled: false }
  let host = ''
  try { host = new URL(url).hostname } catch {}
  if (!proxyCfg?.enabled || !proxyCfg?.url || shouldBypassProxy(host, proxyCfg.noProxy)) {
    return fetch(url, init)
  }
  const resp = await proxyAwareRequest(store, url, {
    method: init.method || 'GET',
    headers: init.headers || {},
    body: init.body ?? null,
    timeoutMs: 180000,
  })
  return new Response(resp.buffer, {
    status: resp.status || 502,
    headers: resp.headers || {},
  })
}

export async function testProviderEndpoints(store, req = {}) {
  const { baseUrl: primaryUrl, apiKey, protocol } = resolveCredentials(store, req)
  const urls = []
  const seen = new Set()
  const rawList = Array.isArray(req?.endpoints) ? req.endpoints : []
  rawList.forEach((item, idx) => {
    const u = (typeof item === 'string' ? item : String(item?.url || '')).trim().replace(/\/+$/, '')
    const label = (typeof item === 'string' ? '' : String(item?.label || '')).trim() || `线路 ${idx + 1}`
    if (u && !seen.has(u)) {
      seen.add(u)
      urls.push({ url: u, label })
    }
  })
  if (!urls.length) urls.push({ url: primaryUrl, label: '主端点' })

  const results = await Promise.all(urls.map(async ({ url: base, label }) => {
    let probeUrl = `${base}/models`
    const headers = { accept: 'application/json' }
    if (protocol === 'google-generative-ai') {
      probeUrl = apiKey ? `${base}/models?key=${encodeURIComponent(apiKey)}` : `${base}/models`
    } else if (protocol === 'anthropic-messages') {
      probeUrl = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
      headers['anthropic-version'] = '2023-06-01'
      if (apiKey) headers['x-api-key'] = apiKey
    } else if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`
    }
    const started = Date.now()
    try {
      const resp = await proxyAwareRequest(store, probeUrl, { method: 'GET', headers, timeoutMs: 12000 })
      const latencyMs = Date.now() - started
      const ok = resp.status >= 200 && resp.status < 400
      return {
        url: base,
        label,
        ok,
        reachable: resp.status < 500,
        status: resp.status,
        latencyMs,
        error: ok ? '' : 'HTTP 非 2xx',
      }
    } catch (err) {
      return {
        url: base,
        label,
        ok: false,
        reachable: false,
        status: 0,
        latencyMs: Date.now() - started,
        error: err.message || String(err),
      }
    }
  }))

  results.sort((a, b) => {
    const rank = r => (r.ok ? 0 : (r.reachable ? 1 : 2))
    return (rank(a) - rank(b)) || (a.latencyMs - b.latencyMs)
  })
  const fastestUrl = results[0]?.reachable ? results[0].url : ''
  return { results, fastestUrl }
}

export function extractJsonPath(root, dotPath) {
  const p = String(dotPath || '').trim()
  if (!p || root == null) return undefined
  let cur = root
  for (const seg of p.split('.')) {
    if (cur == null) return undefined
    const idx = /^\d+$/.test(seg) ? Number(seg) : seg
    cur = cur[idx]
  }
  return cur
}

function asFiniteNum(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val.trim())
    if (Number.isFinite(n)) return n
  }
  return null
}

function extractOrigin(baseUrl) {
  try {
    return new URL(baseUrl).origin
  } catch {
    return String(baseUrl || '').replace(/\/+$/, '')
  }
}

export async function queryProviderBalance(store, req = {}) {
  const { baseUrl, apiKey, saved } = resolveCredentials(store, req)
  if (!apiKey) throw new Error('查询余额需要已配置的 API Key')
  const presets = providerPresetsDoc()
  const templates = Array.isArray(presets.balanceTemplates) ? presets.balanceTemplates : []
  const cfgOverride = (req?.balanceConfig && typeof req.balanceConfig === 'object')
    ? req.balanceConfig
    : (saved?.providerConfig?.balanceConfig || {})
  const templateId = String(req?.templateId || cfgOverride.templateId || 'openai-billing-standard').trim()
  const tpl = templates.find(t => t.id === templateId) || {}

  const origin = extractOrigin(baseUrl)
  const urlTpl = String(cfgOverride.customUrl || tpl.urlTemplate || '').trim()
  if (!urlTpl) throw new Error('请填写余额查询接口 URL 或选择内置模板')
  const primaryUrl = urlTpl.replaceAll('{{origin}}', origin).replaceAll('{{baseUrl}}', baseUrl)
  const authMode = String(cfgOverride.authMode || tpl.authMode || 'bearer')
  const authHeaders = authMode === 'x-api-key'
    ? { 'x-api-key': apiKey, accept: 'application/json' }
    : { authorization: `Bearer ${apiKey}`, accept: 'application/json' }

  const resp = await proxyAwareRequest(store, primaryUrl, { method: 'GET', headers: authHeaders, timeoutMs: 15000 })
  if (resp.status >= 400) {
    throw new Error(`余额接口返回 HTTP ${resp.status}: ${resp.text.slice(0, 180)}`)
  }
  let doc
  try {
    doc = JSON.parse(resp.text)
  } catch (err) {
    throw new Error(`余额接口返回非 JSON: ${err.message}`)
  }

  let secondaryDoc = null
  if (tpl.secondaryUrlTemplate) {
    const secUrl = tpl.secondaryUrlTemplate.replaceAll('{{origin}}', origin).replaceAll('{{baseUrl}}', baseUrl)
    try {
      const sr = await proxyAwareRequest(store, secUrl, { method: 'GET', headers: authHeaders, timeoutMs: 12000 })
      if (sr.ok) secondaryDoc = JSON.parse(sr.text)
    } catch {
      // 副接口失败不影响主结果
    }
  }

  const balancePath = cfgOverride.balancePath || tpl.balancePath || ''
  const totalPath = cfgOverride.totalPath || tpl.totalPath || ''
  const usedPath = cfgOverride.usedPath || tpl.usedPath || ''
  const usedScale = Number(tpl.usedScale) || 1.0

  const total = asFiniteNum(extractJsonPath(doc, totalPath))
  const usedRaw = secondaryDoc != null
    ? (asFiniteNum(extractJsonPath(secondaryDoc, usedPath)) ?? asFiniteNum(extractJsonPath(doc, usedPath)))
    : asFiniteNum(extractJsonPath(doc, usedPath))
  const used = usedRaw != null ? usedRaw * usedScale : null
  let remaining = asFiniteNum(extractJsonPath(doc, balancePath))
  if (remaining == null && total != null) {
    remaining = used != null ? Math.max(0, total - used) : total
  }

  const currency = String(
    (tpl.currencyPath ? extractJsonPath(doc, tpl.currencyPath) : '')
    || cfgOverride.currency
    || tpl.currency
    || 'USD'
  )
  const sym = currency === 'CNY' ? '¥' : '$'
  const summary = remaining != null && total != null
    ? `${sym}${remaining.toFixed(2)} / ${sym}${total.toFixed(2)}`
    : (remaining != null
      ? `${sym}${remaining.toFixed(2)}`
      : (total != null ? `总额 ${sym}${total.toFixed(2)}` : '已查询（未匹配数值路径）'))

  const snapshot = {
    ok: true,
    templateId,
    remaining: remaining != null ? Math.round(remaining * 10000) / 10000 : null,
    used: used != null ? Math.round(used * 10000) / 10000 : null,
    total: total != null ? Math.round(total * 10000) / 10000 : null,
    currency,
    summary,
    checkedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  }

  if (saved) {
    store.upsertProvider({
      ...saved,
      providerConfig: { ...(saved.providerConfig || {}), balanceSnapshot: snapshot },
    })
  }
  return snapshot
}
