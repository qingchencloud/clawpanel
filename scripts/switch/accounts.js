/**
 * Milestone 5：官方多账号中心（Node Web 端）
 *
 * 与 Rust 端 `accounts.rs` 共享 SQLite 表 `official_accounts`：
 * 捕获本机登录凭据为命名槽位 -> 一键切换生效前强制 SHA-256 快照 -> 列表永不回传明文 Token。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apiKeyMask } from './db.js'
import { captureSnapshot, writeTextAtomic } from './snapshot.js'

export const SUPPORTED_ACCOUNT_SERVICES = [
  { id: 'claude', name: 'Claude Code 官方账号', hint: '~/.claude/.credentials.json' },
  { id: 'codex', name: 'ChatGPT / Codex 官方账号', hint: '~/.codex/auth.json' },
  { id: 'gemini', name: 'Google Gemini CLI 账号', hint: '~/.gemini/oauth_creds.json' },
  { id: 'copilot', name: 'GitHub Copilot CLI 账号', hint: '~/.copilot/config.json' },
  { id: 'xai', name: 'xAI Grok 官方账号', hint: '~/.grok/auth.json' },
  { id: 'qoder', name: '阿里 Qoder CLI 账号', hint: '~/.qoder/auth.json' },
  { id: 'zcode', name: 'ZCode CLI 官方账号', hint: '~/.zcode/auth.json' },
]

export function serviceCredentialPath(service, homeDir = os.homedir()) {
  switch (service) {
    case 'claude': {
      const customClaude = (process.env.CLAUDE_CONFIG_DIR || '').trim()
      let dir = path.join(homeDir, '.claude')
      if (customClaude) {
        dir = customClaude === '~'
          ? homeDir
          : ((customClaude.startsWith('~/') || customClaude.startsWith('~\\'))
            ? path.join(homeDir, customClaude.slice(2))
            : customClaude)
      }
      return path.join(dir, '.credentials.json')
    }
    case 'codex':
      return path.join((process.env.CODEX_HOME || '').trim() || path.join(homeDir, '.codex'), 'auth.json')
    case 'gemini':
      return path.join(homeDir, '.gemini', 'oauth_creds.json')
    case 'copilot': {
      const primary = path.join(homeDir, '.copilot', 'config.json')
      const alt = path.join(homeDir, '.config', 'github-copilot', 'hosts.json')
      return (fs.existsSync(primary) || !fs.existsSync(alt)) ? primary : alt
    }
    case 'xai':
      return path.join(homeDir, '.grok', 'auth.json')
    case 'qoder': {
      const intl = path.join(homeDir, '.qoder', 'auth.json')
      const cn = path.join(homeDir, '.qoder-cn', 'auth.json')
      return (fs.existsSync(intl) || !fs.existsSync(cn)) ? intl : cn
    }
    case 'zcode':
      return path.join(homeDir, '.zcode', 'auth.json')
    default:
      throw new Error(`不支持的官方账号服务类型: ${service}`)
  }
}

function readClaudeKeychainMacos() {
  if (process.platform !== 'darwin') return null
  for (const serviceName of ['Claude Code-credentials', 'Claude Code']) {
    try {
      const raw = execFileSync('security', ['find-generic-password', '-s', serviceName, '-w'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const parsed = JSON.parse(String(raw || '').trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

function writeClaudeKeychainMacos(doc) {
  if (process.platform !== 'darwin') return { synced: false, warning: '' }
  const payload = JSON.stringify(doc)
  const accountName = String(process.env.USER || os.userInfo()?.username || 'claude').trim() || 'claude'
  for (const serviceName of ['Claude Code-credentials', 'Claude Code']) {
    try {
      execFileSync('security', ['find-generic-password', '-s', serviceName], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      continue
    }
    try {
      execFileSync('security', ['add-generic-password', '-U', '-s', serviceName, '-a', accountName, '-w', payload], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return { synced: true, warning: '' }
    } catch (err) {
      return {
        synced: false,
        warning: `已写入磁盘凭证文件，但同步更新 macOS Keychain (${serviceName}) 失败，请检查钥匙串写入权限或只读限制: ${err?.message || err}`,
      }
    }
  }
  return { synced: false, warning: '' }
}

function readLiveCredentialDoc(service, credPath) {
  if (credPath && fs.existsSync(credPath)) {
    try {
      const raw = fs.readFileSync(credPath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      return null
    }
  }
  if (service === 'claude') return readClaudeKeychainMacos()
  return null
}

function stableJsonString(val) {
  if (Array.isArray(val)) return `[${val.map(stableJsonString).join(',')}]`
  if (val && typeof val === 'object') {
    return `{${Object.keys(val).sort().map(k => `${JSON.stringify(k)}:${stableJsonString(val[k])}`).join(',')}}`
  }
  return JSON.stringify(val)
}

function summarizeCredentialDoc(doc) {
  const obj = doc && typeof doc === 'object' ? doc : {}
  const handle = String(
    obj.email
    || obj?.tokens?.account_id
    || obj?.account?.email
    || obj?.claudeAiOauth?.email
    || obj.user
    || ''
  ).trim()
  const rawToken = String(
    obj.OPENAI_API_KEY
    || obj?.tokens?.access_token
    || obj?.claudeAiOauth?.accessToken
    || obj.access_token
    || obj.oauth_token
    || obj.token
    || obj.apiKey
    || ''
  )
  const mask = rawToken
    ? apiKeyMask(rawToken)
    : (Object.keys(obj).length ? '已捕获凭证文件' : '未配置凭证')
  return { handle, mask }
}

export function sanitizeAccount(rec) {
  const { mask } = summarizeCredentialDoc(rec.snapshotJson)
  return {
    id: rec.id,
    service: rec.service,
    label: rec.label,
    handle: rec.handle,
    credentialPath: rec.credentialPath,
    credentialMask: mask,
    isActive: Boolean(rec.isActive),
    notes: rec.notes || '',
    planTier: String(rec.planTier || ''),
    tags: Array.isArray(rec.tags) ? rec.tags : [],
    quota: rec.quota && typeof rec.quota === 'object' ? rec.quota : {},
    quotaUpdatedAt: String(rec.quotaUpdatedAt || ''),
    pinned: Boolean(rec.pinned),
    updatedAt: rec.updatedAt || '',
  }
}

export function listAccounts(store, { service = '', homeDir = os.homedir() } = {}) {
  const rows = store.listOfficialAccounts(service)
  const live = {}
  for (const svc of SUPPORTED_ACCOUNT_SERVICES) {
    const p = serviceCredentialPath(svc.id, homeDir)
    const liveDoc = readLiveCredentialDoc(svc.id, p)
    const exists = fs.existsSync(p) || Boolean(liveDoc)
    let handle = ''
    let mask = ''
    if (liveDoc) {
      const s = summarizeCredentialDoc(liveDoc)
      handle = s.handle
      mask = s.mask
    } else if (exists) {
      mask = '已存在（非 JSON）'
    }
    live[svc.id] = { exists, path: p, handle, mask }
  }
  return {
    services: SUPPORTED_ACCOUNT_SERVICES,
    accounts: rows.map(sanitizeAccount),
    live,
  }
}

export function captureCurrentAccount(store, { service, label = '', notes = '', homeDir = os.homedir() } = {}) {
  const credPath = serviceCredentialPath(service, homeDir)
  let doc = null
  if (fs.existsSync(credPath)) {
    try {
      doc = JSON.parse(fs.readFileSync(credPath, 'utf8').replace(/^\uFEFF/, ''))
    } catch (err) {
      throw new Error(`凭证文件不是合法 JSON: ${err.message}`)
    }
  } else if (service === 'claude') {
    doc = readClaudeKeychainMacos()
    if (!doc) throw new Error(`未检测到 ${service} 当前登录凭证文件或 macOS Keychain 凭证：${credPath}`)
  } else {
    throw new Error(`未检测到 ${service} 当前登录凭证文件：${credPath}`)
  }
  const { handle } = summarizeCredentialDoc(doc)
  const docCanonical = stableJsonString(doc)
  const existingRows = store.listOfficialAccounts(service)
  const matched = existingRows.find(r => (handle && r.handle === handle) || stableJsonString(r.snapshotJson) === docCanonical)
  const cleanLabel = String(label || '').trim()
    || matched?.label?.trim()
    || handle
    || `${service}-${new Date().toISOString().slice(5, 16)}`
  const id = matched?.id || `acc-${service}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`
  const rec = {
    id,
    service,
    label: cleanLabel,
    handle,
    credentialPath: credPath,
    snapshotJson: doc,
    isActive: true,
    notes: String(notes || '').trim() || matched?.notes || '',
    updatedAt: new Date().toISOString(),
  }
  store.upsertOfficialAccount(rec)
  store.setActiveOfficialAccount(service, id)
  return { ok: true, account: sanitizeAccount(rec) }
}

export function saveAccount(store, payload = {}, { homeDir = os.homedir() } = {}) {
  const service = String(payload?.service || '').trim()
  const credPath = serviceCredentialPath(service, homeDir)
  const existing = payload?.id ? store.getOfficialAccount(payload.id) : null
  const label = String(payload?.label || '').trim()
  if (!label) throw new Error('账号名称不能为空')

  let snapshotJson = null
  const rawJson = String(payload?.credentialJson || '').trim()
  const token = String(payload?.token || '').trim()
  if (rawJson) {
    try {
      snapshotJson = JSON.parse(rawJson)
    } catch (err) {
      throw new Error(`粘贴的凭证 JSON 格式无效: ${err.message}`)
    }
    if (!snapshotJson || typeof snapshotJson !== 'object' || Array.isArray(snapshotJson)) {
      throw new Error('粘贴的凭证 JSON 必须是 JSON 对象')
    }
  } else if (token) {
    if (service === 'codex') snapshotJson = { OPENAI_API_KEY: token }
    else if (service === 'xai') snapshotJson = { apiKey: token }
    else if (service === 'claude') snapshotJson = { claudeAiOauth: { accessToken: token } }
    else if (service === 'gemini') snapshotJson = { access_token: token, token_type: 'Bearer' }
    else if (service === 'copilot') snapshotJson = { oauth_token: token }
    else snapshotJson = { token }
  } else if (existing) {
    snapshotJson = existing.snapshotJson
  } else {
    throw new Error('请先捕获当前登录，或填写 Token / 凭证 JSON')
  }

  const { handle: detectedHandle } = summarizeCredentialDoc(snapshotJson)
  const rec = {
    id: existing?.id || `acc-${service}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    service,
    label,
    handle: String(payload?.handle || '').trim() || detectedHandle,
    credentialPath: credPath,
    snapshotJson,
    isActive: Boolean(existing?.isActive),
    notes: String(payload?.notes || '').trim(),
    planTier: typeof payload?.planTier === 'string' ? payload.planTier.trim() : (existing?.planTier || ''),
    tags: Array.isArray(payload?.tags) ? payload.tags.map(v => String(v || '').trim()).filter(Boolean) : (existing?.tags || []),
    quota: existing?.quota || {},
    quotaUpdatedAt: existing?.quotaUpdatedAt || '',
    pinned: typeof payload?.pinned === 'boolean' ? payload.pinned : Boolean(existing?.pinned),
    updatedAt: new Date().toISOString(),
  }
  store.upsertOfficialAccount(rec)
  const saved = store.getOfficialAccount(rec.id) || rec
  return { ok: true, account: sanitizeAccount(saved) }
}

export function activateAccount(store, { id, homeDir = os.homedir() } = {}) {
  const rec = store.getOfficialAccount(id)
  if (!rec) throw new Error(`未找到官方账号槽位: ${id}`)
  const target = serviceCredentialPath(rec.service, homeDir)
  // 切换覆盖磁盘凭据前，将磁盘最新轮换的 OAuth refresh_token 等字段回写至当前激活槽位
  const activeSlot = store.listOfficialAccounts(rec.service).find(r => r.isActive && r.id !== rec.id)
  if (activeSlot) {
    const liveDoc = readLiveCredentialDoc(rec.service, target)
    if (liveDoc && Object.keys(liveDoc).length > 0 && stableJsonString(liveDoc) !== stableJsonString(activeSlot.snapshotJson)) {
      const { handle: newHandle } = summarizeCredentialDoc(liveDoc)
      store.upsertOfficialAccount({
        ...activeSlot,
        handle: newHandle || activeSlot.handle,
        credentialPath: target,
        snapshotJson: liveDoc,
      })
    }
  }
  const snap = captureSnapshot(store, `account-${rec.service}`, target, `切换官方账号至「${rec.label}」前自动快照`)
  writeTextAtomic(target, JSON.stringify(rec.snapshotJson, null, 2) + '\n', { sensitive: true })
  const kc = rec.service === 'claude' ? writeClaudeKeychainMacos(rec.snapshotJson) : { synced: false, warning: '' }
  store.setActiveOfficialAccount(rec.service, rec.id)
  const out = {
    ok: true,
    snapshotId: snap.id,
    targetPath: target,
    keychainSynced: kc.synced,
    account: sanitizeAccount({ ...rec, credentialPath: target, isActive: true }),
  }
  if (kc.warning) out.keychainWarning = kc.warning
  return out
}

export function updateAccountMeta(store, payload = {}) {
  const id = String(payload?.id || '').trim()
  if (!id) throw new Error('账号槽位 ID 不能为空')
  const updated = store.updateOfficialAccountMeta(id, {
    label: typeof payload?.label === 'string' ? payload.label : undefined,
    planTier: typeof payload?.planTier === 'string' ? payload.planTier : undefined,
    tags: Array.isArray(payload?.tags) ? payload.tags : undefined,
    pinned: typeof payload?.pinned === 'boolean' ? payload.pinned : undefined,
    notes: typeof payload?.notes === 'string' ? payload.notes : undefined,
  })
  if (!updated) throw new Error(`未找到官方账号槽位: ${id}`)
  return { ok: true, account: sanitizeAccount(updated) }
}

export function deleteAccount(store, { id } = {}) {
  return { deleted: store.deleteOfficialAccount(id) }
}
