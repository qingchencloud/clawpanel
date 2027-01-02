/**
 * Milestone 5：厂商预设目录、一键拉取上游模型、多端点并行测速、安全声明式余额查询与真流式出站代理（Node Web 端）
 *
 * 与 Rust 桌面端 `presets_net.rs` 共用 `scripts/switch/provider-presets.json` 并保持 100% 契约对等。
 */

import dns from 'node:dns'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isKeepSentinel, normalizeProtocol } from './db.js'
import { ensurePlatformWebForDir, getPlatformWebForDir } from '../platform-web.js'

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

function ipToBigInt(ip) {
  const ver = net.isIP(ip)
  if (ver === 4) {
    return ip.split('.').reduce((acc, oct) => (acc << 8n) + BigInt(Number(oct)), 0n)
  }
  if (ver === 6) {
    let clean = ip.split('%')[0]
    // 展开 IPv4-mapped IPv6（如 ::ffff:127.0.0.1）
    const lastColon = clean.lastIndexOf(':')
    if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
      const v4Part = clean.slice(lastColon + 1)
      const v4Val = ipToBigInt(v4Part)
      if (v4Val == null) return null
      const hi = Number((v4Val >> 16n) & 0xffffn).toString(16)
      const lo = Number(v4Val & 0xffffn).toString(16)
      clean = `${clean.slice(0, lastColon)}:${hi}:${lo}`
    }
    const halves = clean.split('::')
    if (halves.length > 2) return null
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
    const right = halves[1] ? halves[1].split(':').filter(Boolean) : []
    const missing = halves.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0
    const groups = halves.length === 2
      ? [...left, ...Array(missing).fill('0'), ...right]
      : left
    if (groups.length !== 8) return null
    let acc = 0n
    for (const g of groups) {
      acc = (acc << 16n) + BigInt(parseInt(g, 16) || 0)
    }
    return acc
  }
  return null
}

function matchCidr(hostIp, ruleCidr) {
  const slash = ruleCidr.indexOf('/')
  if (slash <= 0) return false
  const netIp = ruleCidr.slice(0, slash).replace(/^\[|\]$/g, '')
  const prefix = Number(ruleCidr.slice(slash + 1))
  const hostVer = net.isIP(hostIp)
  const netVer = net.isIP(netIp)
  if (!hostVer || hostVer !== netVer || !Number.isInteger(prefix)) return false
  const bits = hostVer === 4 ? 32 : 128
  if (prefix < 0 || prefix > bits) return false
  const a = ipToBigInt(hostIp)
  const b = ipToBigInt(netIp)
  if (a == null || b == null) return false
  if (prefix === 0) return true
  const shift = BigInt(bits - prefix)
  return (a >> shift) === (b >> shift)
}

export function shouldBypassProxy(targetHost, noProxyStr, targetPort = '') {
  const h = String(targetHost || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!h) return true
  const items = String(noProxyStr || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  for (const rawRule of items) {
    if (rawRule === '*') return true
    if (rawRule.includes('/')) {
      if (matchCidr(h, rawRule)) return true
      continue
    }
    let ruleHost = rawRule
    let rulePort = ''
    if (rawRule.startsWith('[')) {
      const end = rawRule.indexOf(']')
      if (end > 0) {
        ruleHost = rawRule.slice(1, end)
        if (rawRule[end + 1] === ':') rulePort = rawRule.slice(end + 2)
      }
    } else if (!net.isIPv6(rawRule)) {
      const colon = rawRule.lastIndexOf(':')
      if (colon > 0 && /^\d+$/.test(rawRule.slice(colon + 1))) {
        ruleHost = rawRule.slice(0, colon)
        rulePort = rawRule.slice(colon + 1)
      }
    }
    if (rulePort && targetPort && rulePort !== String(targetPort)) continue
    if (h === ruleHost) return true
    if (ruleHost.startsWith('.') && h.endsWith(ruleHost)) return true
    if (h.endsWith(`.${ruleHost}`)) return true
  }
  return false
}

function isBlockedMetadataIp(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!net.isIP(ip)) return false
  return (
    matchCidr(ip, '169.254.0.0/16')
    || matchCidr(ip, '100.100.100.200/32')
    || matchCidr(ip, 'fe80::/10')
    || matchCidr(ip, 'fd00::/8')
    || matchCidr(ip, '::ffff:169.254.0.0/112')
    || matchCidr(ip, '::ffff:100.100.100.200/128')
    || matchCidr(ip, '::169.254.0.0/112')
    || matchCidr(ip, '::100.100.100.200/128')
    || matchCidr(ip, '64:ff9b::/96')
    || matchCidr(ip, '64:ff9b:1::/48')
  )
}

/** 校验外部 URL 防护 SSRF（拦截云元数据 IP、NAT64/IPv4-mapped 与链路本地元数据段，仍允许本地 Ollama/vLLM 回环） */
export function validateOutboundUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`无效 URL: ${trimmed}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的协议 ${parsed.protocol}，仅允许 http/https`)
  }
  const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw new Error(`URL 缺少主机名: ${trimmed}`)
  if (
    host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'instance-data'
    || host === 'metadata.azure.com'
    || host === '169.254.169.254'
    || host === '169.254.170.2'
    || host === '100.100.100.200'
    || host.endsWith('.metadata.google.internal')
  ) {
    throw new Error(`安全拦截：禁止访问云元数据地址 (${host})`)
  }
  if (net.isIP(host) && isBlockedMetadataIp(host)) {
    throw new Error(`安全拦截：禁止访问元数据或链路本地保留地址 (${host})`)
  }
  return parsed
}

async function assertSafeResolvedHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || net.isIP(host)) return
  let records
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true })
  } catch {
    // 解析失败交由后续实际请求给出统一网络错误
    return
  }
  for (const rec of records || []) {
    if (rec?.address && isBlockedMetadataIp(rec.address)) {
      throw new Error(`安全拦截：域名 ${host} 解析指向元数据或保留地址 (${rec.address})`)
    }
  }
}

function makeAbortError(msg = 'The operation was aborted') {
  return Object.assign(new Error(msg), { name: 'AbortError' })
}

function toHeaders(rawHeaders) {
  const h = new Headers()
  if (!rawHeaders || typeof rawHeaders !== 'object') return h
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (Array.isArray(v)) {
      for (const item of v) h.append(k, String(item))
    } else if (v !== undefined && v !== null) {
      h.set(k, String(v))
    }
  }
  return h
}

function nodeStreamToReadableStream(upstreamRes, signal, cleanup) {
  let closed = false
  const finishCleanup = () => {
    if (closed) return
    closed = true
    cleanup?.()
  }
  return new ReadableStream({
    start(controller) {
      const onData = chunk => {
        if (closed) return
        try {
          controller.enqueue(new Uint8Array(chunk))
        } catch {
          finishCleanup()
          upstreamRes.destroy()
        }
      }
      const onEnd = () => {
        if (closed) return
        finishCleanup()
        try { controller.close() } catch {}
      }
      const onErr = err => {
        if (closed) return
        finishCleanup()
        try { controller.error(err) } catch {}
      }
      const onAbort = () => {
        onErr(makeAbortError())
        upstreamRes.destroy()
      }
      upstreamRes.on('data', onData)
      upstreamRes.on('end', onEnd)
      upstreamRes.on('error', onErr)
      upstreamRes.on('close', () => {
        if (!closed && !upstreamRes.complete) {
          onErr(new Error('上游连接提前关闭'))
        }
      })
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    },
    cancel() {
      finishCleanup()
      upstreamRes.destroy()
    },
  })
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

/**
 * 与标准 fetch 完全兼容的真流式出站代理请求：
 * - 直连或命中 noProxy（含 CIDR）时走原生 fetch 零拷贝流式；
 * - 启用代理时通过 ReadableStream 逐块实时转发 HTTP / HTTPS CONNECT 隧道，严禁 Buffer.concat 整包缓存；
 * - 完整支持 AbortSignal、TLS 握手超时与 204/304 空体状态码。
 */
const MAX_OUTBOUND_REDIRECTS = 5
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'cookie', 'proxy-authorization'])

function stripSensitiveHeadersForCrossOrigin(headersObj) {
  if (!headersObj || typeof headersObj !== 'object') return {}
  const cleaned = {}
  for (const [k, v] of Object.entries(headersObj)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase())) {
      cleaned[k] = v
    }
  }
  return cleaned
}

async function singleHopProxyAwareFetch(store, url, init = {}) {
  const signal = init.signal || null
  if (signal?.aborted) throw makeAbortError()

  const parsed = validateOutboundUrl(url)
  const proxyCfg = store ? getOutboundProxy(store) : { enabled: false }
  const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  if (!proxyCfg?.enabled || !proxyCfg?.url || shouldBypassProxy(parsed.hostname, proxyCfg.noProxy, targetPort)) {
    await assertSafeResolvedHost(parsed.hostname)
    // 禁用底层自动 30x 跳转，交由外层逐跳执行 validateOutboundUrl
    return fetch(url, { ...init, redirect: 'manual' })
  }

  if (/^socks5h?:\/\//i.test(proxyCfg.url)) {
    throw new Error('Node 传输层当前原生支持 http:// 与 https:// 出站代理，请填写 HTTP 代理端口（如 http://127.0.0.1:7890）')
  }

  const proxyUrl = new URL(proxyCfg.url)
  const proxyAuth = proxyUrl.username || proxyUrl.password
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
    : ''
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
  const method = String(init.method || 'GET').toUpperCase()
  const headers = init.headers && typeof init.headers === 'object' ? { ...init.headers } : {}
  const body = init.body ?? null
  const connectTimeoutMs = Math.max(2000, Number(init.connectTimeoutMs) || 15000)

  // HTTP 目标直接向代理发送完整绝对 URL
  if (parsed.protocol === 'http:') {
    return await new Promise((resolve, reject) => {
      let settled = false
      const reqHeaders = { ...headers, host: parsed.host }
      if (proxyAuth) reqHeaders['proxy-authorization'] = proxyAuth
      const req = http.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method,
        path: url,
        headers: reqHeaders,
      }, res => {
        if (settled) return
        settled = true
        clearTimeout(connectTimer)
        const status = res.statusCode || 502
        const resHeaders = toHeaders(res.headers)
        if (NULL_BODY_STATUSES.has(status) || method === 'HEAD') {
          res.resume()
          if (onAbort && signal) signal.removeEventListener('abort', onAbort)
          resolve(new Response(null, { status, headers: resHeaders }))
          return
        }
        const stream = nodeStreamToReadableStream(res, signal, () => {
          if (onAbort && signal) signal.removeEventListener('abort', onAbort)
        })
        resolve(new Response(stream, { status, headers: resHeaders }))
      })
      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          req.destroy(new Error('出站代理响应超时'))
        }
      }, connectTimeoutMs)
      const onAbort = () => {
        clearTimeout(connectTimer)
        if (!settled) {
          settled = true
          req.destroy(makeAbortError())
          reject(makeAbortError())
        }
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      req.on('error', err => {
        clearTimeout(connectTimer)
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
        if (!settled) {
          settled = true
          reject(err)
        }
      })
      if (body != null) req.write(body)
      req.end()
    })
  }

  // HTTPS 目标通过代理建立 CONNECT 隧道 + TLS 握手超时 + 真流式管道
  const portNum = Number(targetPort) || 443
  return await new Promise((resolve, reject) => {
    let settled = false
    let tlsSocket = null
    let upstreamReq = null
    let tlsTimer = null

    const cleanupPreHeaders = () => {
      clearTimeout(connectTimer)
      clearTimeout(tlsTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const failOnce = err => {
      cleanupPreHeaders()
      if (!settled) {
        settled = true
        reject(err)
      }
    }
    const onAbort = () => {
      const err = makeAbortError()
      upstreamReq?.destroy(err)
      tlsSocket?.destroy(err)
      connectReq?.destroy(err)
      failOnce(err)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    const connectHeaders = { host: `${parsed.hostname}:${portNum}` }
    if (proxyAuth) connectHeaders['proxy-authorization'] = proxyAuth
    const connectReq = (proxyUrl.protocol === 'https:' ? https : http).request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${portNum}`,
      headers: connectHeaders,
    })
    const connectTimer = setTimeout(() => {
      connectReq.destroy(new Error('出站代理 CONNECT 握手超时'))
    }, connectTimeoutMs)

    connectReq.on('connect', (res, socket) => {
      clearTimeout(connectTimer)
      if (signal?.aborted) {
        socket.destroy()
        return failOnce(makeAbortError())
      }
      if (res.statusCode !== 200) {
        socket.destroy()
        return failOnce(new Error(`出站代理 CONNECT 握手失败 (HTTP ${res.statusCode})`))
      }
      tlsSocket = tls.connect({ socket, servername: parsed.hostname })
      tlsTimer = setTimeout(() => {
        tlsSocket?.destroy(new Error('出站代理 TLS 握手超时'))
      }, connectTimeoutMs)
      tlsSocket.once('secureConnect', () => clearTimeout(tlsTimer))
      tlsSocket.on('error', err => failOnce(err))

      upstreamReq = https.request({
        host: parsed.hostname,
        port: portNum,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: { ...headers, host: parsed.host },
        createConnection: () => tlsSocket,
      }, upstreamRes => {
        if (settled) return
        settled = true
        clearTimeout(tlsTimer)
        const status = upstreamRes.statusCode || 502
        const resHeaders = toHeaders(upstreamRes.headers)
        if (NULL_BODY_STATUSES.has(status) || method === 'HEAD') {
          upstreamRes.resume()
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve(new Response(null, { status, headers: resHeaders }))
          return
        }
        const stream = nodeStreamToReadableStream(upstreamRes, signal, () => {
          if (signal) signal.removeEventListener('abort', onAbort)
        })
        resolve(new Response(stream, { status, headers: resHeaders }))
      })
      upstreamReq.on('error', err => failOnce(err))
      if (body != null) upstreamReq.write(body)
      upstreamReq.end()
    })
    connectReq.on('error', err => failOnce(err))
    connectReq.end()
  })
}

export async function proxyAwareFetch(store, url, init = {}) {
  const redirectPolicy = init.redirect || 'follow'
  let currentUrl = String(url || '')
  let currentInit = { ...init, redirect: 'manual' }
  const maxRedirects = Number.isInteger(init.maxRedirects) ? Math.max(0, Math.min(5, init.maxRedirects)) : MAX_OUTBOUND_REDIRECTS

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const resp = await singleHopProxyAwareFetch(store, currentUrl, currentInit)
    if (redirectPolicy === 'manual' || !REDIRECT_STATUSES.has(resp.status)) {
      return resp
    }
    const location = resp.headers.get('location')
    if (!location) return resp
    try { await resp.body?.cancel?.() } catch {}
    if (redirectPolicy === 'error') {
      throw new Error(`安全拦截：请求被重定向且策略禁止跳转 (${resp.status})`)
    }
    if (hop >= maxRedirects) {
      throw new Error(`出站请求重定向次数超过上限 (${maxRedirects})`)
    }
    const prevParsed = new URL(currentUrl)
    const nextUrl = new URL(location, currentUrl).toString()
    const nextParsed = validateOutboundUrl(nextUrl)
    const crossOrigin = prevParsed.origin !== nextParsed.origin
    const curMethod = String(currentInit.method || 'GET').toUpperCase()
    const shouldDropToGet = (resp.status === 301 || resp.status === 302 || resp.status === 303)
      && curMethod !== 'GET' && curMethod !== 'HEAD'
    currentInit = {
      ...currentInit,
      method: shouldDropToGet ? 'GET' : curMethod,
      body: shouldDropToGet ? undefined : currentInit.body,
      headers: crossOrigin ? stripSensitiveHeadersForCrossOrigin(currentInit.headers) : currentInit.headers,
    }
    currentUrl = nextUrl
  }
  throw new Error(`出站请求重定向次数超过上限 (${maxRedirects})`)
}

async function readResponseBufferBounded(resp, maxBytes = DEFAULT_MAX_RESPONSE_BYTES) {
  if (!resp.body) return Buffer.alloc(0)
  const limit = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_RESPONSE_BYTES)
  const reader = resp.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength) {
        total += value.byteLength
        if (total > limit) {
          try { await reader.cancel() } catch {}
          throw new Error(`响应体超过 ${limit} 字节上限`)
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    }
    return Buffer.concat(chunks, total)
  } finally {
    try { reader.releaseLock() } catch {}
  }
}

export async function proxyAwareRequest(store, targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 20000, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, redirect = 'follow' } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await proxyAwareFetch(store, targetUrl, {
      method,
      headers,
      body: body != null ? body : undefined,
      signal: controller.signal,
      connectTimeoutMs: Math.min(timeoutMs, 15000),
      redirect,
    })
    const buf = await readResponseBufferBounded(resp, maxBytes)
    return {
      status: resp.status,
      ok: resp.ok,
      text: buf.toString('utf8'),
      buffer: buf,
      headers: Object.fromEntries(resp.headers.entries()),
    }
  } finally {
    clearTimeout(timer)
  }
}

function parseDotenvLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  const stripped = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
  const eq = stripped.indexOf('=')
  if (eq <= 0) return null
  const key = stripped.slice(0, eq).trim()
  let val = stripped.slice(eq + 1).trim()
  if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
    val = val.slice(1, -1)
  }
  return [key, val]
}

function readJsonRelaxed(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null
    let raw = fs.readFileSync(filePath, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    try { return JSON.parse(raw) } catch {}
    const stripped = raw
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/,\s*([}\]])/g, '$1')
    return JSON.parse(stripped)
  } catch {
    return null
  }
}

/** 运行时解析 Provider API Key（支持 secret_ref env 引用） */
export function resolveProviderApiKey(provider, openclawDir = '') {
  const inlineKey = provider?.apiKey ? String(provider.apiKey).trim() : ''
  if (inlineKey && provider?.authMode !== 'secret_ref') {
    return String(provider.apiKey)
  }
  const ref = provider?.apiKeyRef
  if (!ref || typeof ref !== 'object') return inlineKey ? String(provider.apiKey) : ''
  const source = String(ref.source || '').trim()
  const id = String(ref.id || '').trim()
  if (source !== 'env' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) {
    throw new Error(`渠道「${provider.name || provider.id}」使用了暂不支持直连解析的 SecretRef (source=${source})`)
  }
  if (openclawDir) {
    const oc = readJsonRelaxed(path.join(openclawDir, 'openclaw.json'))
    const fromOc = oc?.env?.[id]
    if (typeof fromOc === 'string' && fromOc.trim()) return fromOc
    const envFile = path.join(openclawDir, '.env')
    if (fs.existsSync(envFile)) {
      for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const parsed = parseDotenvLine(line)
        if (parsed && parsed[0] === id && parsed[1].trim()) return parsed[1]
      }
    }
  }
  if (process.env[id] && String(process.env[id]).trim()) return String(process.env[id])
  throw new Error(`渠道「${provider.name || provider.id}」引用的环境变量 ${id} 未在 openclaw.json env、.env 或进程环境中配置`)
}

/** 解析 ClawPanel 官方通道（优先读取 Web Vault 绑定态，回退 openclaw.json，不再读取无效 clawpanel.json 幽灵分支） */
export function resolveOfficialProvider(store) {
  const dir = store?.openclawDir || ''
  if (!dir) return null
  const vaultFile = path.join(dir, 'clawpanel', 'platform-vault.enc.json')
  const pw = getPlatformWebForDir(dir) || (fs.existsSync(vaultFile) ? ensurePlatformWebForDir(dir) : null)
  const fromVault = pw?.getOfficialRouterProvider?.() || null
  if (fromVault) return fromVault

  const ocDoc = readJsonRelaxed(path.join(dir, 'openclaw.json'))
  const entry = ocDoc?.models?.providers?.['clawpanel-official']
  if (entry && typeof entry === 'object' && entry.baseUrl && entry.apiKey && !String(entry.baseUrl).startsWith('http://127.0.0.1:1/')) {
    const models = Array.isArray(entry.models) ? entry.models : []
    return {
      id: 'clawpanel-official',
      name: 'ClawPanel 官方通道',
      presetKey: 'clawpanel-official',
      protocol: normalizeProtocol(entry.api || 'openai-completions'),
      baseUrl: String(entry.baseUrl).trim().replace(/\/+$/, ''),
      authMode: 'official_vault',
      apiKey: String(entry.apiKey),
      apiKeyRef: null,
      providerConfig: {},
      models,
      defaultModel: String(models[0]?.id || '').trim(),
      priority: 0,
      enabled: true,
      credentialVersion: 0,
      costMultiplier: 1.0,
    }
  }
  return null
}

function resolveCredentials(store, req = {}) {
  const providerId = String(req?.providerId || '').trim()
  const saved = providerId ? store.getProviderPrivate(providerId) : null
  const baseUrl = String(req?.baseUrl || '').trim() || saved?.baseUrl || ''
  const rawKey = String(req?.apiKey ?? '').trim()
  const apiKey = isKeepSentinel(rawKey)
    ? (saved ? resolveProviderApiKey(saved, store?.openclawDir || '') : '')
    : rawKey
  const protocol = String(req?.protocol || '').trim()
    ? normalizeProtocol(req.protocol)
    : (saved?.protocol || 'openai-completions')
  if (!baseUrl) throw new Error('请先填写或选择一个有效的 Base URL')
  validateOutboundUrl(baseUrl)
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, protocol, saved }
}

function buildModelsProbeRequest(base, protocol, apiKey) {
  const headers = { accept: 'application/json' }
  if (protocol === 'google-generative-ai') {
    const url = apiKey ? `${base}/models?key=${encodeURIComponent(apiKey)}` : `${base}/models`
    return { url, headers }
  }
  if (protocol === 'anthropic-messages') {
    const url = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
    headers['anthropic-version'] = '2023-06-01'
    if (apiKey) headers['x-api-key'] = apiKey
    return { url, headers }
  }
  if (protocol === 'azure-openai-responses') {
    if (apiKey) headers['api-key'] = apiKey
    return { url: `${base}/models`, headers }
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return { url: `${base}/models`, headers }
}

function extractModelEntry(item) {
  const rawId = typeof item === 'string' ? item : String(item?.id || item?.name || '')
  const cleaned = rawId.trim().replace(/^models\//, '')
  if (!cleaned) return null
  const out = { id: cleaned }
  if (item && typeof item === 'object') {
    const rawName = String(item.displayName || item.display_name || item.name || '').trim().replace(/^models\//, '')
    if (rawName && rawName !== cleaned) out.name = rawName
    const cw = Number(
      item.contextWindow ?? item.context_window ?? item.context_length
      ?? item.inputTokenLimit ?? item.input_token_limit ?? item.top_provider?.context_length
    )
    if (Number.isInteger(cw) && cw > 0) out.contextWindow = cw
    const mt = Number(
      item.maxTokens ?? item.max_tokens ?? item.max_output_tokens
      ?? item.outputTokenLimit ?? item.output_token_limit ?? item.top_provider?.max_completion_tokens
    )
    if (Number.isInteger(mt) && mt > 0) out.maxTokens = mt
    const reasoning = item.reasoning ?? item.thinking ?? item.capabilities?.reasoning
    if (typeof reasoning === 'boolean') out.reasoning = reasoning
  }
  return out
}

export async function fetchProviderModels(store, req = {}) {
  const { baseUrl, apiKey, protocol } = resolveCredentials(store, req)
  const { url, headers } = buildModelsProbeRequest(baseUrl, protocol, apiKey)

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
  const map = new Map()
  for (const item of items) {
    const entry = extractModelEntry(item)
    if (entry && !map.has(entry.id)) map.set(entry.id, entry)
  }
  const models = Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id))
  return { ok: true, endpoint: url, status: resp.status, latencyMs, count: models.length, models }
}

export async function testProviderEndpoints(store, req = {}) {
  const { baseUrl: primaryUrl, apiKey, protocol } = resolveCredentials(store, req)
  const urls = []
  const seen = new Set()
  const rawList = Array.isArray(req?.endpoints) ? req.endpoints : []
  rawList.forEach((item, idx) => {
    const u = (typeof item === 'string' ? item : String(item?.url || '')).trim().replace(/\/+$/, '')
    const label = (typeof item === 'string' ? '' : String(item?.label || '')).trim() || `线路 ${idx + 1}`
    if (!u) return
    validateOutboundUrl(u)
    if (!seen.has(u)) {
      seen.add(u)
      urls.push({ url: u, label })
    }
  })
  if (!urls.length) urls.push({ url: primaryUrl, label: '主端点' })

  const results = await Promise.all(urls.map(async ({ url: base, label }) => {
    const { url: probeUrl, headers } = buildModelsProbeRequest(base, protocol, apiKey)
    const started = Date.now()
    try {
      const resp = await proxyAwareRequest(store, probeUrl, { method: 'GET', headers, timeoutMs: 12000 })
      const latencyMs = Date.now() - started
      const ok = resp.status >= 200 && resp.status < 400
      return {
        url: base,
        label,
        ok,
        reachable: resp.status > 0 && resp.status < 500,
        status: resp.status,
        latencyMs,
        error: ok ? '' : `HTTP ${resp.status}`,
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
  // 严禁把 401/403/404/5xx 选为 fastestUrl
  const fastestUrl = results[0]?.ok ? results[0].url : ''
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
  validateOutboundUrl(primaryUrl)

  const authMode = String(cfgOverride.authMode || tpl.authMode || 'bearer')
  const extraHeaders = (cfgOverride.headers && typeof cfgOverride.headers === 'object') ? cfgOverride.headers : {}
  const authHeaders = {
    ...(authMode === 'x-api-key' ? { 'x-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }),
    accept: 'application/json',
    ...extraHeaders,
  }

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

  const usedPath = cfgOverride.usedPath || tpl.usedPath || ''
  let secondaryDoc = null
  if (tpl.secondaryUrlTemplate) {
    const secUrl = tpl.secondaryUrlTemplate.replaceAll('{{origin}}', origin).replaceAll('{{baseUrl}}', baseUrl)
    try {
      validateOutboundUrl(secUrl)
      const sr = await proxyAwareRequest(store, secUrl, { method: 'GET', headers: authHeaders, timeoutMs: 12000 })
      if (sr.ok) secondaryDoc = JSON.parse(sr.text)
      const hasUsed = secondaryDoc != null && asFiniteNum(extractJsonPath(secondaryDoc, usedPath)) != null
      if (!hasUsed && secUrl.includes('/dashboard/billing/usage') && !secUrl.includes('?')) {
        const end = new Date(Date.now() + 86400_000).toISOString().slice(0, 10)
        const start = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10)
        const sr2 = await proxyAwareRequest(store, `${secUrl}?start_date=${start}&end_date=${end}`, {
          method: 'GET',
          headers: authHeaders,
          timeoutMs: 12000,
        })
        if (sr2.ok) secondaryDoc = JSON.parse(sr2.text)
      }
    } catch {
      // 副接口失败不影响主结果
    }
  }

  const balancePath = cfgOverride.balancePath || tpl.balancePath || ''
  const totalPath = cfgOverride.totalPath || tpl.totalPath || ''
  const usedScale = Number(cfgOverride.usedScale ?? tpl.usedScale) || 1.0

  const total = asFiniteNum(extractJsonPath(doc, totalPath))
  const usedRaw = secondaryDoc != null
    ? (asFiniteNum(extractJsonPath(secondaryDoc, usedPath)) ?? asFiniteNum(extractJsonPath(doc, usedPath)))
    : asFiniteNum(extractJsonPath(doc, usedPath))
  const used = usedRaw != null ? usedRaw * usedScale : null
  let remaining = asFiniteNum(extractJsonPath(doc, balancePath))
  if (remaining == null && total != null) {
    remaining = used != null ? Math.max(0, total - used) : total
  }

  const sanitizeCurrency = raw => {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim()
    return /^[A-Za-z0-9$¥€£₩₹฿₿._-]{1,16}$/.test(trimmed) ? trimmed : ''
  }
  const extractedCurrency =
    (cfgOverride.currencyPath ? sanitizeCurrency(extractJsonPath(doc, cfgOverride.currencyPath)) : '')
    || (tpl.currencyPath ? sanitizeCurrency(extractJsonPath(doc, tpl.currencyPath)) : '')
  const currency =
    extractedCurrency
    || sanitizeCurrency(cfgOverride.currency)
    || sanitizeCurrency(tpl.currency)
    || 'USD'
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
    store.updateProviderBalanceOnly(saved.id, snapshot)
  }
  return snapshot
}

const PROTOCOL_URL_SUFFIXES = [
  { suffix: '/v1beta/models', hint: 'google-generative-ai', hasV1Beta: true },
  { suffix: '/v1/chat/completions', hint: 'openai-completions', hasV1: true },
  { suffix: '/v1/responses', hint: 'openai-responses', hasV1: true },
  { suffix: '/v1/messages', hint: 'anthropic-messages', hasV1: true },
  { suffix: '/v1/models', hint: '', hasV1: true },
  { suffix: '/chat/completions', hint: 'openai-completions' },
  { suffix: '/responses', hint: 'openai-responses' },
  { suffix: '/messages', hint: 'anthropic-messages' },
  { suffix: '/models', hint: '' },
]

/** 规范化用户粘贴的接口地址，剥离尾部常见端点路径并推导各协议探测基址 */
export function normalizeProviderBaseUrl(rawUrl) {
  const originalUrl = String(rawUrl || '').trim()
  if (!originalUrl) throw new Error('请先填写 Base URL')
  validateOutboundUrl(originalUrl)
  const trimmed = originalUrl.replace(/\/+$/, '')

  let stripped = trimmed
  let hadSuffix = false
  let endpointHint = ''
  let hadV1 = false
  let hadV1Beta = false

  const gemActionMatch = trimmed.match(/^(.*)\/v1beta\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/i)
  if (gemActionMatch && gemActionMatch[1]) {
    stripped = gemActionMatch[1].replace(/\/+$/, '')
    hadSuffix = true
    endpointHint = 'google-generative-ai'
    hadV1Beta = true
  } else {
    const lower = trimmed.toLowerCase()
    for (const item of PROTOCOL_URL_SUFFIXES) {
      if (lower.endsWith(item.suffix)) {
        stripped = trimmed.slice(0, trimmed.length - item.suffix.length).replace(/\/+$/, '')
        hadSuffix = true
        endpointHint = item.hint
        hadV1 = Boolean(item.hasV1)
        hadV1Beta = Boolean(item.hasV1Beta)
        break
      }
    }
  }

  let baseRoot = stripped
  if (/\/v1beta$/i.test(stripped)) {
    baseRoot = stripped.slice(0, -'/v1beta'.length)
    hadV1Beta = true
  } else if (/\/v1$/i.test(stripped)) {
    baseRoot = stripped.slice(0, -'/v1'.length)
    hadV1 = true
  }

  const v1Base = /\/v1$/i.test(stripped) ? stripped : `${baseRoot}/v1`
  const geminiBase = /\/v1beta$/i.test(stripped) ? stripped : `${baseRoot}/v1beta`
  return {
    originalUrl,
    trimmed,
    stripped,
    baseRoot,
    v1Base,
    geminiBase,
    hadSuffix,
    hadV1,
    hadV1Beta,
    endpointHint,
  }
}

function classifyHttpProbe(status, text) {
  if (status >= 200 && status < 300) return { ok: true, tier: 100 }
  const lower = String(text || '').toLowerCase()
  if (status === 400 || status === 422) {
    // 排除被路由网关返回 400/422 的未知路径错误
    const looksLikeNotFound = lower.includes('invalid url') || lower.includes('unknown endpoint') || lower.includes('cannot post')
    if (!looksLikeNotFound) return { ok: false, tier: 40 }
  }
  if (status === 401 || status === 403) return { ok: false, tier: 30 }
  return { ok: false, tier: 0 }
}

function urlDomainHint(url) {
  const lower = String(url || '').toLowerCase()
  if (lower.includes('anthropic') || lower.includes('claude')) return 'anthropic-messages'
  if (lower.includes('generativelanguage.googleapis.com') || lower.includes('gemini')) return 'google-generative-ai'
  if (lower.includes('api.openai.com')) return 'openai-completions'
  return ''
}

function buildProbeDetail(method, probeUrl, status, text, extra = '') {
  let pathname = probeUrl
  try {
    pathname = new URL(probeUrl).pathname
  } catch {}
  if (status >= 200 && status < 300) {
    return `${method} ${pathname} -> HTTP ${status}${extra ? ` (${extra})` : ''}`
  }
  const snippet = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  return `${method} ${pathname} -> HTTP ${status}${snippet ? `: ${snippet}` : ''}`
}

/** 自动探测上游 API 协议与规范化 Base URL（支持 4 种主流协议并复用出站代理与 SSRF 校验） */
export async function detectProviderProtocol(store, req = {}) {
  const providerId = String(req?.providerId || '').trim()
  const saved = providerId && providerId !== 'clawpanel-official'
    ? store.getProviderPrivate(providerId)
    : null
  const official = providerId === 'clawpanel-official'
    ? resolveOfficialProvider(store)
    : null
  const refProvider = saved || official

  const rawBaseUrl = String(req?.baseUrl || '').trim() || refProvider?.baseUrl || ''
  const norm = normalizeProviderBaseUrl(rawBaseUrl)

  const rawKey = String(req?.apiKey ?? '').trim()
  let apiKey = ''
  if (rawKey && !isKeepSentinel(rawKey)) {
    apiKey = rawKey
  } else if (refProvider) {
    apiKey = resolveProviderApiKey(refProvider, store?.openclawDir || '')
  }

  const probeTimeout = 6000

  const probeOpenaiCompletions = async () => {
    const started = Date.now()
    const headers = { accept: 'application/json' }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const modelsUrl = `${norm.v1Base}/models`
    try {
      const r1 = await proxyAwareRequest(store, modelsUrl, { method: 'GET', headers, timeoutMs: probeTimeout })
      let cls = classifyHttpProbe(r1.status, r1.text)
      if (cls.ok) {
        let modelCount = 0
        let claudeOnly = false
        try {
          const doc = JSON.parse(r1.text)
          const arr = Array.isArray(doc?.data) ? doc.data : (Array.isArray(doc?.models) ? doc.models : [])
          modelCount = arr.length
          if (arr.length > 0) {
            const ids = arr.map(m => String(m?.id || m?.name || m || '').toLowerCase())
            claudeOnly = ids.every(id => id.includes('claude')) && ids.some(id => id.includes('claude'))
          }
        } catch {}
        return {
          protocol: 'openai-completions',
          ok: true,
          statusCode: r1.status,
          latencyMs: Date.now() - started,
          detail: buildProbeDetail('GET', modelsUrl, r1.status, r1.text, modelCount ? `${modelCount} 个模型` : ''),
          _score: cls.tier,
          _claudeOnly: claudeOnly,
          _usedRootNoV1: false,
        }
      }
      if (r1.status === 404 || r1.status === 405 || r1.status === 501) {
        const chatBody = JSON.stringify({
          model: 'gpt-4o-mini',
          max_tokens: 1,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        })
        const chatHeaders = { ...headers, 'content-type': 'application/json' }
        const v1ChatUrl = `${norm.v1Base}/chat/completions`
        const r2 = await proxyAwareRequest(store, v1ChatUrl, { method: 'POST', headers: chatHeaders, body: chatBody, timeoutMs: probeTimeout })
        cls = classifyHttpProbe(r2.status, r2.text)
        if (cls.tier > 0 || norm.v1Base === norm.baseRoot) {
          return {
            protocol: 'openai-completions',
            ok: cls.ok,
            statusCode: r2.status,
            latencyMs: Date.now() - started,
            detail: buildProbeDetail('POST', v1ChatUrl, r2.status, r2.text),
            _score: cls.tier,
            _claudeOnly: false,
            _usedRootNoV1: false,
          }
        }
        const rootChatUrl = `${norm.baseRoot}/chat/completions`
        const r3 = await proxyAwareRequest(store, rootChatUrl, { method: 'POST', headers: chatHeaders, body: chatBody, timeoutMs: probeTimeout })
        const cls3 = classifyHttpProbe(r3.status, r3.text)
        return {
          protocol: 'openai-completions',
          ok: cls3.ok,
          statusCode: r3.status,
          latencyMs: Date.now() - started,
          detail: buildProbeDetail('POST', rootChatUrl, r3.status, r3.text),
          _score: cls3.tier,
          _claudeOnly: false,
          _usedRootNoV1: cls3.tier > 0,
        }
      }
      return {
        protocol: 'openai-completions',
        ok: false,
        statusCode: r1.status,
        latencyMs: Date.now() - started,
        detail: buildProbeDetail('GET', modelsUrl, r1.status, r1.text),
        _score: cls.tier,
        _claudeOnly: false,
        _usedRootNoV1: false,
      }
    } catch (err) {
      return {
        protocol: 'openai-completions',
        ok: false,
        statusCode: 0,
        latencyMs: Date.now() - started,
        detail: err?.name === 'AbortError' ? '连接超时' : String(err?.message || err).slice(0, 140),
        _score: 0,
        _claudeOnly: false,
        _usedRootNoV1: false,
      }
    }
  }

  const probeOpenaiResponses = async () => {
    const started = Date.now()
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
    }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const url = `${norm.v1Base}/responses`
    const body = JSON.stringify({ model: 'gpt-5', input: 'hi', max_output_tokens: 16, stream: false })
    try {
      const r = await proxyAwareRequest(store, url, { method: 'POST', headers, body, timeoutMs: probeTimeout })
      let cls = classifyHttpProbe(r.status, r.text)
      if (cls.tier === 0 && (r.status === 404 || r.status === 405) && !norm.hadV1 && norm.baseRoot !== norm.v1Base) {
        const rootUrl = `${norm.baseRoot}/responses`
        const rRoot = await proxyAwareRequest(store, rootUrl, { method: 'POST', headers, body, timeoutMs: probeTimeout })
        const clsRoot = classifyHttpProbe(rRoot.status, rRoot.text)
        return {
          protocol: 'openai-responses',
          ok: clsRoot.ok,
          statusCode: rRoot.status,
          latencyMs: Date.now() - started,
          detail: buildProbeDetail('POST', rootUrl, rRoot.status, rRoot.text),
          _score: clsRoot.tier,
          _usedRootNoV1: clsRoot.tier > 0,
        }
      }
      return {
        protocol: 'openai-responses',
        ok: cls.ok,
        statusCode: r.status,
        latencyMs: Date.now() - started,
        detail: buildProbeDetail('POST', url, r.status, r.text),
        _score: cls.tier,
        _usedRootNoV1: false,
      }
    } catch (err) {
      return {
        protocol: 'openai-responses',
        ok: false,
        statusCode: 0,
        latencyMs: Date.now() - started,
        detail: err?.name === 'AbortError' ? '连接超时' : String(err?.message || err).slice(0, 140),
        _score: 0,
        _usedRootNoV1: false,
      }
    }
  }

  const probeAnthropic = async () => {
    const started = Date.now()
    const headers = {
      accept: 'application/json',
      'anthropic-version': '2023-06-01',
    }
    if (apiKey) headers['x-api-key'] = apiKey
    const modelsUrl = `${norm.v1Base}/models`
    try {
      const r1 = await proxyAwareRequest(store, modelsUrl, { method: 'GET', headers, timeoutMs: probeTimeout })
      const cls1 = classifyHttpProbe(r1.status, r1.text)
      if (cls1.ok) {
        let modelCount = 0
        let hasClaude = false
        try {
          const doc = JSON.parse(r1.text)
          const arr = Array.isArray(doc?.data) ? doc.data : []
          modelCount = arr.length
          hasClaude = arr.some(m => String(m?.id || '').toLowerCase().includes('claude'))
        } catch {}
        return {
          protocol: 'anthropic-messages',
          ok: true,
          statusCode: r1.status,
          latencyMs: Date.now() - started,
          detail: buildProbeDetail('GET', modelsUrl, r1.status, r1.text, modelCount ? `${modelCount} 个模型` : ''),
          _score: cls1.tier + (hasClaude ? 6 : 0),
        }
      }
      if (r1.status === 404 || r1.status === 405 || r1.status === 501) {
        const msgUrl = `${norm.v1Base}/messages`
        const body = JSON.stringify({
          model: 'claude-3-5-sonnet-20241022',
          max_tokens: 1,
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        })
        const r2 = await proxyAwareRequest(store, msgUrl, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body,
          timeoutMs: probeTimeout,
        })
        const cls2 = classifyHttpProbe(r2.status, r2.text)
        return {
          protocol: 'anthropic-messages',
          ok: cls2.ok,
          statusCode: r2.status,
          latencyMs: Date.now() - started,
          detail: buildProbeDetail('POST', msgUrl, r2.status, r2.text),
          _score: cls2.tier,
        }
      }
      return {
        protocol: 'anthropic-messages',
        ok: false,
        statusCode: r1.status,
        latencyMs: Date.now() - started,
        detail: buildProbeDetail('GET', modelsUrl, r1.status, r1.text),
        _score: cls1.tier,
      }
    } catch (err) {
      return {
        protocol: 'anthropic-messages',
        ok: false,
        statusCode: 0,
        latencyMs: Date.now() - started,
        detail: err?.name === 'AbortError' ? '连接超时' : String(err?.message || err).slice(0, 140),
        _score: 0,
      }
    }
  }

  const probeGemini = async () => {
    const started = Date.now()
    const url = apiKey
      ? `${norm.geminiBase}/models?key=${encodeURIComponent(apiKey)}`
      : `${norm.geminiBase}/models`
    try {
      const r = await proxyAwareRequest(store, url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: probeTimeout,
      })
      const cls = classifyHttpProbe(r.status, r.text)
      let modelCount = 0
      if (cls.ok) {
        try {
          const doc = JSON.parse(r.text)
          if (Array.isArray(doc?.models)) modelCount = doc.models.length
        } catch {}
      }
      return {
        protocol: 'google-generative-ai',
        ok: cls.ok,
        statusCode: r.status,
        latencyMs: Date.now() - started,
        detail: buildProbeDetail('GET', `${norm.geminiBase}/models`, r.status, r.text, modelCount ? `${modelCount} 个模型` : ''),
        _score: cls.tier + (modelCount > 0 ? 5 : 0),
      }
    } catch (err) {
      return {
        protocol: 'google-generative-ai',
        ok: false,
        statusCode: 0,
        latencyMs: Date.now() - started,
        detail: err?.name === 'AbortError' ? '连接超时' : String(err?.message || err).slice(0, 140),
        _score: 0,
      }
    }
  }

  const rawCandidates = await Promise.all([
    probeOpenaiCompletions(),
    probeOpenaiResponses(),
    probeAnthropic(),
    probeGemini(),
  ])

  const domainHint = urlDomainHint(norm.originalUrl)
  let best = rawCandidates[0]
  let bestScore = -1
  for (const c of rawCandidates) {
    let score = c._score
    if (norm.endpointHint && c.protocol === norm.endpointHint) score += 15
    else if (domainHint && c.protocol === domainHint) score += 10
    if (c.protocol === 'openai-completions' && score > 0) {
      score += c._claudeOnly ? 0 : 4
    }
    if (score > bestScore) {
      bestScore = score
      best = c
    }
  }

  const recommendedProtocol = bestScore > 0
    ? best.protocol
    : (norm.endpointHint || domainHint || 'openai-completions')

  let normalizedUrl = norm.trimmed
  if (norm.hadSuffix) {
    if (recommendedProtocol === 'anthropic-messages') {
      normalizedUrl = norm.baseRoot
    } else if (recommendedProtocol === 'google-generative-ai') {
      normalizedUrl = norm.geminiBase
    } else {
      const winner = rawCandidates.find(c => c.protocol === recommendedProtocol)
      normalizedUrl = winner?._usedRootNoV1
        ? norm.baseRoot
        : (norm.hadV1 || norm.v1Base !== norm.baseRoot ? norm.v1Base : norm.baseRoot)
      if (!norm.hadV1 && norm.stripped === norm.baseRoot && !winner?._usedRootNoV1) {
        normalizedUrl = norm.baseRoot
      }
    }
  } else if (recommendedProtocol === 'google-generative-ai' && !norm.hadV1Beta && best._score >= 100) {
    normalizedUrl = norm.geminiBase
  }

  const candidates = rawCandidates.map(({ protocol, ok, statusCode, latencyMs, detail }) => ({
    protocol,
    ok,
    statusCode,
    latencyMs,
    detail,
  }))

  return {
    ok: true,
    originalUrl: norm.originalUrl,
    normalizedUrl,
    wasNormalized: normalizedUrl !== norm.originalUrl,
    recommendedProtocol,
    candidates,
  }
}
