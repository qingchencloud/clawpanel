/**
 * AES-256-GCM 加密备份包与 WebDAV 双向云同步（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/sync.rs` 保持 100% 字节级密文格式互通。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { apiKeyMask, isKeepSentinel, normalizeProviderInput } from './db.js'
import { proxyAwareRequest } from './presets-net.js'

const BUNDLE_FORMAT = 'clawpanel-switch-bundle-v1'
const PBKDF2_ITERS = 100_000
const WEBDAV_META_KEY = 'webdav_sync_config'

function deriveKey(passphrase, salt) {
  return crypto.pbkdf2Sync(String(passphrase), salt, PBKDF2_ITERS, 32, 'sha256')
}

export function encryptJsonPayload(plainJson, passphrase) {
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = deriveKey(passphrase, salt)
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
  const salt = Buffer.from(String(envelope?.saltB64 || ''), 'base64')
  const iv = Buffer.from(String(envelope?.ivB64 || ''), 'base64')
  const combined = Buffer.from(String(envelope?.ciphertextB64 || ''), 'base64')
  if (iv.length !== 12 || combined.length < 16) throw new Error('备份包密文格式无效')
  const enc = combined.subarray(0, combined.length - 16)
  const tag = combined.subarray(combined.length - 16)
  const key = deriveKey(passphrase, salt)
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
  const providers = store.listProvidersPrivate().map(p => (keepSecrets ? p : { ...p, apiKey: '' }))
  const payload = {
    providers,
    appBindings: store.listAppBindings(),
    appPreferences: store.listAppPreferences(),
    mcpServers: store.listMcpServers(),
    promptPresets: store.listPromptPresets(),
    modelPricing: store.listModelPricing(),
    rectifier: store.getMetaJson('router_rectifier') || {},
    pricingPrefs: store.getMetaJson('pricing_prefs') || {},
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
  try { envelope = JSON.parse(String(bundleText || '').trim()) } catch (err) {
    throw new Error(`备份包不是有效 JSON: ${err.message}`)
  }
  if (envelope?.format !== BUNDLE_FORMAT) throw new Error('不支持的备份包格式版本')

  // 导入前自动保留本地备份
  try {
    const backupDir = path.join(store.dir, 'backups')
    fs.mkdirSync(backupDir, { recursive: true })
    const pre = exportBundle(store, { passphrase: '', includeSecrets: false })
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    fs.writeFileSync(path.join(backupDir, `pre-import-${ts}.json`), JSON.stringify(pre, null, 2), 'utf8')
  } catch {}

  const data = envelope.encrypted ? decryptJsonPayload(envelope, passphrase) : envelope.data
  if (!data || typeof data !== 'object') throw new Error('备份包缺少 data 字段')

  const imported = { providers: 0, bindings: 0, preferences: 0, mcpServers: 0, promptPresets: 0, modelPricing: 0 }
  if (Array.isArray(data.providers)) {
    data.providers.forEach((item, idx) => {
      try {
        const existing = item?.id ? store.getProviderPrivate(item.id) : null
        const rec = normalizeProviderInput(item, existing, (idx + 1) * 10)
        store.upsertProvider(rec)
        imported.providers++
      } catch {}
    })
  }
  if (Array.isArray(data.appBindings)) {
    for (const b of data.appBindings) {
      if (b?.appId) { store.upsertAppBinding(b); imported.bindings++ }
    }
  }
  if (Array.isArray(data.appPreferences)) {
    for (const p of data.appPreferences) {
      if (p?.appId) { store.upsertAppPreference(p); imported.preferences++ }
    }
  }
  if (Array.isArray(data.mcpServers)) {
    for (const m of data.mcpServers) {
      if (m?.id) { store.upsertMcpServer(m); imported.mcpServers++ }
    }
  }
  if (Array.isArray(data.promptPresets)) {
    for (const p of data.promptPresets) {
      if (p?.id) { store.upsertPromptPreset(p); imported.promptPresets++ }
    }
  }
  if (Array.isArray(data.modelPricing)) {
    for (const mp of data.modelPricing) {
      if (mp?.modelPattern) { store.upsertModelPricing(mp); imported.modelPricing++ }
    }
  }
  if (data.rectifier && typeof data.rectifier === 'object' && Object.keys(data.rectifier).length) {
    store.setMetaJson('router_rectifier', data.rectifier)
  }
  if (data.pricingPrefs && typeof data.pricingPrefs === 'object' && Object.keys(data.pricingPrefs).length) {
    store.setMetaJson('pricing_prefs', data.pricingPrefs)
  }
  return { ok: true, imported }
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
  const url = String(input?.url || '').trim().replace(/\/+$/, '')
  if (url && !url.startsWith('http://') && !url.startsWith('https://')) {
    throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头')
  }
  const password = isKeepSentinel(input?.password) ? (prev.password || '') : String(input.password)
  const encryptPassphrase = isKeepSentinel(input?.encryptPassphrase)
    ? (prev.encryptPassphrase || '')
    : String(input.encryptPassphrase)
  const remotePath = String(input?.remotePath || 'clawpanel-switch-bundle.json').trim().replace(/^\/+/, '') || 'clawpanel-switch-bundle.json'
  store.setMetaJson(WEBDAV_META_KEY, {
    url,
    username: String(input?.username || '').trim(),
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

export async function webdavPush(store) {
  const cfg = store.getMetaJson(WEBDAV_META_KEY) || {}
  if (!cfg.url) throw new Error('请先配置 WebDAV 服务器地址')
  const fullUrl = `${cfg.url.replace(/\/+$/, '')}/${(cfg.remotePath || 'clawpanel-switch-bundle.json').replace(/^\/+/, '')}`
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
  const fullUrl = `${cfg.url.replace(/\/+$/, '')}/${(cfg.remotePath || 'clawpanel-switch-bundle.json').replace(/^\/+/, '')}`
  const resp = await proxyAwareRequest(store, fullUrl, {
    method: 'GET',
    headers: webdavAuthHeaders(cfg),
    timeoutMs: 20000,
  })
  if (!resp.ok) throw new Error(`WebDAV 拉取失败 (HTTP ${resp.status})`)
  const text = resp.text
  const res = importBundle(store, { bundleText: text, passphrase: cfg.encryptPassphrase || '' })
  const syncedAt = new Date().toISOString()
  store.setMetaJson(WEBDAV_META_KEY, { ...cfg, lastSyncAt: syncedAt })
  return { ok: true, syncedAt, imported: res.imported }
}
