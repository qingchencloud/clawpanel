/**
 * 官方账号手动只读额度与 JWT 订阅信息检测引擎（Node Web 端）
 *
 * 合规边界：
 * - 严格仅由用户手动点击「刷新额度」触发，绝无后台定时器或自动轮询；
 * - 单账号 60 秒冷却节流；
 * - 优先离线解析本地快照 JWT Claims，仅当快照显式配置 `balanceUrl` 时经 SSRF 守卫发起只读 GET。
 */

import { sanitizeAccount } from './accounts.js'
import { proxyAwareFetch, validateOutboundUrl } from './presets-net.js'

const COOLDOWN_SECS = 60

function decodeJwtPayload(token) {
  const parts = String(token || '').trim().split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const raw = Buffer.from(parts[1], 'base64url').toString('utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function inspectSnapshotJwt(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {}
  const candidates = [
    s?.tokens?.id_token,
    s?.id_token,
    s?.tokens?.access_token,
    s?.claudeAiOauth?.accessToken,
    s?.access_token,
    s?.oauth_token,
    s?.token,
    s?.OPENAI_API_KEY,
  ]
  const nowSec = Math.floor(Date.now() / 1000)
  let best = null

  for (const cand of candidates) {
    const tok = String(cand || '').trim()
    if (!tok) continue
    const claims = decodeJwtPayload(tok)
    if (!claims) continue
    const planTier = [
      claims['https://api.openai.com/auth']?.chatgpt_plan_type,
      claims.plan_tier,
      claims.subscription_tier,
      claims.plan,
      claims.tier,
    ]
      .map(v => String(v || '').trim())
      .find(Boolean) || ''

    const expNum = Number(claims.exp)
    const hasExp = Number.isFinite(expNum) && expNum > 0
    const expiresAt = hasExp ? new Date(expNum * 1000).toISOString().replace('.000Z', 'Z') : ''
    const expiresInHours = hasExp ? Math.round(((expNum - nowSec) / 3600) * 10) / 10 : null
    const expired = hasExp ? expNum <= nowSec : false

    if (planTier || hasExp) {
      const info = { planTier, expiresAt, expiresInHours, expired }
      if (!best || info.planTier.length > best.planTier.length || (!best.expiresAt && info.expiresAt)) {
        best = info
      }
    }
  }
  return best
}

function firstBearerToken(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {}
  for (const c of [
    s?.tokens?.access_token,
    s?.claudeAiOauth?.accessToken,
    s?.access_token,
    s?.oauth_token,
    s?.token,
    s?.OPENAI_API_KEY,
  ]) {
    const v = String(c || '').trim()
    if (v) return v
  }
  return ''
}

function formatQuotaSummary(plan, expiresInHours, expired, balance, currency) {
  const parts = []
  if (plan) parts.push(plan)
  if (Number.isFinite(balance)) {
    parts.push(`余额 ${Number(balance).toFixed(2)} ${currency || 'USD'}`)
  }
  if (expired) {
    parts.push('凭证已过期')
  } else if (Number.isFinite(expiresInHours)) {
    parts.push(expiresInHours >= 24
      ? `有效期 ${(expiresInHours / 24).toFixed(1)} 天`
      : `剩余 ${expiresInHours.toFixed(1)} 小时`)
  }
  return parts.length ? parts.join(' · ') : '本地凭证已就绪'
}

export function checkQuotaCooldownRemaining(quotaUpdatedAt) {
  const raw = String(quotaUpdatedAt || '').trim()
  if (!raw) return 0
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return 0
  const elapsedSec = Math.floor((Date.now() - ms) / 1000)
  return (elapsedSec >= 0 && elapsedSec < COOLDOWN_SECS) ? (COOLDOWN_SECS - elapsedSec) : 0
}

export async function refreshAccountQuota(store, { id = '' } = {}) {
  const key = String(id || '').trim()
  if (!key) throw new Error('账号槽位 ID 不能为空')
  const rec = store.getOfficialAccount(key)
  if (!rec) throw new Error(`未找到官方账号槽位: ${key}`)

  const cooldownRemainingSec = checkQuotaCooldownRemaining(rec.quotaUpdatedAt)
  if (cooldownRemainingSec > 0) {
    return {
      ok: true,
      cached: true,
      cooldownRemainingSec,
      quota: rec.quota || {},
      quotaUpdatedAt: rec.quotaUpdatedAt,
      account: sanitizeAccount(rec),
    }
  }

  const jwt = inspectSnapshotJwt(rec.snapshotJson)
  let remoteBalance = null
  let remoteCurrency = ''
  let remoteError = ''

  const balanceUrl = String(rec.snapshotJson?.balanceUrl || '').trim()
  if (balanceUrl) {
    try {
      validateOutboundUrl(balanceUrl)
      const tok = firstBearerToken(rec.snapshotJson)
      const headers = { accept: 'application/json' }
      if (tok) headers.authorization = `Bearer ${tok}`
      const resp = await proxyAwareFetch(store, balanceUrl, { method: 'GET', headers, timeoutMs: 10000 })
      if (!resp.ok) {
        remoteError = `余额接口返回 HTTP ${resp.status}`
      } else {
        const doc = await resp.json().catch(() => null)
        if (doc && typeof doc === 'object') {
          const rawBal = doc?.data?.balance ?? doc?.balance ?? doc?.remaining
          if (rawBal !== undefined && rawBal !== null && Number.isFinite(Number(rawBal))) {
            remoteBalance = Number(rawBal)
          }
          remoteCurrency = String(doc?.data?.currency ?? doc?.currency ?? 'USD')
        }
      }
    } catch (err) {
      remoteError = String(err?.message || err)
    }
  }

  const checkedAt = new Date().toISOString()
  const plan = (jwt?.planTier || rec.planTier || '').trim()
  const quotaVal = {
    source: remoteBalance !== null ? 'endpoint+jwt' : (jwt ? 'jwt-offline' : 'local-snapshot'),
    planTierDetected: plan,
    expiresAt: jwt?.expiresAt || '',
    expiresInHours: jwt?.expiresInHours ?? null,
    expired: Boolean(jwt?.expired),
    remainingBalance: remoteBalance,
    currency: remoteCurrency,
    summary: formatQuotaSummary(plan, jwt?.expiresInHours ?? null, Boolean(jwt?.expired), remoteBalance, remoteCurrency),
    note: remoteError,
    checkedAt,
  }

  store.updateOfficialAccountQuota(rec.id, quotaVal, checkedAt)
  if (!rec.planTier && jwt?.planTier) {
    store.updateOfficialAccountMeta(rec.id, { planTier: jwt.planTier })
  }
  const updated = store.getOfficialAccount(rec.id) || rec
  return {
    ok: true,
    cached: false,
    cooldownRemainingSec: COOLDOWN_SECS,
    quota: quotaVal,
    quotaUpdatedAt: checkedAt,
    account: sanitizeAccount(updated),
  }
}
