/**
 * AES-256-GCM 加密备份包与 WebDAV 双向云同步（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/sync.rs` 保持 100% 字节级密文格式互通。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { apiKeyMask, isKeepSentinel, normalizeProviderInput } from './db.js'
import { proxyAwareRequest, validateOutboundUrl } from './presets-net.js'
import { writeTextAtomic } from './snapshot.js'

const BUNDLE_FORMAT = 'clawpanel-switch-bundle-v1'
const PBKDF2_ITERS = 100_000
const MIN_PBKDF2_ITERS = 10_000
const MAX_PBKDF2_ITERS = 5_000_000
const WEBDAV_META_KEY = 'webdav_sync_config'
const MAX_PRE_IMPORT_BACKUPS = 10
const WEBDAV_MAX_RESPONSE_BYTES = 32 * 1024 * 1024

function stripUrlCredentials(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
      return u.toString().replace(/\/+$/, s.endsWith('/') ? '/' : '')
    }
  } catch {}
  return s
}

function redactProviderConfigSecrets(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return {}
  const next = JSON.parse(JSON.stringify(cfg))
  if (next.headers && typeof next.headers === 'object') next.headers = {}
  if (next.balanceConfig && typeof next.balanceConfig === 'object' && !Array.isArray(next.balanceConfig)) {
    if (next.balanceConfig.headers && typeof next.balanceConfig.headers === 'object') {
      next.balanceConfig.headers = {}
    }
  }
  return next
}

function validateWebdavRemotePath(rawPath) {
  const input = String(rawPath ?? 'clawpanel-switch-bundle.json').trim()
  if (!input || input === '/') return 'clawpanel-switch-bundle.json'
  if (input.includes('\0') || input.includes('\\') || input.includes('?') || input.includes('#')) {
    throw new Error('WebDAV 远端路径包含非法字符（禁止 \\ ? # 或空字节）')
  }
  const normalized = input.replace(/^\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  if (!segments.length) return 'clawpanel-switch-bundle.json'
  for (const seg of segments) {
    let decoded = seg
    try { decoded = decodeURIComponent(seg) } catch {}
    if (seg === '.' || seg === '..' || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      throw new Error(`WebDAV 远端路径不允许包含目录穿越段: ${seg}`)
    }
  }
  return segments.join('/')
}

function buildWebdavTargetUrl(baseUrl, remotePath) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '')
  validateOutboundUrl(cleanBase)
  const cleanRemote = validateWebdavRemotePath(remotePath)
  const encodedPath = cleanRemote.split('/').map(seg => encodeURIComponent(seg)).join('/')
  const fullUrl = `${cleanBase}/${encodedPath}`
  validateOutboundUrl(fullUrl)
  return { baseUrl: cleanBase, remotePath: cleanRemote, fullUrl }
}

function prunePreImportBackups(backupDir) {
  try {
    const files = fs.readdirSync(backupDir)
      .filter(name => name.startsWith('pre-import-') && name.endsWith('.json'))
      .sort()
      .reverse()
    for (const oldName of files.slice(MAX_PRE_IMPORT_BACKUPS)) {
      try { fs.unlinkSync(path.join(backupDir, oldName)) } catch {}
    }
  } catch {}
}

function deriveKey(passphrase, salt, iterations = PBKDF2_ITERS) {
  return crypto.pbkdf2Sync(String(passphrase), salt, iterations, 32, 'sha256')
}

export function encryptJsonPayload(plainJson, passphrase) {
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = deriveKey(passphrase, salt, PBKDF2_ITERS)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(String(plainJson), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    format: BUNDLE_FORMAT,
    encrypted: true,
    kdf: 'pbkdf2-sha256',
    iterations: PBKDF2_ITERS,
    cipher: 'aes-256-gcm',
    saltB64: salt.toString('base64'),
    ivB64: iv.toString('base64'),
    ciphertextB64: Buffer.concat([enc, tag]).toString('base64'),
    exportedAt: new Date().toISOString(),
  }
}

export function decryptJsonPayload(envelope, passphrase) {
  if (!passphrase) throw new Error('该备份包已加密，请输入解密口令')
  if (envelope?.kdf && envelope.kdf !== 'pbkdf2-sha256') {
    throw new Error(`不支持的 KDF 算法: ${envelope.kdf}`)
  }
  if (envelope?.cipher && envelope.cipher !== 'aes-256-gcm') {
    throw new Error(`不支持的加密算法: ${envelope.cipher}`)
  }
  const rawIters = envelope?.iterations
  const iterations = rawIters == null ? PBKDF2_ITERS : Number(rawIters)
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERS || iterations > MAX_PBKDF2_ITERS) {
    throw new Error(`备份包 KDF 迭代次数无效: ${rawIters}`)
  }
  const salt = Buffer.from(String(envelope?.saltB64 || ''), 'base64')
  const iv = Buffer.from(String(envelope?.ivB64 || ''), 'base64')
  const combined = Buffer.from(String(envelope?.ciphertextB64 || ''), 'base64')
  if (salt.length < 8 || iv.length !== 12 || combined.length < 16) throw new Error('备份包密文格式无效')
  const enc = combined.subarray(0, combined.length - 16)
  const tag = combined.subarray(combined.length - 16)
  const key = deriveKey(passphrase, salt, iterations)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  let plain
  try {
    plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('解密失败：口令错误或备份文件已损坏')
  }
  return JSON.parse(plain)
}

export function exportBundle(store, { passphrase = '', includeSecrets = false } = {}) {
  const keepSecrets = Boolean(passphrase) || Boolean(includeSecrets)
  const providers = store.listProvidersPrivate().map(p => (
    keepSecrets
      ? p
      : { ...p, apiKey: '', providerConfig: redactProviderConfigSecrets(p.providerConfig) }
  ))
  const routerSettings = store.getRouterSettings()
  const officialAccounts = store.listOfficialAccounts().map(acc => (
    keepSecrets ? acc : { ...acc, snapshotJson: {} }
  ))
  const mcpServers = store.listMcpServers().map(m => (
    keepSecrets ? m : { ...m, env: {}, headers: {} }
  ))
  const rawProxy = store.getMetaJson('outbound_proxy') || {}
  const outboundProxy = keepSecrets
    ? rawProxy
    : { ...rawProxy, ...(rawProxy.url ? { url: stripUrlCredentials(rawProxy.url) } : {}) }
  const payload = {
    providers,
    appBindings: store.listAppBindings(),
    appPreferences: store.listAppPreferences(),
    mcpServers,
    promptPresets: store.listPromptPresets(),
    modelPricing: store.listModelPricing(),
    rectifier: store.getMetaJson('router_rectifier') || {},
    pricingPrefs: store.getMetaJson('pricing_prefs') || {},
    routerSettings: keepSecrets ? routerSettings : { ...routerSettings, token: '' },
    skillRegistry: store.listSkillRegistry(),
    skillRepos: store.getMetaJson('skill_repos') || [],
    officialAccounts,
    outboundProxy,
    commonConfigSnippets: store.getMetaJson('common_config_snippets') || {},
  }
  if (passphrase) return encryptJsonPayload(JSON.stringify(payload), passphrase)
  return {
    format: BUNDLE_FORMAT,
    encrypted: false,
    includeSecrets: Boolean(includeSecrets),
    exportedAt: new Date().toISOString(),
    data: payload,
  }
}

export function importBundle(store, { bundleText, passphrase = '' } = {}) {
  let envelope
  const cleanText = String(bundleText || '').replace(/^\uFEFF/, '').trim()
  try { envelope = JSON.parse(cleanText) } catch (err) {
    throw new Error(`备份包不是有效 JSON: ${err.message}`)
  }
  if (envelope?.format !== BUNDLE_FORMAT) throw new Error('不支持的备份包格式版本')

  // 导入前自动保留脱敏本地备份（0600 权限原子落盘），并自动裁剪保留最新 10 份
  try {
    const backupDir = path.join(store.dir, 'backups')
    fs.mkdirSync(backupDir, { recursive: true })
    const pre = exportBundle(store, { passphrase: '', includeSecrets: false })
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
    writeTextAtomic(path.join(backupDir, `pre-import-${ts}.json`), JSON.stringify(pre, null, 2), { sensitive: true })
    prunePreImportBackups(backupDir)
  } catch {}

  const data = envelope.encrypted ? decryptJsonPayload(envelope, passphrase) : envelope.data
  if (!data || typeof data !== 'object') throw new Error('备份包缺少 data 字段')

  const imported = {
    providers: 0,
    bindings: 0,
    preferences: 0,
    mcpServers: 0,
    promptPresets: 0,
    modelPricing: 0,
    skillRegistry: 0,
    officialAccounts: 0,
    routerSettings: 0,
  }
  const warnings = []

  const runImportTx = typeof store.runInTransaction === 'function'
    ? fn => store.runInTransaction(fn)
    : fn => {
        store.db.exec('BEGIN IMMEDIATE')
        try {
          const out = fn()
          store.db.exec('COMMIT')
          return out
        } catch (err) {
          try { store.db.exec('ROLLBACK') } catch {}
          throw err
        }
      }

  runImportTx(() => {
    if (Array.isArray(data.providers)) {
      data.providers.forEach((item, idx) => {
        try {
          const existing = item?.id ? store.getProviderPrivate(item.id) : null
          const rec = normalizeProviderInput(item, existing, (idx + 1) * 10)
          store.upsertProvider(rec)
          imported.providers++
        } catch (err) {
          warnings.push(`跳过无效渠道 #${idx + 1}: ${err.message || String(err)}`)
        }
      })
    }
    if (Array.isArray(data.appBindings)) {
      data.appBindings.forEach((b, idx) => {
        if (b && typeof b === 'object' && String(b.appId || '').trim()) {
          store.upsertAppBinding(b)
          imported.bindings++
        } else {
          warnings.push(`跳过无效应用绑定 #${idx + 1}`)
        }
      })
    }
    if (Array.isArray(data.appPreferences)) {
      data.appPreferences.forEach((p, idx) => {
        if (p && typeof p === 'object' && String(p.appId || '').trim()) {
          store.upsertAppPreference(p)
          imported.preferences++
        } else {
          warnings.push(`跳过无效应用偏好 #${idx + 1}`)
        }
      })
    }
    if (Array.isArray(data.mcpServers)) {
      data.mcpServers.forEach((m, idx) => {
        if (m && typeof m === 'object' && String(m.id || '').trim()) {
          store.upsertMcpServer(m)
          imported.mcpServers++
        } else {
          warnings.push(`跳过无效 MCP 记录 #${idx + 1}`)
        }
      })
    }
    if (Array.isArray(data.promptPresets)) {
      data.promptPresets.forEach((p, idx) => {
        if (p && typeof p === 'object' && String(p.id || '').trim()) {
          store.upsertPromptPreset(p)
          imported.promptPresets++
        } else {
          warnings.push(`跳过无效 Prompt 预设 #${idx + 1}`)
        }
      })
    }
    if (Array.isArray(data.modelPricing)) {
      data.modelPricing.forEach((mp, idx) => {
        if (mp && typeof mp === 'object' && String(mp.modelPattern || '').trim()) {
          store.upsertModelPricing(mp)
          imported.modelPricing++
        } else {
          warnings.push(`跳过无效模型定价条目 #${idx + 1}`)
        }
      })
    }
    if (Array.isArray(data.skillRegistry)) {
      data.skillRegistry.forEach((sk, idx) => {
        if (sk && typeof sk === 'object' && String(sk.slug || '').trim() && String(sk.id || '').trim()) {
          store.upsertSkillRegistry(sk)
          imported.skillRegistry++
        } else {
          warnings.push(`跳过无效 Skill 记录 #${idx + 1}`)
        }
      })
    }
    if (Array.isArray(data.officialAccounts)) {
      // 同 service 多条 isActive: true 时仅收敛保留最后一条激活，避免双激活裂脑
      const lastActiveByService = new Map()
      for (const acc of data.officialAccounts) {
        const sid = String(acc?.id || '').trim()
        const svc = String(acc?.service || '').trim()
        if (acc && typeof acc === 'object' && sid && svc && acc.isActive) {
          lastActiveByService.set(svc, sid)
        }
      }
      data.officialAccounts.forEach((acc, idx) => {
        if (acc && typeof acc === 'object' && String(acc.id || '').trim() && String(acc.service || '').trim()) {
          const svc = String(acc.service).trim()
          const sid = String(acc.id).trim()
          let next = {
            ...acc,
            isActive: Boolean(acc.isActive) && lastActiveByService.get(svc) === sid,
          }
          const emptySnap = !next.snapshotJson || (typeof next.snapshotJson === 'object' && !Object.keys(next.snapshotJson).length)
          if (emptySnap) {
            const existing = store.getOfficialAccount(next.id)
            if (existing?.snapshotJson) next.snapshotJson = existing.snapshotJson
          }
          if (next.isActive) {
            store.db.prepare('UPDATE official_accounts SET is_active = 0 WHERE service = ? AND id != ?').run(svc, sid)
          }
          store.upsertOfficialAccount(next)
          imported.officialAccounts++
        } else {
          warnings.push(`跳过无效官方账号 #${idx + 1}`)
        }
      })
    }
    if (data.routerSettings && typeof data.routerSettings === 'object' && !Array.isArray(data.routerSettings)) {
      const cur = store.getRouterSettings()
      const port = Number(data.routerSettings.port)
      const thr = Number(data.routerSettings.failoverThreshold)
      const cd = Number(data.routerSettings.cooldownSecs)
      store.saveRouterSettings({
        port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : cur.port,
        token: String(data.routerSettings.token || '').trim() || cur.token,
        autoStart: typeof data.routerSettings.autoStart === 'boolean' ? data.routerSettings.autoStart : cur.autoStart,
        failoverThreshold: Number.isInteger(thr) && thr >= 1 && thr <= 20 ? thr : cur.failoverThreshold,
        cooldownSecs: Number.isInteger(cd) && cd >= 5 && cd <= 600 ? cd : cur.cooldownSecs,
      })
      imported.routerSettings = 1
    }
    if (Array.isArray(data.skillRepos) && data.skillRepos.length) {
      store.setMetaJson('skill_repos', data.skillRepos)
    }
    if (data.outboundProxy && typeof data.outboundProxy === 'object' && Object.keys(data.outboundProxy).length) {
      store.setMetaJson('outbound_proxy', data.outboundProxy)
    }
    if (data.commonConfigSnippets && typeof data.commonConfigSnippets === 'object' && Object.keys(data.commonConfigSnippets).length) {
      store.setMetaJson('common_config_snippets', data.commonConfigSnippets)
    }
    if (data.rectifier && typeof data.rectifier === 'object' && Object.keys(data.rectifier).length) {
      store.setMetaJson('router_rectifier', data.rectifier)
    }
    if (data.pricingPrefs && typeof data.pricingPrefs === 'object' && Object.keys(data.pricingPrefs).length) {
      store.setMetaJson('pricing_prefs', data.pricingPrefs)
    }
  })
  return { ok: true, imported, warnings }
}

export function getWebdavConfigPublic(store) {
  const raw = store.getMetaJson(WEBDAV_META_KEY) || {}
  return {
    url: raw.url || '',
    username: raw.username || '',
    passwordSaved: Boolean(raw.password),
    passwordMask: apiKeyMask(raw.password || ''),
    remotePath: raw.remotePath || 'clawpanel-switch-bundle.json',
    encryptPassphraseSaved: Boolean(raw.encryptPassphrase),
    lastSyncAt: raw.lastSyncAt || '',
  }
}

export function saveWebdavConfig(store, input = {}) {
  const prev = store.getMetaJson(WEBDAV_META_KEY) || {}
  const url = input?.url !== undefined
    ? String(input.url || '').trim().replace(/\/+$/, '')
    : String(prev.url || '').trim().replace(/\/+$/, '')
  if (url) validateOutboundUrl(url)
  const username = input?.username !== undefined
    ? String(input.username || '').trim()
    : String(prev.username || '').trim()
  const password = input?.clearPassword
    ? ''
    : (isKeepSentinel(input?.password) ? (prev.password || '') : String(input.password))
  const encryptPassphrase = input?.clearEncryptPassphrase
    ? ''
    : (isKeepSentinel(input?.encryptPassphrase) ? (prev.encryptPassphrase || '') : String(input.encryptPassphrase))
  const remotePath = input?.remotePath !== undefined
    ? validateWebdavRemotePath(input.remotePath)
    : validateWebdavRemotePath(prev.remotePath || 'clawpanel-switch-bundle.json')
  store.setMetaJson(WEBDAV_META_KEY, {
    url,
    username,
    password,
    remotePath,
    encryptPassphrase,
    lastSyncAt: prev.lastSyncAt || '',
  })
  return getWebdavConfigPublic(store)
}

function webdavAuthHeaders(cfg) {
  const headers = {}
  if (cfg.username || cfg.password) {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.username || ''}:${cfg.password || ''}`).toString('base64')}`
  }
  return headers
}

async function ensureWebdavParentDirs(store, baseUrl, remotePath, cfg) {
  const cleanRemote = validateWebdavRemotePath(remotePath)
  const segments = cleanRemote.split('/').filter(Boolean)
  if (segments.length <= 1) return
  let acc = baseUrl.replace(/\/+$/, '')
  for (const seg of segments.slice(0, -1)) {
    acc += `/${encodeURIComponent(seg)}`
    validateOutboundUrl(acc)
    const resp = await proxyAwareRequest(store, acc, {
      method: 'MKCOL',
      headers: webdavAuthHeaders(cfg),
      timeoutMs: 15000,
    })
    if (!(resp.ok || resp.status === 301 || resp.status === 405)) {
      throw new Error(`WebDAV 创建目录 ${acc} 失败 (HTTP ${resp.status})`)
    }
  }
}

export async function testWebdavConnection(store, configOverride = null) {
  const saved = store.getMetaJson(WEBDAV_META_KEY) || {}
  const cfg = configOverride && typeof configOverride === 'object'
    ? {
        url: String(configOverride.url || '').trim() || saved.url || '',
        username: configOverride.username !== undefined ? String(configOverride.username || '').trim() : (saved.username || ''),
        password: configOverride.clearPassword
          ? ''
          : (isKeepSentinel(configOverride.password) ? (saved.password || '') : String(configOverride.password)),
      }
    : saved
  const baseUrl = String(cfg.url || '').trim().replace(/\/+$/, '')
  if (!baseUrl) throw new Error('请先配置 WebDAV 服务器地址')
  validateOutboundUrl(baseUrl)
  let resp = await proxyAwareRequest(store, baseUrl, {
    method: 'PROPFIND',
    headers: { Depth: '0', ...webdavAuthHeaders(cfg) },
    timeoutMs: 15000,
  })
  if (resp.status === 405 || resp.status === 501) {
    resp = await proxyAwareRequest(store, baseUrl, {
      method: 'OPTIONS',
      headers: webdavAuthHeaders(cfg),
      timeoutMs: 15000,
    })
  }
  if (!resp.ok) throw new Error(`WebDAV 连通性校验失败 (HTTP ${resp.status})`)
  return { ok: true, status: resp.status, url: baseUrl, message: 'WebDAV 连接成功' }
}

export async function webdavPush(store) {
  const cfg = store.getMetaJson(WEBDAV_META_KEY) || {}
  if (!cfg.url) throw new Error('请先配置 WebDAV 服务器地址')
  const { baseUrl, remotePath, fullUrl } = buildWebdavTargetUrl(cfg.url, cfg.remotePath)
  await ensureWebdavParentDirs(store, baseUrl, remotePath, cfg)
  const bundle = exportBundle(store, { passphrase: cfg.encryptPassphrase || '', includeSecrets: false })
  const resp = await proxyAwareRequest(store, fullUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...webdavAuthHeaders(cfg) },
    body: JSON.stringify(bundle, null, 2),
    timeoutMs: 20000,
  })
  if (!resp.ok) throw new Error(`WebDAV 推送失败 (HTTP ${resp.status})`)
  const syncedAt = new Date().toISOString()
  store.setMetaJson(WEBDAV_META_KEY, { ...cfg, lastSyncAt: syncedAt })
  return { ok: true, url: fullUrl, syncedAt }
}

export async function webdavPull(store) {
  const cfg = store.getMetaJson(WEBDAV_META_KEY) || {}
  if (!cfg.url) throw new Error('请先配置 WebDAV 服务器地址')
  const { fullUrl } = buildWebdavTargetUrl(cfg.url, cfg.remotePath)
  const resp = await proxyAwareRequest(store, fullUrl, {
    method: 'GET',
    headers: webdavAuthHeaders(cfg),
    timeoutMs: 20000,
    maxBytes: WEBDAV_MAX_RESPONSE_BYTES,
  })
  if (!resp.ok) throw new Error(`WebDAV 拉取失败 (HTTP ${resp.status})`)
  const text = resp.text
  const res = importBundle(store, { bundleText: text, passphrase: cfg.encryptPassphrase || '' })
  const syncedAt = new Date().toISOString()
  store.setMetaJson(WEBDAV_META_KEY, { ...cfg, lastSyncAt: syncedAt })
  return { ok: true, syncedAt, imported: res.imported }
}
