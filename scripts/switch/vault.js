/**
 * 跨运行时字节等价的 `AES-256-GCM` 本地凭据保险库（Node Web 端）
 *
 * 线格式：`enc:v1:<standard_base64(nonce12 || ciphertext || tag16)>`
 * AAD：`Buffer.from('clawpanel-vault-v1', 'utf8')`
 * 与 Rust 端 `src-tauri/src/commands/switch/vault.rs` 完全字节互通。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const VAULT_PREFIX = 'enc:v1:'
export const VAULT_AAD = Buffer.from('clawpanel-vault-v1', 'utf8')
export const VAULT_KEY_FILENAME = '.vault.key'

function decodeHexKey(raw) {
  const s = String(raw || '').trim()
  if (!/^[0-9a-fA-F]{64}$/.test(s)) return null
  return Buffer.from(s, 'hex')
}

function writeVaultKeyAtomic(keyPath, hexKey) {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true })
  const tmp = `${keyPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, hexKey, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, keyPath)
  if (process.platform !== 'win32') {
    try { fs.chmodSync(keyPath, 0o600) } catch {}
  }
}

export function loadOrCreateVaultKey(switchDir) {
  const keyPath = path.join(switchDir, VAULT_KEY_FILENAME)
  if (fs.existsSync(keyPath)) {
    try {
      const k = decodeHexKey(fs.readFileSync(keyPath, 'utf8'))
      if (k) return k
    } catch {}
  }
  const newKey = crypto.randomBytes(32)
  writeVaultKeyAtomic(keyPath, newKey.toString('hex'))
  return newKey
}

export function encryptWithKey(keyBuf, nonceBuf, plaintext) {
  const key = Buffer.isBuffer(keyBuf) ? keyBuf : Buffer.from(keyBuf)
  const nonce = Buffer.isBuffer(nonceBuf) ? nonceBuf : Buffer.from(nonceBuf)
  if (key.length !== 32 || nonce.length !== 12) {
    throw new Error('AES-256-GCM 需要 32 字节密钥与 12 字节 Nonce')
  }
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(VAULT_AAD)
  const ct = Buffer.concat([cipher.update(String(plaintext || ''), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${VAULT_PREFIX}${Buffer.concat([nonce, ct, tag]).toString('base64')}`
}

export function decryptWithKey(keyBuf, encoded) {
  const str = String(encoded ?? '')
  if (!str.startsWith(VAULT_PREFIX)) return str
  const key = Buffer.isBuffer(keyBuf) ? keyBuf : Buffer.from(keyBuf)
  if (key.length !== 32) {
    throw new Error('AES-256-GCM 需要 32 字节密钥')
  }
  const raw = Buffer.from(str.slice(VAULT_PREFIX.length).trim(), 'base64')
  if (raw.length < 12 + 16) {
    throw new Error('保险库密文长度非法')
  }
  const nonce = raw.subarray(0, 12)
  const tag = raw.subarray(raw.length - 16)
  const ct = raw.subarray(12, raw.length - 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(VAULT_AAD)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

export function sealSecretIn(switchDir, plaintext) {
  const str = String(plaintext ?? '')
  if (!str) return ''
  try {
    const key = loadOrCreateVaultKey(switchDir)
    if (str.startsWith(VAULT_PREFIX)) {
      try {
        decryptWithKey(key, str)
        return str
      } catch {}
    }
    const nonce = crypto.randomBytes(12)
    return encryptWithKey(key, nonce, str)
  } catch {
    return str
  }
}

export function unsealSecretIn(switchDir, stored) {
  const str = String(stored ?? '')
  if (!str.startsWith(VAULT_PREFIX)) return str
  try {
    const key = loadOrCreateVaultKey(switchDir)
    return decryptWithKey(key, str)
  } catch {
    return ''
  }
}

export function sealJsonIn(switchDir, obj) {
  const raw = JSON.stringify(obj && typeof obj === 'object' ? obj : {})
  return sealSecretIn(switchDir, raw)
}

export function unsealJsonIn(switchDir, stored) {
  const trimmed = String(stored ?? '').trim()
  if (!trimmed) return {}
  const plain = trimmed.startsWith(VAULT_PREFIX) ? unsealSecretIn(switchDir, trimmed) : trimmed
  if (!plain) return {}
  try {
    const parsed = JSON.parse(plain)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
