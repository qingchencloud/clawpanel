/**
 * Milestone 5：官方多账号中心（Node Web 端）
 *
 * 与 Rust 端 `accounts.rs` 共享 SQLite 表 `official_accounts`：
 * 捕获本机登录凭据为命名槽位 -> 一键切换生效前强制 SHA-256 快照 -> 列表永不回传明文 Token。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apiKeyMask } from './db.js'
import { captureSnapshot, writeTextAtomic } from './snapshot.js'

export const SUPPORTED_ACCOUNT_SERVICES = [
  { id: 'claude', name: 'Claude Code 官方账号', hint: '~/.claude/.credentials.json' },
  { id: 'codex', name: 'ChatGPT / Codex 官方账号', hint: '~/.codex/auth.json' },
  { id: 'gemini', name: 'Google Gemini CLI 账号', hint: '~/.gemini/oauth_creds.json' },
  { id: 'copilot', name: 'GitHub Copilot CLI 账号', hint: '~/.copilot/config.json' },
  { id: 'xai', name: 'xAI Grok 官方账号', hint: '~/.grok/auth.json' },
]

export function serviceCredentialPath(service, homeDir = os.homedir()) {
  switch (service) {
    case 'claude':
      return path.join(homeDir, '.claude', '.credentials.json')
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
    default:
      throw new Error(`不支持的官方账号服务类型: ${service}`)
  }
}

function summarizeCredentialDoc(doc) {
  const obj = doc && typeof doc === 'object' ? doc : {}
  const handle = String(
    obj.email
    || obj?.tokens?.account_id
    || obj?.account?.email
    || obj.user
    || ''
  ).trim()
  const rawToken = String(
    obj.OPENAI_API_KEY
    || obj?.tokens?.access_token
    || obj?.claudeAiOauth?.accessToken
    || obj.access_token
    || obj.token
    || obj.apiKey
    || ''
  )
  const mask = rawToken
    ? apiKeyMask(rawToken)
    : (Object.keys(obj).length ? '已捕获凭证文件' : '未配置凭证')
  return { handle, mask }
}

function sanitizeAccount(rec) {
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
    updatedAt: rec.updatedAt || '',
  }
}

export function listAccounts(store, { service = '', homeDir = os.homedir() } = {}) {
  const rows = store.listOfficialAccounts(service)
  const live = {}
  for (const svc of SUPPORTED_ACCOUNT_SERVICES) {
    const p = serviceCredentialPath(svc.id, homeDir)
    const exists = fs.existsSync(p)
    let handle = ''
    let mask = ''
    if (exists) {
      try {
        const doc = JSON.parse(fs.readFileSync(p, 'utf8'))
        const s = summarizeCredentialDoc(doc)
        handle = s.handle
        mask = s.mask
      } catch {
        mask = '已存在（非 JSON）'
      }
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
  if (!fs.existsSync(credPath)) {
    throw new Error(`未检测到 ${service} 当前登录凭证文件：${credPath}`)
  }
  let doc
  try {
    doc = JSON.parse(fs.readFileSync(credPath, 'utf8'))
  } catch (err) {
    throw new Error(`凭证文件不是合法 JSON: ${err.message}`)
  }
  const { handle } = summarizeCredentialDoc(doc)
  const cleanLabel = String(label || '').trim() || handle || `${service}-${new Date().toISOString().slice(5, 16)}`
  const id = `acc-${service}-${Date.now()}`
  const rec = {
    id,
    service,
    label: cleanLabel,
    handle,
    credentialPath: credPath,
    snapshotJson: doc,
    isActive: true,
    notes: String(notes || '').trim(),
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
  } else if (token) {
    if (service === 'codex') snapshotJson = { OPENAI_API_KEY: token }
    else if (service === 'xai') snapshotJson = { apiKey: token }
    else snapshotJson = { token }
  } else if (existing) {
    snapshotJson = existing.snapshotJson
  } else {
    throw new Error('请先捕获当前登录，或填写 Token / 凭证 JSON')
  }

  const { handle: detectedHandle } = summarizeCredentialDoc(snapshotJson)
  const rec = {
    id: existing?.id || `acc-${service}-${Date.now()}`,
    service,
    label,
    handle: String(payload?.handle || '').trim() || detectedHandle,
    credentialPath: credPath,
    snapshotJson,
    isActive: Boolean(existing?.isActive),
    notes: String(payload?.notes || '').trim(),
    updatedAt: new Date().toISOString(),
  }
  store.upsertOfficialAccount(rec)
  return { ok: true, account: sanitizeAccount(rec) }
}

export function activateAccount(store, { id, homeDir = os.homedir() } = {}) {
  const rec = store.getOfficialAccount(id)
  if (!rec) throw new Error(`未找到官方账号槽位: ${id}`)
  const target = rec.credentialPath || serviceCredentialPath(rec.service, homeDir)
  const snap = captureSnapshot(store, `account-${rec.service}`, target, `切换官方账号至「${rec.label}」前自动快照`)
  writeTextAtomic(target, JSON.stringify(rec.snapshotJson, null, 2) + '\n', { sensitive: true })
  store.setActiveOfficialAccount(rec.service, rec.id)
  return {
    ok: true,
    snapshotId: snap.id,
    targetPath: target,
    account: sanitizeAccount({ ...rec, isActive: true }),
  }
}

export function deleteAccount(store, { id } = {}) {
  return { deleted: store.deleteOfficialAccount(id) }
}
