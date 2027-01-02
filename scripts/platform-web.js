/**
 * ClawPanel 官网账户与官方模型通道（Node Web / Headless 端镜像）
 *
 * 与 Rust 桌面端 `src-tauri/src/commands/platform*.rs` 保持严格协议与安全边界对等：
 * - ES256 (P-256) 本机安装密钥 + RFC 7638 JWK Thumbprint + DPoP (`ath` / `DPoP-Nonce`) 双向绑定；
 * - AES-256-GCM 加密磁盘保险库（`<openclawDir>/clawpanel/platform-vault.enc.json`）；
 * - 系统/浏览器 PKCE + 严格回环 `/oauth/callback` 监听（OneConnect + Legacy 双链支持）；
 * - 严禁向前端快照、日志或工具配置导出 `private_key`、`access_token`、`refresh_token` 或模型令牌。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_PLATFORM_ORIGIN = 'https://claw.qt.cool'
export const PLATFORM_AUD = 'clawpanel-platform'
export const MODEL_AUD = 'clawpanel-model-gateway'

const INITIAL_SCOPES = 'profile:read devices:read devices:bind wallet:read referrals:read'
const BOUND_SCOPES = 'profile:read devices:read devices:bind devices:revoke wallet:read referrals:read model_sessions:create model_requests:read model_requests:cancel'
const CLOCK_SKEW_SECS = 5
const AUTH_TIMEOUT_MS = 300_000

const CALLBACK_CSS = `:root {
  color-scheme: dark;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  font-weight: 400;
  line-height: 1.5;
  color: #f6f6fb;
  background: #09090f;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
}
* { box-sizing: border-box; }
body {
  min-width: 280px;
  min-height: 100vh;
  min-height: 100svh;
  margin: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: 56px 1fr auto;
  background: radial-gradient(ellipse at 50% 45%, #11111b 0, #09090f 65%);
}
button { font: inherit; cursor: pointer; }
button:focus-visible { outline: 2px solid #c5c3ff; outline-offset: 4px; }
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 0 28px;
  border-bottom: 1px solid #2b2a3b;
}
.brand { display: flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 600; letter-spacing: -.35px; }
.brand-mark { width: 22px; height: 26px; fill: #a29bff; }
.language-switch { align-self: stretch; display: flex; align-items: center; gap: 16px; }
.language-switch button { position: relative; align-self: stretch; min-width: 30px; padding: 0 1px; border: 0; background: none; color: #a9a6bf; font-size: 12px; font-weight: 400; }
.language-switch button:hover { color: #d0cbff; }
.language-switch button[aria-pressed="true"] { color: #b6afff; font-weight: 500; }
.language-switch button[aria-pressed="true"]::after { position: absolute; right: 0; bottom: 9px; left: 0; height: 2px; background: #a29bff; content: ""; }
.language-divider { width: 1px; height: 14px; background: #494659; }
main { min-width: 0; display: flex; align-items: center; justify-content: center; padding: 32px 24px; }
.receipt {
  width: 440px;
  max-width: 100%;
  min-width: 0;
  padding: 28px;
  border: 1px solid #302e45;
  border-radius: 12px;
  background: #12121d;
  text-align: center;
  box-shadow: 0 4px 12px #00000014, 0 18px 48px -20px #00000066;
}
.status-mark { width: 40px; height: 40px; margin: 0 auto; display: grid; place-items: center; border-radius: 50%; background: #a39aff; color: #171322; }
.status-mark svg { width: 24px; height: 24px; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 3.5; }
.status-mark [data-status-icon] { display: none; }
[data-outcome="received"] [data-status-icon="received"],
[data-outcome="denied"] [data-status-icon="denied"],
[data-outcome="rejected"] [data-status-icon="rejected"] { display: block; }
[data-outcome="denied"] .status-mark { background: #d8bd89; color: #302514; }
[data-outcome="rejected"] .status-mark { background: #dda4b1; color: #381b24; }
h1 { margin: 16px 0 0; font-size: 22px; font-weight: 600; line-height: 1.3; letter-spacing: -.35px; overflow-wrap: break-word; }
.return-hint { margin: 8px 0 0; color: #c3bfd6; font-size: 14px; font-weight: 400; line-height: 1.5; }
.result-hint { margin: 6px 0 0; color: #aaa6bf; font-size: 13px; font-weight: 400; line-height: 1.6; }
.return-instruction { display: flex; align-items: flex-start; gap: 10px; margin-top: 20px; padding: 14px; border: 1px solid #302e44; border-radius: 8px; background: #1b1b29; color: #bbb7ce; text-align: left; }
.return-instruction svg { flex: 0 0 17px; width: 17px; height: 17px; margin-top: 2px; fill: none; stroke: #aaa3d0; stroke-width: 2; stroke-linecap: round; }
.return-instruction p { min-width: 0; margin: 0; font-size: 13px; font-weight: 400; line-height: 1.6; overflow-wrap: break-word; }
.close-button { display: block; width: 100%; min-height: 42px; margin-top: 20px; padding: 10px 16px; border: 1px solid #8a81ea; border-radius: 6px; background: #6f63df; color: #fff; font-size: 13px; font-weight: 500; line-height: 20px; transition: background-color .12s, border-color .12s; }
.close-button:hover { border-color: #968df2; background: #685bd5; }
.close-button:active { background: #5b4ec6; }
.close-feedback { min-height: 18px; margin-top: 10px; }
.close-feedback p { margin: 0; color: #a6a2be; font-size: 12px; font-weight: 400; line-height: 1.5; overflow-wrap: break-word; }
[hidden] { display: none !important; }
footer { display: flex; align-items: flex-start; justify-content: center; padding: 12px 24px 22px; color: #9691ad; text-align: center; font-size: 12px; font-weight: 400; line-height: 1.6; }
@media (max-width: 640px) {
  .page-header { gap: 12px; padding: 0 20px; }
  .brand { gap: 8px; }
  .language-switch { gap: 12px; }
  main { padding: 28px 16px; }
  .receipt { padding: 26px 24px; }
  .close-button { min-height: 44px; padding-top: 11px; padding-bottom: 11px; }
  footer { padding: 10px 20px 20px; }
}
@media (max-width: 360px) {
  .page-header { gap: 8px; padding: 0 16px; }
  .brand { gap: 7px; }
  .language-switch { gap: 9px; }
  .receipt { padding-right: 20px; padding-left: 20px; }
}`

const CALLBACK_JS = `(() => {
  try { history.replaceState(null, '', location.pathname); } catch {}
  const messages = {
    'zh-CN': {
      documentTitle: 'ClawPanel · 官网授权',
      received: { heading: '授权已接收', returnHint: '请返回 ClawPanel 继续', resultHint: '登录结果以客户端显示为准。', instruction: '切回 ClawPanel，查看登录状态。', instructionDetail: '你可以关闭此页面。' },
      denied: { heading: '已取消授权', returnHint: '请返回 ClawPanel', resultHint: '本次授权已取消，可在客户端重新登录。', instruction: '无需在此页面继续操作。', instructionDetail: '如需登录，请返回客户端重试。' },
      rejected: { heading: '授权未完成', returnHint: '请返回 ClawPanel 重试', resultHint: '此页面已失效或无法确认。', instruction: '返回客户端，重新发起官网登录。', instructionDetail: '请勿重复提交此页面。' },
      close: '关闭此页',
      closeFallback: '浏览器未关闭，请手动关闭此标签页。',
      footer: 'ClawPanel · 原有模型与会话保留'
    },
    en: {
      documentTitle: 'ClawPanel · Website authorization',
      received: { heading: 'Authorization received', returnHint: 'Return to ClawPanel to continue', resultHint: 'Check the app for your sign-in result.', instruction: 'Return to ClawPanel to check your sign-in status.', instructionDetail: 'You can close this page.' },
      denied: { heading: 'Authorization cancelled', returnHint: 'Return to ClawPanel', resultHint: 'Authorization was cancelled. Sign in again in the app.', instruction: 'No further action is needed on this page.', instructionDetail: 'Return to the app if you want to try again.' },
      rejected: { heading: 'Authorization incomplete', returnHint: 'Return to ClawPanel to try again', resultHint: 'This page has expired or could not be verified.', instruction: 'Start website sign-in again from the app.', instructionDetail: 'Do not submit this page again.' },
      close: 'Close this page',
      closeFallback: 'The browser did not close. Please close this tab manually.',
      footer: 'ClawPanel · Your existing models and conversations stay'
    }
  };
  const root = document.documentElement;
  const outcome = ['received', 'denied', 'rejected'].includes(root.dataset.outcome) ? root.dataset.outcome : 'rejected';
  const languageButtons = document.querySelectorAll('[data-language]');
  function language(value) {
    const lang = value === 'en' ? 'en' : 'zh-CN';
    const dictionary = messages[lang];
    const copy = { ...dictionary, ...dictionary[outcome] };
    root.lang = lang;
    document.title = dictionary.documentTitle;
    document.querySelectorAll('[data-copy]').forEach(element => {
      const text = copy[element.dataset.copy];
      if (typeof text === 'string') element.textContent = text;
    });
    languageButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.language === lang)));
  }
  languageButtons.forEach(button => button.addEventListener('click', () => language(button.dataset.language)));
  document.querySelector('[data-close]').addEventListener('click', () => {
    try { window.close(); } catch {}
    setTimeout(() => { document.querySelector('[data-close-fallback]').hidden = false; }, 150);
  });
  language(root.lang);
})();`

const CALLBACK_STYLE_SHA256 = crypto.createHash('sha256').update(CALLBACK_CSS, 'utf8').digest('base64')
const CALLBACK_SCRIPT_SHA256 = crypto.createHash('sha256').update(CALLBACK_JS, 'utf8').digest('base64')

const CALLBACK_HTML_TEMPLATE = `<!doctype html>
<html lang="{{LANG}}" data-outcome="{{OUTCOME}}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>{{DOCUMENT_TITLE}}</title>
  <style>{{STYLE}}</style>
</head>
<body>
  <header class="page-header">
    <div class="brand" aria-label="ClawPanel">
      <svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M29 3c-7-1-13 1-17 6l-5 1-4 7 7 1 4 4 1 7 7-4 1-5c5-4 7-10 6-17ZM21 8a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM7 22c-3 0-4 3-4 7 4 0 7-1 7-4l-3-3Z"/></svg>
      <span>ClawPanel</span>
    </div>
    <nav class="language-switch" aria-label="Language / 语言">
      <button type="button" lang="zh-CN" data-language="zh-CN" aria-pressed="{{ZH_PRESSED}}">中文</button>
      <span class="language-divider" aria-hidden="true"></span>
      <button type="button" lang="en" data-language="en" aria-pressed="{{EN_PRESSED}}">English</button>
    </nav>
  </header>
  <main>
    <section class="receipt" aria-labelledby="receipt-title">
      <div class="status-mark" aria-hidden="true">
        <svg data-status-icon="received" viewBox="0 0 48 48"><path d="m13 25 8 8 16-19"/></svg>
        <svg data-status-icon="denied" viewBox="0 0 48 48"><path d="M14 24h20"/></svg>
        <svg data-status-icon="rejected" viewBox="0 0 48 48"><path d="M24 12v15m0 8h.01"/></svg>
      </div>
      <h1 id="receipt-title" data-copy="heading">{{HEADING}}</h1>
      <p class="return-hint" data-copy="returnHint">{{RETURN_HINT}}</p>
      <p class="result-hint" data-copy="resultHint">{{RESULT_HINT}}</p>
      <div class="return-instruction">
        <svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="13"/><path d="M16 14v8m0-13h.01"/></svg>
        <p><span data-copy="instruction">{{INSTRUCTION}}</span><br><span data-copy="instructionDetail">{{INSTRUCTION_DETAIL}}</span></p>
      </div>
      <button class="close-button" type="button" data-close data-copy="close">{{CLOSE}}</button>
      <div class="close-feedback" aria-live="polite">
        <p data-close-fallback data-copy="closeFallback" hidden>{{CLOSE_FALLBACK}}</p>
      </div>
    </section>
  </main>
  <footer data-copy="footer">{{FOOTER}}</footer>
  <script>{{SCRIPT}}</script>
</body>
</html>`

export function buildCallbackPageResponse(outcome, english = false) {
  const copyMap = {
    received: english
      ? [200, 'received', 'Authorization received', 'Return to ClawPanel to continue', 'Check the app for your sign-in result.', 'Return to ClawPanel to check your sign-in status.', 'You can close this page.']
      : [200, 'received', '授权已接收', '请返回 ClawPanel 继续', '登录结果以客户端显示为准。', '切回 ClawPanel，查看登录状态。', '你可以关闭此页面。'],
    denied: english
      ? [400, 'denied', 'Authorization cancelled', 'Return to ClawPanel', 'Authorization was cancelled. Sign in again in the app.', 'No further action is needed on this page.', 'Return to the app if you want to try again.']
      : [400, 'denied', '已取消授权', '请返回 ClawPanel', '本次授权已取消，可在客户端重新登录。', '无需在此页面继续操作。', '如需登录，请返回客户端重试。'],
    rejected: english
      ? [400, 'rejected', 'Authorization incomplete', 'Return to ClawPanel to try again', 'This page has expired or could not be verified.', 'Start website sign-in again from the app.', 'Do not submit this page again.']
      : [400, 'rejected', '授权未完成', '请返回 ClawPanel 重试', '此页面已失效或无法确认。', '返回客户端，重新发起官网登录。', '请勿重复提交此页面。'],
  }
  const [statusCode, name, heading, returnHint, resultHint, instruction, instructionDetail] = copyMap[outcome] || copyMap.rejected
  const [lang, documentTitle, close, closeFallback, footer, zhPressed, enPressed] = english
    ? ['en', 'ClawPanel · Website authorization', 'Close this page', 'The browser did not close. Please close this tab manually.', 'ClawPanel · Your existing models and conversations stay', 'false', 'true']
    : ['zh-CN', 'ClawPanel · 官网授权', '关闭此页', '浏览器未关闭，请手动关闭此标签页。', 'ClawPanel · 原有模型与会话保留', 'true', 'false']

  let html = CALLBACK_HTML_TEMPLATE
  for (const [marker, val] of [
    ['{{LANG}}', lang],
    ['{{OUTCOME}}', name],
    ['{{DOCUMENT_TITLE}}', documentTitle],
    ['{{ZH_PRESSED}}', zhPressed],
    ['{{EN_PRESSED}}', enPressed],
    ['{{HEADING}}', heading],
    ['{{RETURN_HINT}}', returnHint],
    ['{{RESULT_HINT}}', resultHint],
    ['{{INSTRUCTION}}', instruction],
    ['{{INSTRUCTION_DETAIL}}', instructionDetail],
    ['{{CLOSE}}', close],
    ['{{CLOSE_FALLBACK}}', closeFallback],
    ['{{FOOTER}}', footer],
    ['{{STYLE}}', CALLBACK_CSS],
    ['{{SCRIPT}}', CALLBACK_JS],
  ]) {
    html = html.replace(marker, val)
  }
  return {
    statusCode,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${CALLBACK_STYLE_SHA256}'; script-src 'sha256-${CALLBACK_SCRIPT_SHA256}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
    body: html,
  }
}

export function randomId() {
  return crypto.randomBytes(32).toString('base64url')
}

export function sha256Base64Url(input) {
  return crypto.createHash('sha256').update(input).digest('base64url')
}

function safeId(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value)
}

function desktopPlatform() {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'macos'
  return 'linux'
}

function resolveOrigin(explicitOrigin) {
  if (explicitOrigin) return String(explicitOrigin).replace(/\/+$/, '')
  const envOrigin = String(process.env.CLAWPANEL_PLATFORM_ORIGIN || '').trim()
  if (envOrigin) {
    try {
      const parsed = new URL(envOrigin)
      const host = parsed.hostname.replace(/^\[|\]$/g, '')
      const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
      if (parsed.protocol === 'http:' && isLoopback && parsed.port) {
        return parsed.origin
      }
      if (parsed.protocol === 'https:' && parsed.origin === DEFAULT_PLATFORM_ORIGIN) {
        return parsed.origin
      }
    } catch {}
  }
  return DEFAULT_PLATFORM_ORIGIN
}

function project(value, fields) {
  if (!value || typeof value !== 'object') return null
  const out = {}
  for (const field of fields) {
    if (Object.hasOwn(value, field)) out[field] = value[field]
  }
  return out
}

// 每日签到仅投影这 16 个公开字段，会员身份、令牌或内部诊断字段不得进入 WebView 快照。
const DAILY_ALLOWANCE_FIELDS = [
  'enabled', 'status', 'claimable', 'claim_enabled', 'binding_required', 'reset_mode',
  'amount_micro_cny', 'interval_hours', 'valid_hours', 'simulated',
  'last_granted_at', 'next_eligible_at', 'expires_at', 'streak_days', 'total_claims', 'server_time',
]

function projectDailyAllowance(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return project(raw, DAILY_ALLOWANCE_FIELDS)
}

function publicFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out = {}
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) continue
    const v = value[field]
    if (
      v === null
      || typeof v === 'boolean'
      || (typeof v === 'number' && Number.isSafeInteger(v))
      || (typeof v === 'string' && v.length <= 512 && !/\p{Cc}/u.test(v))
    ) {
      out[field] = v
    }
  }
  return out
}

const RULE_FIELDS = [
  'campaign_id', 'rules_version', 'status', 'simulation', 'reward_delivery_enabled',
  'starts_at', 'ends_at', 'newcomer_credits', 'newcomer_valid_days',
  'inviter_credits', 'invitee_credits', 'referral_valid_days', 'reward_expiry_from_issuance',
  'per_member_daily_referral_limit', 'qualification_days', 'successful_requests_required',
  'distinct_utc_dates_required', 'observation_seconds',
]
const REQUIREMENT_FIELDS = [
  'qualification_days', 'successful_requests_required', 'distinct_utc_dates_required', 'observation_seconds',
]

function sanitizeInvitationLink(value, origin) {
  const code = value?.invite_code
  if (typeof code !== 'string' || code.length < 6 || code.length > 64 || !/^[A-Za-z0-9_-]+$/.test(code)) {
    return null
  }
  const raw = value?.invite_url
  if (typeof raw !== 'string' || raw.length > 2048 || /\p{Cc}/u.test(raw)) return null
  try {
    const url = new URL(raw)
    if (
      url.origin !== origin
      || url.username
      || url.password
      || url.hash
      || url.pathname !== '/member'
      || url.search !== `?invite=${code}`
    ) {
      return null
    }
    return { code, url: url.toString() }
  } catch {
    return null
  }
}

function sanitizeReferrals(value, origin) {
  const result = publicFields(value, [
    'simulation', 'reward_delivery_enabled', 'confirmed_count',
    'qualified_count', 'rewarded_count', 'rewarded_micro_cny',
  ])
  if (!result || !value?.participation || typeof value.participation !== 'object') return null
  const src = value.participation
  const participation = publicFields(src, [
    'campaign_id', 'rules_version', 'qualification_status',
    'registered_at', 'first_bound_at', 'qualification_deadline_at',
    'observation_ends_at', 'qualified_at', 'progress_updated_at',
    'successful_requests', 'distinct_utc_dates',
  ])
  participation.rules = publicFields(src.rules, RULE_FIELDS)
  participation.requirements = publicFields(src.requirements, REQUIREMENT_FIELDS)
  for (const field of ['newcomer_reward', 'invitee_reward']) {
    participation[field] = publicFields(src[field], ['status', 'amount_micro_cny', 'issued_at', 'expires_at'])
  }
  result.participation = participation
  const link = sanitizeInvitationLink(value, origin)
  result.invite_code = link ? link.code : null
  result.invite_url = link ? link.url : null
  return result
}

function sanitizeInvitationCopy(value) {
  if (!value || typeof value !== 'object') return null
  const out = {}
  for (const [field, limit] of [['title_zh', 80], ['subtitle_zh', 240], ['title_en', 80], ['subtitle_en', 240]]) {
    const text = value[field]
    if (typeof text !== 'string' || [...text].length > limit || /\p{Cc}/u.test(text)) return null
    out[field] = text
  }
  return out
}

function normalizeRegistrationOffer(value) {
  const unavailable = () => ({ status: 'unavailable', registration_rewards_enabled: false, simulation: false, offer: null, server_time: null })
  if (!value || typeof value !== 'object') return unavailable()
  const status = value.status
  if (!['offered', 'not_open', 'unavailable'].includes(status)) return unavailable()
  const enabled = value.registration_rewards_enabled
  const simulation = value.simulation
  const serverTime = value.server_time
  if (typeof enabled !== 'boolean' || typeof simulation !== 'boolean' || typeof serverTime !== 'string' || !Number.isFinite(Date.parse(serverTime))) {
    return unavailable()
  }
  const result = { status, registration_rewards_enabled: enabled, simulation, offer: null, server_time: serverTime }
  if (status !== 'offered') return value.offer === null ? result : unavailable()
  if (!simulation && !enabled) return unavailable()
  const offer = value.offer
  if (!offer || typeof offer !== 'object') return unavailable()
  const amount = offer.amount_micro_cny
  if (typeof amount !== 'string' || !/^\d{1,13}$/.test(amount) || BigInt(amount) < 1n || BigInt(amount) > 1000000000000n) {
    return unavailable()
  }
  let hours = null
  let days = null
  if (Object.hasOwn(offer, 'valid_hours')) {
    if (!Number.isSafeInteger(offer.valid_hours) || offer.valid_hours < 1 || offer.valid_hours > 720) return unavailable()
    hours = offer.valid_hours
    days = Math.ceil(hours / 24)
  } else {
    if (!Number.isSafeInteger(offer.valid_days) || offer.valid_days < 1 || offer.valid_days > 30) return unavailable()
    days = offer.valid_days
  }
  if (!Array.isArray(offer.models) || offer.models.length < 1 || offer.models.length > 64) return unavailable()
  const models = []
  const ids = new Set()
  for (const model of offer.models) {
    if (!model || typeof model.id !== 'string' || !/^official\/[a-z0-9][a-z0-9_-]{0,63}$/.test(model.id) || ids.has(model.id)) {
      return unavailable()
    }
    const name = model.display_name
    if (typeof name !== 'string' || !name.trim() || [...name].length > 128 || /\p{Cc}/u.test(name)) return unavailable()
    ids.add(model.id)
    models.push({ id: model.id, display_name: name })
  }
  result.offer = { amount_micro_cny: amount, valid_days: days, ...(hours !== null ? { valid_hours: hours } : {}), models }
  return result
}

function errorCodeFromPayload(value) {
  const code = value?.error?.code || (typeof value?.error === 'string' ? value.error : null) || 'platform_request_failed'
  return typeof code === 'string' && code.length <= 96 && /^[a-z0-9_]+$/.test(code) ? code : 'platform_request_failed'
}

export function publicJwkFromKey(keyObjOrJwk) {
  const jwk = typeof keyObjOrJwk?.export === 'function'
    ? keyObjOrJwk.export({ format: 'jwk' })
    : keyObjOrJwk
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }
}

export function jwkThumbprint(jwk) {
  const pub = publicJwkFromKey(jwk)
  return sha256Base64Url(`{"crv":"P-256","kty":"EC","x":"${pub.x}","y":"${pub.y}"}`)
}

export function createDpopProof(privateKey, publicJwk, method, targetUrl, token = null, nonce = null) {
  const parsed = new URL(targetUrl)
  parsed.search = ''
  parsed.hash = ''
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk }
  const claims = {
    htm: String(method).toUpperCase(),
    htu: parsed.toString(),
    iat: Math.floor(Date.now() / 1000),
    jti: randomId(),
  }
  if (token) claims.ath = sha256Base64Url(token)
  if (nonce) claims.nonce = nonce
  const signingInput = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  })
  return `${signingInput}.${sig.toString('base64url')}`
}

function readLinuxMachineId() {
  for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      if (fs.existsSync(p)) {
        const val = fs.readFileSync(p, 'utf8').trim()
        if (val) return val
      }
    } catch {}
  }
  return ''
}

export function deriveMachineVaultKey(vaultDir, secretOverride = '', options = {}) {
  const resolvedDir = path.resolve(vaultDir)
  const override = String(secretOverride || process.env.CLAWPANEL_PLATFORM_VAULT_SECRET || '').trim()
  let parts
  if (override) {
    parts = [override, resolvedDir]
  } else {
    const legacyParts = [
      readLinuxMachineId(),
      os.hostname(),
      os.userInfo().username,
      os.homedir(),
      process.platform,
      process.arch,
      process.env.COMPUTERNAME || '',
      process.env.USERDOMAIN || '',
      resolvedDir,
    ]
    if (options?.legacyOnly) {
      parts = legacyParts
    } else {
      const keyFileSecret = readOrCreateVaultKeySecret(resolvedDir, { create: options?.createKeyFile !== false })
      parts = [keyFileSecret, ...legacyParts]
    }
  }
  const ikm = Buffer.from(parts.join('|'), 'utf8')
  const salt = Buffer.from(`clawpanel-vault:${resolvedDir}`, 'utf8')
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('clawpanel-platform-vault-v1', 'utf8'), 32))
}

function readOrCreateVaultKeySecret(vaultDir, { create = true } = {}) {
  const keyPath = path.join(vaultDir, 'platform-vault.key')
  if (fs.existsSync(vaultDir)) assertNotSymlink(vaultDir)
  if (assertNotSymlink(keyPath)) {
    const existing = fs.readFileSync(keyPath, 'utf8').trim()
    if (existing.length >= 32) return existing
    throw new Error('platform_storage_corrupt')
  }
  if (!create) return ''
  try {
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 })
    assertNotSymlink(vaultDir)
    if (process.platform !== 'win32') {
      try { fs.chmodSync(vaultDir, 0o700) } catch {}
    }
    const secret = crypto.randomBytes(32).toString('base64')
    try {
      fs.writeFileSync(keyPath, secret, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') {
        try { fs.chmodSync(keyPath, 0o600) } catch {}
      }
      return secret
    } catch (err) {
      if (err?.code === 'EEXIST' && assertNotSymlink(keyPath)) {
        const raced = fs.readFileSync(keyPath, 'utf8').trim()
        if (raced.length >= 32) return raced
      }
      throw err
    }
  } catch (err) {
    if (err?.message === 'platform_storage_unavailable' || err?.message === 'platform_storage_corrupt') throw err
    throw new Error('platform_storage_unavailable')
  }
}

function assertSafeDirectory(dirPath, trustRoot) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath.includes('\0')) {
    throw new Error('platform_poster_save_unavailable')
  }
  if (typeof trustRoot !== 'string' || !trustRoot || trustRoot.includes('\0')) {
    throw new Error('platform_poster_save_unavailable')
  }
  const abs = path.resolve(dirPath)
  const rootAbs = path.resolve(trustRoot)
  if (!path.isAbsolute(abs) || !path.isAbsolute(rootAbs)) {
    throw new Error('platform_poster_save_unavailable')
  }
  if (!fs.existsSync(rootAbs)) {
    fs.mkdirSync(rootAbs, { recursive: true, mode: 0o755 })
  }
  // 在受信任根边界做规范化，避免 macOS /var -> /private/var 等系统级祖先软链导致误拒
  const realRoot = fs.realpathSync(rootAbs)
  let rel = path.relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    rel = path.relative(realRoot, abs)
  }
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('platform_poster_save_unavailable')
  }
  const parts = rel.split(path.sep).filter(Boolean)
  if (parts.length === 0) throw new Error('platform_poster_save_unavailable')
  let cur = realRoot
  for (const part of parts) {
    if (part === '.' || part === '..') throw new Error('platform_poster_save_unavailable')
    cur = path.join(cur, part)
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur, { mode: 0o755 })
    }
    const st = fs.lstatSync(cur)
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error('platform_poster_save_unavailable')
    }
  }
  return cur
}

function isValidPngBytes(bytes, expectedW, expectedH, maxBytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes || bytes.length < 45) return false
  if (!bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return false
  if (!bytes.subarray(8, 16).equals(Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]))) return false
  const w = bytes.readUInt32BE(16)
  const h = bytes.readUInt32BE(20)
  if (w !== expectedW || h !== expectedH) return false
  let at = 8
  let ended = false
  while (at + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(at)
    const end = at + 12 + len
    if (end > bytes.length) return false
    if (bytes.subarray(at + 4, at + 8).toString('ascii') === 'IEND') {
      ended = len === 0 && end === bytes.length
      break
    }
    at = end
  }
  return ended
}

/** 判断是否为可安全展开的普通对象（非 null、非数组） */
function isPlainObjectRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 将 OpenClaw 等客户端构造的对话请求归一化为官网 /v1/chat/completions 严格契约：
 * 仅保留 13 个顶层字段，修正 developer 角色、多段文本、空工具调用、token 上限与工具列表。
 * 深拷贝输入，绝不修改调用方对象；非普通对象原样返回。
 */
export function sanitizeOfficialChatBody(body, catalogModels = []) {
  if (!isPlainObjectRecord(body)) return body
  let out
  try {
    // 通过 JSON 往返安全深拷贝，剔除不可序列化字段且不触碰调用方对象
    out = JSON.parse(JSON.stringify(body))
  } catch {
    return body
  }
  if (!isPlainObjectRecord(out)) return body

  const allowedKeys = new Set([
    'model', 'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens',
    'temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'n', 'parallel_tool_calls',
  ])
  for (const key of Object.keys(out)) {
    if (!allowedKeys.has(key)) delete out[key]
  }

  // 目录既支持数组，也兼容 { data: [...] } 形态
  const catalog = Array.isArray(catalogModels)
    ? catalogModels
    : (Array.isArray(catalogModels?.data) ? catalogModels.data : [])
  const catalogModel = catalog.find(m => isPlainObjectRecord(m) && m.id === out.model) || null
  const maxOutCap = Math.min(
    8192,
    Math.max(1, Number.isSafeInteger(catalogModel?.max_output_tokens) && catalogModel.max_output_tokens > 0 ? catalogModel.max_output_tokens : 8192)
  )

  // token 上限：优先 max_tokens，其次 max_completion_tokens；非法值一律清除，最终统一写入 max_tokens
  const hasMaxTokens = Number.isSafeInteger(out.max_tokens) && out.max_tokens >= 1
  const hasMaxCompletion = Number.isSafeInteger(out.max_completion_tokens) && out.max_completion_tokens >= 1
  const requestedLimit = hasMaxTokens ? out.max_tokens : (hasMaxCompletion ? out.max_completion_tokens : null)
  delete out.max_completion_tokens
  if (requestedLimit !== null) out.max_tokens = Math.min(maxOutCap, Math.max(1, requestedLimit))
  else delete out.max_tokens

  // stream_options 仅允许在流式请求中出现，且只保留布尔型 include_usage
  if (out.stream !== true) {
    delete out.stream_options
  } else if (isPlainObjectRecord(out.stream_options)) {
    const nextStreamOptions = {}
    if (typeof out.stream_options.include_usage === 'boolean') nextStreamOptions.include_usage = out.stream_options.include_usage
    if (Object.keys(nextStreamOptions).length > 0) out.stream_options = nextStreamOptions
    else delete out.stream_options
  } else {
    delete out.stream_options
  }

  // 官网不接受 null 的 n，但也不擅自改写其他非法值（如 n: 2），交由上游判定
  if (out.n === null) delete out.n

  // 消息归一化：剔除客户端私有字段，统一角色与内容形态
  if (Array.isArray(out.messages)) {
    const strippedMessageKeys = [
      'cache_control', 'reasoning_content', 'reasoning', 'timestamp', '__openclaw',
      'annotations', 'refusal', 'provider_specific_fields',
    ]
    for (const msg of out.messages) {
      if (!isPlainObjectRecord(msg)) continue
      for (const key of strippedMessageKeys) delete msg[key]
      if (msg.role === 'developer') msg.role = 'system'
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length === 0) delete msg.tool_calls
      if (Array.isArray(msg.content)) {
        if (msg.content.length === 0) {
          msg.content = ''
        } else {
          // 仅当全部为纯文本分片（且不带图片字段）时拼接为字符串；多模态数组保持原样
          const textOnly = msg.content.every(item => isPlainObjectRecord(item)
            && ['text', 'input_text', 'output_text'].includes(item.type)
            && typeof item.text === 'string'
            && !('image_url' in item) && !('image' in item) && !('input_image' in item))
          if (textOnly) msg.content = msg.content.map(item => item.text).join('')
        }
      }
      // assistant 携带工具调用时允许 content 为 null，其余场景统一补为空字符串
      if (msg.content === null && !(msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)) {
        msg.content = ''
      }
    }
    // 合并开头连续的 system（含已转换的 developer）字符串消息，遇到非 system 或非字符串内容立即停止
    let leadingSystemCount = 0
    while (leadingSystemCount < out.messages.length) {
      const msg = out.messages[leadingSystemCount]
      if (!isPlainObjectRecord(msg) || msg.role !== 'system' || typeof msg.content !== 'string') break
      leadingSystemCount += 1
    }
    if (leadingSystemCount > 1) {
      const mergedTexts = []
      for (let i = 0; i < leadingSystemCount; i++) {
        const text = out.messages[i].content
        if (text) mergedTexts.push(text)
      }
      out.messages = [
        { ...out.messages[0], role: 'system', content: mergedTexts.join('\n\n') },
        ...out.messages.slice(leadingSystemCount),
      ]
    }
  }

  // 工具归一化：能力禁用、空列表或 null 时整体移除工具相关字段
  const toolsDisabled = catalogModel?.capabilities?.tool_calls === false
  const toolNameOf = tool => (isPlainObjectRecord(tool) && isPlainObjectRecord(tool.function) && typeof tool.function.name === 'string'
    ? tool.function.name
    : null)
  if (toolsDisabled || (Array.isArray(out.tools) && out.tools.length === 0) || out.tools === null) {
    delete out.tools
    delete out.tool_choice
    delete out.parallel_tool_calls
  } else if (Array.isArray(out.tools) && out.tools.length > 0) {
    for (const tool of out.tools) {
      if (!isPlainObjectRecord(tool)) continue
      delete tool.cache_control
      if (isPlainObjectRecord(tool.function)) delete tool.function.cache_control
    }
    if (out.tools.length > 32) {
      const keptIndexes = new Set()
      const keepIndex = idx => {
        if (!Number.isInteger(idx) || idx < 0 || idx >= out.tools.length || keptIndexes.has(idx) || keptIndexes.size >= 32) return
        keptIndexes.add(idx)
      }
      // 优先级 (a)：tool_choice 指定的工具
      const choiceName = isPlainObjectRecord(out.tool_choice) && isPlainObjectRecord(out.tool_choice.function)
        ? out.tool_choice.function.name
        : null
      if (typeof choiceName === 'string' && choiceName) {
        keepIndex(out.tools.findIndex(tool => toolNameOf(tool) === choiceName))
      }
      // 优先级 (b)：历史消息 tool_calls 中引用过的工具
      const referencedNames = new Set()
      if (Array.isArray(out.messages)) {
        for (const msg of out.messages) {
          if (!isPlainObjectRecord(msg) || !Array.isArray(msg.tool_calls)) continue
          for (const call of msg.tool_calls) {
            const name = isPlainObjectRecord(call) && isPlainObjectRecord(call.function) ? call.function.name : null
            if (typeof name === 'string' && name) referencedNames.add(name)
          }
        }
      }
      if (referencedNames.size > 0) {
        for (let i = 0; i < out.tools.length && keptIndexes.size < 32; i++) {
          const name = toolNameOf(out.tools[i])
          if (name && referencedNames.has(name)) keepIndex(i)
        }
      }
      // 优先级 (c)：其余工具按原始顺序补足至 32 个；输出仍保持工具原始顺序
      for (let i = 0; i < out.tools.length && keptIndexes.size < 32; i++) keepIndex(i)
      out.tools = out.tools.filter((_, index) => keptIndexes.has(index))
    }
    // 裁剪后若 tool_choice 指向不存在的工具，必须移除，避免上游因未知工具名拒绝
    const finalChoiceName = isPlainObjectRecord(out.tool_choice) && isPlainObjectRecord(out.tool_choice.function)
      ? out.tool_choice.function.name
      : null
    // 空字符串同样视为无法指向有效工具，必须一并清理
    if (isPlainObjectRecord(out.tool_choice) && typeof finalChoiceName === 'string') {
      const availableNames = new Set()
      for (const tool of out.tools) {
        const name = toolNameOf(tool)
        if (name) availableNames.add(name)
      }
      if (!availableNames.has(finalChoiceName)) delete out.tool_choice
    }
  }
  // 未携带 tools 时不存在可指向的工具，tool_choice 必须与 parallel_tool_calls 一并剔除
  if (!('tools' in out)) delete out.tool_choice
  // parallel_tool_calls 仅在携带工具且显式为 false 时保留，其余情况一律剔除
  if (!('tools' in out) || out.parallel_tool_calls !== false) delete out.parallel_tool_calls

  return out
}

function validateModelRequestBody(body, isCliEngine = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('invalid_official_request')
  }
  if (!isCliEngine) {
    const allowed = new Set([
      'model', 'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens',
      'temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'n', 'parallel_tool_calls',
    ])
    for (const k of Object.keys(body)) {
      if (!allowed.has(k)) throw new Error('unsupported_official_request')
    }
  }
  if (typeof body.model !== 'string' || !body.model || body.model.length > 128) {
    throw new Error('invalid_official_request')
  }
  const maxMsgs = isCliEngine ? 4096 : 256
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > maxMsgs) {
    throw new Error('invalid_official_request')
  }
  for (const m of body.messages) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('invalid_official_request')
    const role = m.role
    if (isCliEngine) {
      if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) throw new Error('unsupported_official_request')
      const validContent = typeof m.content === 'string'
        || Array.isArray(m.content)
        || (m.content === null && ((role === 'assistant' && (Array.isArray(m.tool_calls) || (m.function_call && typeof m.function_call === 'object'))) || role === 'tool'))
      if (!validContent) throw new Error('unsupported_official_request')
    } else {
      if (!['system', 'user', 'assistant', 'tool'].includes(role)) throw new Error('unsupported_official_request')
      const validContent = typeof m.content === 'string' || (role === 'assistant' && Array.isArray(m.tool_calls) && m.content === null)
      if (!validContent) throw new Error('unsupported_official_request')
    }
  }
  if (body.n !== undefined && body.n !== 1) throw new Error('unsupported_official_request')
  if (isCliEngine) {
    if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
      throw new Error('invalid_official_request')
    }
  } else if (body.parallel_tool_calls !== undefined && body.parallel_tool_calls !== false) {
    throw new Error('unsupported_official_request')
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new Error('invalid_official_request')
  if (!isCliEngine && body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
    throw new Error('invalid_official_request')
  }
  const maxTok = isCliEngine ? 1_000_000 : 8192
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (body[key] !== undefined && (!Number.isInteger(body[key]) || body[key] < 1 || body[key] > maxTok)) {
      throw new Error('invalid_official_request')
    }
  }
  const maxTools = isCliEngine ? 512 : 32
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > maxTools)) {
    throw new Error('invalid_official_request')
  }
}

function unavailablePosterView() {
  const benefit = { available: false, status: 'unavailable', amount_micro_cny: null, valid_hours: null }
  return {
    available: false,
    status: 'unavailable',
    server_time: new Date().toISOString(),
    invite_code: null,
    invite_url: null,
    qr_url: null,
    promotion: {
      status: 'unavailable',
      copy: { title_zh: '', subtitle_zh: '', title_en: '', subtitle_en: '' },
      registration: benefit,
      referral: {
        available: false, status: 'unavailable', campaign_id: null, rules_version: null,
        starts_at: null, ends_at: null, inviter_amount_micro_cny: null, invitee_amount_micro_cny: null,
        valid_hours: null, qualification_days: null, successful_requests_required: null,
        distinct_utc_dates_required: null, observation_seconds: null,
        per_member_daily_referral_limit: null, reward_expiry_from_issuance: null,
      },
    },
  }
}

function projectPosterView(raw, origin) {
  if (!raw || typeof raw !== 'object' || typeof raw.available !== 'boolean') return null
  const validStatus = s => typeof s === 'string' && ['active', 'not_open', 'upcoming', 'ended', 'unavailable'].includes(s)
  const safeStr = (v, max) => (typeof v === 'string' && [...v].length <= max && !/\p{Cc}/u.test(v) ? v : null)
  const safeTs = v => (v === null ? null : (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : undefined))
  const safeInt = (v, min, max) => (v === null ? null : (Number.isSafeInteger(v) && v >= min && v <= max ? v : undefined))
  const safeAmt = v => {
    if (v === null) return null
    if (typeof v !== 'string' || !/^\d{1,13}$/.test(v) || (v.length > 1 && v.startsWith('0'))) return undefined
    const n = Number(v)
    return Number.isFinite(n) && n <= 1_000_000_000_000 ? v : undefined
  }

  if (!validStatus(raw.status)) return null
  const serverTime = safeTs(raw.server_time)
  if (serverTime === undefined) return null
  const promo = raw.promotion
  if (!promo || typeof promo !== 'object' || !validStatus(promo.status)) return null
  const copy = {}
  for (const [k, lim] of [['title_zh', 80], ['subtitle_zh', 240], ['title_en', 80], ['subtitle_en', 240]]) {
    const val = safeStr(promo.copy?.[k], lim)
    if (val === null) return null
    copy[k] = val
  }
  const reg = promo.registration
  if (!reg || typeof reg !== 'object' || typeof reg.available !== 'boolean' || !validStatus(reg.status)) return null
  const regAmt = safeAmt(reg.amount_micro_cny)
  const regHrs = safeInt(reg.valid_hours, 1, 8760)
  if (regAmt === undefined || regHrs === undefined) return null
  if (reg.available && (regAmt === null || regHrs === null)) return null

  const ref = promo.referral
  if (!ref || typeof ref !== 'object' || typeof ref.available !== 'boolean' || !validStatus(ref.status)) return null
  const refOut = {
    available: ref.available,
    status: ref.status,
    campaign_id: ref.campaign_id === null ? null : safeStr(ref.campaign_id, 128),
    rules_version: ref.rules_version === null ? null : safeStr(ref.rules_version, 128),
    starts_at: safeTs(ref.starts_at),
    ends_at: safeTs(ref.ends_at),
    inviter_amount_micro_cny: safeAmt(ref.inviter_amount_micro_cny),
    invitee_amount_micro_cny: safeAmt(ref.invitee_amount_micro_cny),
    valid_hours: safeInt(ref.valid_hours, 1, 8760),
    qualification_days: safeInt(ref.qualification_days, 1, 365),
    successful_requests_required: safeInt(ref.successful_requests_required, 1, 10000),
    distinct_utc_dates_required: safeInt(ref.distinct_utc_dates_required, 1, 365),
    observation_seconds: safeInt(ref.observation_seconds, 0, 2592000),
    per_member_daily_referral_limit: safeInt(ref.per_member_daily_referral_limit, 0, 1000000),
    reward_expiry_from_issuance: ref.reward_expiry_from_issuance === null ? null : (typeof ref.reward_expiry_from_issuance === 'boolean' ? ref.reward_expiry_from_issuance : undefined),
  }
  if (Object.values(refOut).some(v => v === undefined)) return null
  if (ref.campaign_id !== null && refOut.campaign_id === null) return null
  if (ref.rules_version !== null && refOut.rules_version === null) return null
  if (refOut.available && (refOut.status !== 'active' || ['campaign_id', 'rules_version', 'starts_at', 'ends_at', 'inviter_amount_micro_cny', 'invitee_amount_micro_cny', 'valid_hours', 'qualification_days', 'successful_requests_required', 'distinct_utc_dates_required', 'observation_seconds'].some(k => refOut[k] === null))) {
    return null
  }

  const view = {
    available: raw.available,
    status: raw.status,
    server_time: serverTime,
    invite_code: null,
    invite_url: null,
    qr_url: null,
    promotion: {
      status: promo.status,
      copy,
      registration: { available: reg.available, status: reg.status, amount_micro_cny: regAmt, valid_hours: regHrs },
      referral: refOut,
    },
  }
  if (raw.invite_code !== null || raw.invite_url !== null) {
    const code = raw.invite_code
    if (typeof code !== 'string' || code.length < 6 || code.length > 64 || !/^[A-Za-z0-9_-]+$/.test(code)) return null
    const expected = `${origin}/member?invite=${code}`
    if (raw.invite_url !== expected || raw.qr_url !== '/api/v1/member/invitation-poster/qr.png') return null
    view.invite_code = code
    view.invite_url = expected
    view.qr_url = '/api/v1/member/invitation-poster/qr.png'
  }
  if (view.available && (view.status !== 'active' || view.invite_url === null || !view.promotion.referral.available)) {
    return null
  }
  return view
}

function assertNotSymlink(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath)
    if (stat.isSymbolicLink()) {
      throw new Error('platform_storage_unavailable')
    }
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    if (err?.message === 'platform_storage_unavailable') throw err
    throw new Error('platform_storage_unavailable')
  }
}

export function encryptVaultPayload(vaultObj, keyBuf) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv)
  const plaintext = Buffer.from(JSON.stringify(vaultObj), 'utf8')
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  }
}

export function decryptVaultPayload(envelope, keyBuf) {
  if (!envelope || envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    throw new Error('platform_storage_corrupt')
  }
  const iv = Buffer.from(String(envelope.iv || ''), 'base64')
  const tag = Buffer.from(String(envelope.tag || ''), 'base64')
  const data = Buffer.from(String(envelope.data || ''), 'base64')
  if (iv.length !== 12 || tag.length !== 16 || data.length === 0) {
    throw new Error('platform_storage_corrupt')
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv)
  decipher.setAuthTag(tag)
  let plain
  try {
    plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('platform_storage_corrupt')
  }
  let parsed
  try {
    parsed = JSON.parse(plain)
  } catch {
    throw new Error('platform_storage_corrupt')
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.private_key_jwk) {
    throw new Error('platform_storage_corrupt')
  }
  return parsed
}

function generateFreshVault() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    private_key_jwk: privateKey.export({ format: 'jwk' }),
    epoch: 1,
    member_id: null,
    bound_device: null,
    eligible_model_ids: [],
    credential: null,
    pending_revoke: null,
    pending_revocations: [],
    refresh_pending: false,
    model_issue_pending_until: 0,
    retry_after_until: 0,
  }
}

function validateCredentialResponse(value, expectedDevice) {
  if (
    !value
    || value.token_type !== 'DPoP'
    || value.audience !== PLATFORM_AUD
    || value.expires_in !== 300
    || (value.device_id ?? null) !== (expectedDevice ?? null)
  ) {
    throw new Error('platform_oauth_response_invalid')
  }
  for (const field of ['access_token', 'refresh_token', 'refresh_expires_at', 'scope', 'session_id']) {
    if (typeof value[field] !== 'string' || !value[field]) {
      throw new Error('platform_oauth_response_invalid')
    }
  }
  const granted = value.scope.split(/\s+/).filter(Boolean)
  const required = (expectedDevice ? BOUND_SCOPES : INITIAL_SCOPES)
    .split(/\s+/)
    .filter(s => s !== 'referrals:read')
  if (required.some(s => !granted.includes(s))) {
    throw new Error('insufficient_scope')
  }
  return {
    access_token: value.access_token,
    refresh_token: value.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + 300,
    refresh_expires_at: value.refresh_expires_at,
    scope: value.scope,
    session_id: value.session_id,
    device_id: expectedDevice ?? null,
  }
}

function enqueueRevocation(vault, credential) {
  if (!credential?.session_id) return
  if (
    vault.pending_revoke?.session_id === credential.session_id
    || (vault.pending_revocations || []).some(v => v.session_id === credential.session_id)
  ) {
    return
  }
  if (!vault.pending_revoke) vault.pending_revoke = credential
  else {
    vault.pending_revocations = Array.isArray(vault.pending_revocations) ? vault.pending_revocations : []
    vault.pending_revocations.push(credential)
  }
}

function confirmRevocation(vault, sessionId) {
  if (vault.pending_revoke?.session_id === sessionId) vault.pending_revoke = null
  vault.pending_revocations = (vault.pending_revocations || []).filter(v => v.session_id !== sessionId)
}

function validateCallbackRequest(req, expectedHost, expectedOrigin, expectedState) {
  if (req.method !== 'GET' || !req.url || !req.url.startsWith('/oauth/callback?') || req.url.includes('#')) {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  const hostHeader = req.headers.host
  if (Array.isArray(hostHeader) || hostHeader !== expectedHost) {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  const originHeader = req.headers.origin
  if (originHeader !== undefined && (Array.isArray(originHeader) || originHeader !== expectedOrigin)) {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  let url
  try {
    url = new URL(`http://${expectedHost}${req.url}`)
  } catch {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  if (url.pathname !== '/oauth/callback') {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  const params = new Map()
  for (const [k, v] of url.searchParams.entries()) {
    if (!['code', 'state', 'iss', 'error'].includes(k) || params.has(k)) {
      return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
    }
    params.set(k, v)
  }
  if (params.get('state') !== expectedState || params.get('iss') !== expectedOrigin) {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  if (params.has('error')) {
    if (params.has('code') || params.size !== 3 || params.get('error') !== 'access_denied') {
      return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
    }
    return { ok: false, outcome: 'denied', error: 'platform_authorization_denied' }
  }
  const code = params.get('code')
  if (params.size !== 3 || !code || code.length > 1024) {
    return { ok: false, outcome: 'rejected', error: 'platform_callback_rejected' }
  }
  return { ok: true, code }
}

function prefersEnglish(acceptLanguage) {
  if (typeof acceptLanguage !== 'string') return false
  for (const range of acceptLanguage.split(',')) {
    const lang = range.split(';')[0]?.trim().split('-')[0]?.toLowerCase()
    if (lang === 'en') return true
    if (lang === 'zh') return false
  }
  return false
}

const _runtimeRegistry = new Map()

export function getPlatformWebForDir(openclawDir) {
  if (!openclawDir) return null
  return _runtimeRegistry.get(path.resolve(String(openclawDir))) || null
}

export function ensurePlatformWebForDir(openclawDir) {
  if (!openclawDir) return null
  const resolved = path.resolve(String(openclawDir))
  const existing = _runtimeRegistry.get(resolved)
  if (existing) return existing
  const vaultPath = path.join(resolved, 'clawpanel', 'platform-vault.enc.json')
  if (!fs.existsSync(vaultPath)) return null
  const rt = createPlatformWebRuntime({ getOpenclawDir: () => resolved })
  try { rt.load(false) } catch {}
  return rt
}

export function createPlatformWebRuntime({
  getOpenclawDir = () => path.join(os.homedir(), '.openclaw'),
  origin: explicitOrigin = '',
  vaultSecret = '',
  fetchImpl = globalThis.fetch,
  openBrowser = null,
} = {}) {
  const origin = resolveOrigin(explicitOrigin)
  const nonces = new Map()
  const activeServers = new Set()
  const activeTimers = new Set()

  function sleepCancelable(ms) {
    let timer = null
    let done = false
    let settle = null
    const promise = new Promise(resolve => {
      settle = resolve
      timer = setTimeout(() => {
        activeTimers.delete(timer)
        done = true
        resolve()
      }, ms)
      timer.unref?.()
      activeTimers.add(timer)
    })
    return {
      promise,
      cancel() {
        if (done) return
        done = true
        if (timer) {
          clearTimeout(timer)
          activeTimers.delete(timer)
        }
        settle?.()
      },
    }
  }

  let refreshMutex = Promise.resolve()
  let modelMutex = Promise.resolve()
  const withMutex = (kind, fn) => {
    const prev = kind === 'refresh' ? refreshMutex : modelMutex
    let release
    const next = new Promise(r => { release = r })
    if (kind === 'refresh') refreshMutex = next
    else modelMutex = next
    return prev.then(fn).finally(release)
  }

  const state = {
    openclawDir: '',
    epoch: 1,
    phase: 'guest',
    loaded: false,
    vault: null,
    member: null,
    entitlements: null,
    trial: null,
    wallet: null,
    dailyAllowance: null,
    grants: null,
    usage: null,
    models: null,
    binding: null,
    connection: null,
    pendingConnection: null,
    authorizeUrl: null,
    platformStatus: null,
    benefits: null,
    error: null,
    updatedAt: null,
    refreshSequence: 0,
    modelSession: null,
    callbackServer: null,
    pendingCallback: null,
    authTaskPromise: null,
    operations: [],
  }

  function currentOpenclawDir() {
    const dir = typeof getOpenclawDir === 'function' ? getOpenclawDir() : getOpenclawDir
    return path.resolve(String(dir || path.join(os.homedir(), '.openclaw')))
  }

  function vaultPaths() {
    const baseDir = currentOpenclawDir()
    const clawpanelDir = path.join(baseDir, 'clawpanel')
    const originHash = crypto.createHash('sha256').update(origin, 'utf8').digest('hex').slice(0, 16)
    return {
      baseDir,
      clawpanelDir,
      vaultPath: path.join(clawpanelDir, 'platform-vault.enc.json'),
      journalPath: path.join(clawpanelDir, `requests-${originHash}.json`),
    }
  }

  function syncDirChange() {
    const cur = currentOpenclawDir()
    if (state.openclawDir && state.openclawDir !== cur) {
      resetInMemoryForDirSwitch(cur)
    } else if (!state.openclawDir) {
      state.openclawDir = cur
    }
    _runtimeRegistry.set(cur, runtime)
  }

  function resetInMemoryForDirSwitch(nextDir) {
    closeCallbackServer()
    state.openclawDir = nextDir
    state.epoch = 1
    state.phase = 'guest'
    state.loaded = false
    state.vault = null
    state.member = null
    state.entitlements = null
    state.trial = null
    state.wallet = null
    state.dailyAllowance = null
    state.grants = null
    state.usage = null
    state.models = null
    state.binding = null
    state.connection = null
    state.pendingConnection = null
    state.authorizeUrl = null
    state.platformStatus = null
    state.benefits = null
    state.error = null
    state.updatedAt = null
    state.modelSession = null
    state.pendingCallback = null
    state.authTaskPromise = null
    state.operations = []
  }

  function closeCallbackServer() {
    state.pendingCallback = null
    if (state.callbackServer) {
      const srv = state.callbackServer
      state.callbackServer = null
      activeServers.delete(srv)
      try { srv.closeAllConnections?.() } catch {}
      try { srv.close() } catch {}
    }
  }

  function readJournalFromDisk() {
    const { clawpanelDir, journalPath } = vaultPaths()
    if (fs.existsSync(clawpanelDir)) assertNotSymlink(clawpanelDir)
    if (!assertNotSymlink(journalPath)) return []
    try {
      const raw = fs.readFileSync(journalPath, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  function saveJournal(operations) {
    const { clawpanelDir, journalPath } = vaultPaths()
    try {
      fs.mkdirSync(clawpanelDir, { recursive: true, mode: 0o700 })
      assertNotSymlink(clawpanelDir)
      assertNotSymlink(journalPath)
      const tmp = `${journalPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(operations), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') {
        try { fs.chmodSync(tmp, 0o600) } catch {}
      }
      fs.renameSync(tmp, journalPath)
      if (process.platform !== 'win32') {
        try { fs.chmodSync(journalPath, 0o600) } catch {}
      }
    } catch {
      throw new Error('platform_journal_unavailable')
    }
  }

  function readVaultFromDisk() {
    const { clawpanelDir, vaultPath } = vaultPaths()
    if (fs.existsSync(clawpanelDir)) assertNotSymlink(clawpanelDir)
    if (!assertNotSymlink(vaultPath)) return null
    let raw
    try {
      raw = fs.readFileSync(vaultPath, 'utf8')
    } catch {
      throw new Error('platform_storage_unavailable')
    }
    let envelope
    try {
      envelope = JSON.parse(raw)
    } catch {
      throw new Error('platform_storage_corrupt')
    }
    const keyFileExists = fs.existsSync(path.join(clawpanelDir, 'platform-vault.key'))
    let vault = null
    let migratedFromLegacy = false
    if (vaultSecret || keyFileExists) {
      const keyBuf = deriveMachineVaultKey(clawpanelDir, vaultSecret, { createKeyFile: false })
      vault = decryptVaultPayload(envelope, keyBuf)
    } else {
      try {
        const legacyKey = deriveMachineVaultKey(clawpanelDir, '', { legacyOnly: true })
        vault = decryptVaultPayload(envelope, legacyKey)
        migratedFromLegacy = true
      } catch {
        const keyBuf = deriveMachineVaultKey(clawpanelDir, vaultSecret, { createKeyFile: false })
        vault = decryptVaultPayload(envelope, keyBuf)
      }
    }
    // Verify key can instantiate private KeyObject
    crypto.createPrivateKey({ key: vault.private_key_jwk, format: 'jwk' })
    if (migratedFromLegacy) {
      saveVault(vault)
    }
    return vault
  }

  function saveVault(vault) {
    const { clawpanelDir, vaultPath } = vaultPaths()
    try {
      fs.mkdirSync(clawpanelDir, { recursive: true, mode: 0o700 })
      assertNotSymlink(clawpanelDir)
      if (process.platform !== 'win32') {
        try { fs.chmodSync(clawpanelDir, 0o700) } catch {}
      }
      assertNotSymlink(vaultPath)
      const keyBuf = deriveMachineVaultKey(clawpanelDir, vaultSecret, { createKeyFile: true })
      const envelope = encryptVaultPayload(vault, keyBuf)
      const tmp = `${vaultPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') {
        try { fs.chmodSync(tmp, 0o600) } catch {}
      }
      fs.renameSync(tmp, vaultPath)
      if (process.platform !== 'win32') {
        try { fs.chmodSync(vaultPath, 0o600) } catch {}
      }
    } catch (err) {
      if (err?.message === 'platform_storage_unavailable') throw err
      throw new Error('platform_storage_unavailable')
    }
  }

  function load(create = false) {
    syncDirChange()
    if (state.loaded && (state.vault || !create) && state.phase !== 'storage_error') {
      return
    }
    let vault = readVaultFromDisk()
    if (!vault && create) {
      vault = generateFreshVault()
      saveVault(vault)
    }
    state.operations = readJournalFromDisk()
    if (vault) {
      if (vault.refresh_pending) {
        if (vault.credential) enqueueRevocation(vault, vault.credential)
        vault.credential = null
        vault.refresh_pending = false
        saveVault(vault)
        state.phase = 'reauth_required'
      } else if (vault.credential) {
        state.phase = vault.credential.device_id ? 'bound' : 'logged_in'
      } else {
        state.phase = 'guest'
      }
      state.epoch = Math.max(state.epoch, Number(vault.epoch) || 1) + 1
      vault.epoch = state.epoch
      saveVault(vault)
    } else {
      state.phase = 'guest'
    }
    state.vault = vault
    state.loaded = true
  }

  function vaultKeyPair() {
    const jwk = state.vault?.private_key_jwk
    if (!jwk) throw new Error('platform_key_unavailable')
    const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' })
    const pubJwk = publicJwkFromKey(jwk)
    return { privateKey, pubJwk, thumb: jwkThumbprint(pubJwk) }
  }

  function assertCurrentEpoch(epoch) {
    if (state.epoch !== epoch) throw new Error('platform_account_changed')
  }

  function snapshot() {
    const retryAfterSeconds = state.vault
      ? Math.max(0, (Number(state.vault.retry_after_until) || 0) - Math.floor(Date.now() / 1000))
      : 0
    const revocationPending = Boolean(
      state.vault && (state.vault.pending_revoke || (state.vault.pending_revocations || []).length > 0)
    )
    const waitingAuth = ['authorizing', 'binding', 'reauthorizing'].includes(state.phase)
    const activeMemberId = state.member?.member_id || state.vault?.member_id || null
    const pendingRequests = activeMemberId
      ? state.operations
          .filter(op => op.memberId === activeMemberId && !['settled', 'released'].includes(op.state))
          .map(op => ({
            operationId: op.operationId,
            requestId: op.requestId || null,
            state: op.state,
            replyComplete: Boolean(op.replyComplete),
            cancellationRequested: Boolean(op.cancellationRequested),
            runtime: op.runtime || 'assistant',
            admissionRejected: Boolean(op.admissionRejected),
          }))
      : []
    return {
      supported: true,
      epoch: state.epoch,
      phase: state.phase,
      origin,
      debugLocalOnly: origin !== DEFAULT_PLATFORM_ORIGIN,
      authorizeUrl: waitingAuth ? state.authorizeUrl : null,
      member: state.member,
      entitlements: state.entitlements,
      trial: state.trial,
      wallet: state.wallet,
      dailyAllowance: state.dailyAllowance,
      grants: state.grants,
      usage: state.usage,
      models: state.models || { data: [] },
      binding: state.binding,
      connection: state.connection,
      platformStatus: state.platformStatus,
      benefits: state.benefits,
      error: state.error,
      updatedAt: state.updatedAt,
      revocationPending,
      retryAfterSeconds,
      pendingRequests,
    }
  }

  async function sendRequest({
    keyPair,
    token = null,
    audience = PLATFORM_AUD,
    method = 'GET',
    reqPath,
    body = null,
    contentType = 'application/json',
    businessKey = null,
    challengeStatus = token ? 401 : 400,
    signal = null,
    streamResponse = false,
    fetchFn = null,
  }) {
    const customFetch = typeof fetchFn === 'function' ? fetchFn : fetchImpl
    const url = new URL(`${origin}${reqPath}`)
    if (url.origin !== origin) throw new Error('invalid_platform_path')
    const nonceKey = `${keyPair.thumb}|${audience}`
    const upperMethod = String(method).toUpperCase()

    for (let attempt = 0; attempt <= 1; attempt++) {
      const nonce = nonces.get(nonceKey) || null
      const dpop = createDpopProof(keyPair.privateKey, keyPair.pubJwk, upperMethod, url.toString(), token, nonce)
      const headers = {
        DPoP: dpop,
        Accept: 'application/json, text/event-stream',
      }
      if (token) headers.Authorization = `DPoP ${token}`
      if (businessKey) headers['Idempotency-Key'] = businessKey
      const bodyText = body != null ? (typeof body === 'string' ? body : (Buffer.isBuffer(body) ? body.toString('utf8') : String(body))) : null
      const bodyBuf = bodyText != null ? Buffer.from(bodyText, 'utf8') : null
      if (upperMethod !== 'GET' && bodyBuf != null) {
        headers['Content-Type'] = contentType
        headers['Content-Length'] = String(bodyBuf.length)
      }

      let resp
      try {
        resp = await customFetch(url.toString(), {
          method: upperMethod,
          headers,
          // 传入 UTF-8 string，避免 Node 25 undici 在 401 重试或提取体时对二进制视图触发 detached ArrayBuffer 异常
          body: upperMethod !== 'GET' && bodyText != null ? bodyText : undefined,
          redirect: 'manual',
          signal: signal || AbortSignal.timeout(120_000),
        })
      } catch (err) {
        if (err?.name === 'AbortError' && signal?.aborted) throw err
        const errText = `${err?.message || ''} ${err?.cause?.message || ''}`
        if (err instanceof TypeError && /detached ArrayBuffer/i.test(errText)) throw err
        throw new Error('platform_offline')
      }

      if (resp.status >= 200 && resp.status < 300) {
        if (streamResponse) return { status: resp.status, headers: resp.headers, response: resp, error: null }
        const rawText = await resp.text()
        if (rawText.length > 2 * 1024 * 1024) throw new Error('platform_response_too_large')
        return { status: resp.status, headers: resp.headers, text: rawText, error: null }
      }

      if (streamResponse && reqPath === '/v1/chat/completions' && (resp.headers.get('x-model-request-id') || resp.headers.get('location'))) {
        return { status: resp.status, headers: resp.headers, response: resp, error: null }
      }

      const rawText = await resp.text().catch(() => '')
      let parsed = null
      try { parsed = JSON.parse(rawText) } catch {}
      const code = errorCodeFromPayload(parsed)
      const dpopNonce = resp.headers.get('dpop-nonce')
      const matchesChallenge = Array.isArray(challengeStatus)
        ? challengeStatus.includes(resp.status)
        : resp.status === challengeStatus
      if (attempt === 0 && matchesChallenge && code === 'use_dpop_nonce' && dpopNonce && dpopNonce.length <= 1024) {
        nonces.set(nonceKey, dpopNonce)
        continue
      }
      return { status: resp.status, headers: resp.headers, text: rawText, error: code }
    }
    throw new Error('use_dpop_nonce')
  }

  async function sendConnection(keyPair, method, reqPath, body = null, businessKey = null) {
    return sendRequest({
      keyPair,
      token: null,
      audience: PLATFORM_AUD,
      method,
      reqPath,
      body,
      contentType: 'application/json',
      businessKey,
      challengeStatus: [400, 401],
    })
  }

  function captureRetryAfter(epoch, headers) {
    const val = headers?.get?.('retry-after')
    if (!val) return
    const now = Math.floor(Date.now() / 1000)
    let until = null
    if (/^\d+$/.test(val.trim())) {
      until = now + Number(val.trim())
    } else {
      const ts = Date.parse(val)
      if (Number.isFinite(ts)) until = Math.floor(ts / 1000)
    }
    if (until == null || state.epoch !== epoch || !state.vault) return
    state.vault.retry_after_until = Math.max(Number(state.vault.retry_after_until) || 0, until)
    saveVault(state.vault)
  }

  function parseJsonResponse(wire) {
    if (wire.error) throw new Error(wire.error)
    try {
      return JSON.parse(wire.text)
    } catch {
      throw new Error('platform_response_invalid')
    }
  }

  async function refreshPlatformToken(epoch) {
    return withMutex('refresh', async () => {
      assertCurrentEpoch(epoch)
      if (state.phase === 'storage_error') throw new Error('platform_storage_unavailable')
      if (!state.vault?.credential) throw new Error('platform_login_required')
      const keyPair = vaultKeyPair()
      const previous = state.vault.credential
      const now = Math.floor(Date.now() / 1000)
      if (previous.expires_at > now + 30) {
        return { keyPair, credential: previous }
      }
      state.vault.refresh_pending = true
      saveVault(state.vault)
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'clawpanel-public',
        refresh_token: previous.refresh_token,
      }).toString()
      let nextCred = null
      try {
        const wire = await sendRequest({
          keyPair,
          token: null,
          audience: PLATFORM_AUD,
          method: 'POST',
          reqPath: '/oauth/token',
          body: form,
          contentType: 'application/x-www-form-urlencoded',
          challengeStatus: 400,
        })
        const val = parseJsonResponse(wire)
        nextCred = validateCredentialResponse(val, previous.device_id)
        if (nextCred.session_id !== previous.session_id) throw new Error('platform_oauth_response_invalid')
      } catch {
        assertCurrentEpoch(epoch)
        state.vault.refresh_pending = false
        enqueueRevocation(state.vault, previous)
        state.vault.credential = null
        saveVault(state.vault)
        state.modelSession = null
        state.phase = 'reauth_required'
        state.error = 'platform_reauthorization_required'
        throw new Error('platform_reauthorization_required')
      }
      assertCurrentEpoch(epoch)
      state.vault.refresh_pending = false
      state.vault.credential = nextCred
      saveVault(state.vault)
      return { keyPair, credential: nextCred }
    })
  }

  async function resource(epoch, method, reqPath, body = null, businessKey = null) {
    const { keyPair, credential } = await refreshPlatformToken(epoch)
    const wire = await sendRequest({
      keyPair,
      token: credential.access_token,
      audience: PLATFORM_AUD,
      method,
      reqPath,
      body,
      contentType: 'application/json',
      businessKey,
      challengeStatus: 401,
    })
    if (wire.status === 429) captureRetryAfter(epoch, wire.headers)
    if (wire.status === 401 && wire.error === 'invalid_token') {
      if (
        state.epoch === epoch
        && state.vault?.credential?.session_id === credential.session_id
        && state.vault?.credential?.access_token === credential.access_token
      ) {
        enqueueRevocation(state.vault, credential)
        state.vault.credential = null
        saveVault(state.vault)
        state.modelSession = null
        state.phase = 'reauth_required'
        state.error = 'invalid_token'
      }
      throw new Error('invalid_token')
    }
    const val = parseJsonResponse(wire)
    assertCurrentEpoch(epoch)
    return val
  }

  async function revokeCredential(keyPair, credential) {
    const form = new URLSearchParams({
      client_id: 'clawpanel-public',
      token: credential.refresh_token,
      token_type_hint: 'refresh_token',
    }).toString()
    const wire = await sendRequest({
      keyPair,
      token: null,
      audience: PLATFORM_AUD,
      method: 'POST',
      reqPath: '/oauth/revoke',
      body: form,
      contentType: 'application/x-www-form-urlencoded',
      challengeStatus: 400,
    })
    if (wire.status !== 200) throw new Error(wire.error || 'platform_revocation_pending')
  }

  async function retryPendingRevocations() {
    if (!state.vault) return
    const epoch = state.epoch
    const keyPair = vaultKeyPair()
    const pending = [
      ...(state.vault.pending_revoke ? [state.vault.pending_revoke] : []),
      ...(state.vault.pending_revocations || []),
    ].slice(0, 4)
    for (const cred of pending) {
      assertCurrentEpoch(epoch)
      try {
        await revokeCredential(keyPair, cred)
      } catch {
        break
      }
      assertCurrentEpoch(epoch)
      if (state.vault) {
        confirmRevocation(state.vault, cred.session_id)
        saveVault(state.vault)
      }
    }
  }

  async function readBenefits(epoch) {
    let campaign = null
    try {
      const c = await resource(epoch, 'GET', '/api/v1/campaigns/current')
      campaign = publicFields(c?.campaign, RULE_FIELDS)
    } catch {}
    const hasScope = state.epoch === epoch
      && Boolean(state.vault?.credential?.scope?.split(/\s+/).includes('referrals:read'))
    if (!hasScope) {
      return { status: 'scope_required', currentCampaign: campaign, referrals: null, invitationCopy: null }
    }
    let summary = null
    let status = 'unavailable'
    try {
      const raw = await resource(epoch, 'GET', '/api/v1/referrals')
      const pub = sanitizeReferrals(raw, origin)
      if (pub) {
        summary = pub
        status = 'ready'
      }
    } catch (err) {
      status = err?.message === 'insufficient_scope' ? 'scope_required' : 'unavailable'
    }
    let copy = null
    try {
      const rawCopy = await resource(epoch, 'GET', '/api/v1/member/invitation-copy')
      copy = sanitizeInvitationCopy(rawCopy)
    } catch {}
    return { status, currentCampaign: campaign, referrals: summary, invitationCopy: copy }
  }

  async function refreshSnapshot() {
    state.refreshSequence += 1
    const epoch = state.epoch
    const sequence = state.refreshSequence
    const now = new Date()
    const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
    const from = new Date(tomorrow.getTime() - 7 * 86400_000)
    const fmtDate = d => d.toISOString().slice(0, 10)
    const usagePath = `/api/v1/member/usage?from_date=${fmtDate(from)}&to_date=${fmtDate(tomorrow)}`

    const member = await resource(epoch, 'GET', '/api/v1/member/me')
    const entitlements = await resource(epoch, 'GET', '/api/v1/member/entitlements')
    let trial = null
    let trialError = null
    try {
      trial = await resource(epoch, 'GET', '/api/v1/member/registration-trial')
    } catch (err) {
      trialError = err?.message || 'platform_request_failed'
    }
    const wallet = await resource(epoch, 'GET', '/api/v1/wallet')
    const grants = await resource(epoch, 'GET', '/api/v1/wallet/grants?limit=100')
    const usage = await resource(epoch, 'GET', usagePath)
    let platformStatus = null
    try {
      platformStatus = await resource(epoch, 'GET', '/api/v1/platform/status')
    } catch {}
    const benefits = await readBenefits(epoch)
    // 每日签到为可选能力：旧服务端 404 或异常时保持 null，不阻断其余快照刷新。
    let dailyAllowance = null
    try {
      dailyAllowance = projectDailyAllowance(await resource(epoch, 'GET', '/api/v1/member/daily-allowance'))
    } catch {}

    if (state.epoch !== epoch || state.refreshSequence !== sequence) {
      throw new Error('platform_account_changed')
    }
    const memberId = member?.member_id
    if (!safeId(memberId)) throw new Error('platform_response_invalid')
    if (!state.vault) throw new Error('platform_login_required')
    if (state.vault.member_id && state.vault.member_id !== memberId) {
      throw new Error('platform_account_changed')
    }
    state.vault.member_id = memberId
    if (Array.isArray(member.eligible_model_ids)) {
      state.vault.eligible_model_ids = member.eligible_model_ids.filter(v => typeof v === 'string' && v)
    }
    saveVault(state.vault)

    state.member = project(member, [
      'member_id', 'status', 'email_verified', 'email_masked', 'binding_required',
      'device_id', 'granted_scopes', 'server_time', 'eligible_model_ids',
      'plan_id', 'plan_display_name', 'plan_revision_id',
    ])
    state.entitlements = project(entitlements, [
      'plan_id', 'plan_display_name', 'plan_revision_id', 'entitlement_version',
      'effective_at', 'server_time', 'allowed_model_ids', 'max_concurrent_requests',
      'active_requests', 'rate_limit_rpm', 'max_output_tokens', 'daily_request_limit',
      'remaining_daily_requests', 'control_state',
    ])
    state.wallet = project(wallet, ['currency', 'units_per_cny', 'credits_per_cny', 'summary', 'as_of', 'simulated'])
    state.grants = project(grants, ['items', 'next_cursor', 'first_page_only'])
    state.usage = project(usage, ['from_date', 'to_date', 'timezone', 'as_of', 'days'])
    state.dailyAllowance = dailyAllowance
    state.benefits = benefits
    if (platformStatus) {
      state.platformStatus = project(platformStatus, [
        'local_only', 'fixture_mode', 'rewards_enabled', 'registration_rewards_enabled',
        'referral_rewards_enabled', 'real_upstream_enabled', 'paid_services_enabled', 'training_export_enabled',
      ])
    }
    if (trial) {
      state.trial = project(trial, ['status', 'label', 'amount_micro_cny', 'expires_at', 'simulated', 'reason_code'])
      state.error = null
    } else if (trialError) {
      state.error = trialError
    }
    state.updatedAt = new Date().toISOString()
    return snapshot()
  }

  async function claimDailyAllowance() {
    // 冷启动时先加载本机 Vault，再按绑定态校验，保证新建 runtime 可直接领取。
    if (!state.loaded) load(false)
    if (state.phase !== 'bound') throw new Error('platform_binding_required')
    const epoch = state.epoch
    // 领取请求携带一次性幂等键，网络重试或重复点击不会重复发放签到奖励。
    const receipt = await resource(epoch, 'POST', '/api/v1/member/daily-allowance/claim', '{}', randomId())
    let snap
    try {
      // 领取后立即刷新钱包、权益与签到状态。
      snap = await refreshSnapshot()
    } catch (err) {
      const code = err?.message || 'platform_request_failed'
      // 账号切换或凭据失效等不可恢复错误必须向上抛出；其余临时刷新故障用领取回执兜底。
      if (['platform_account_changed', 'platform_login_required', 'platform_reauthorization_required', 'invalid_token', 'platform_binding_required'].includes(code)) {
        throw err
      }
      const fallbackAllowance = projectDailyAllowance(receipt?.daily_allowance)
      if (fallbackAllowance) state.dailyAllowance = fallbackAllowance
      const available = receipt?.available_micro_cny
      if (typeof available === 'string' && /^[0-9]+$/.test(available) && state.wallet?.summary && typeof state.wallet.summary === 'object') {
        state.wallet.summary.available_micro_cny = available
      }
      // 兜底路径同样构建最新快照，让界面立即看到签到结果与余额。
      snap = snapshot()
    }
    return {
      claimed: receipt?.claimed !== false,
      grantId: receipt?.grant_id ?? null,
      amountMicroCny: receipt?.amount_micro_cny ?? null,
      expiresAt: receipt?.expires_at ?? null,
      availableMicroCny: receipt?.available_micro_cny ?? null,
      dailyAllowance: snap.dailyAllowance,
      snapshot: snap,
    }
  }

  async function validateMetadata() {
    let resp
    try {
      resp = await fetchImpl(`${origin}/.well-known/oauth-authorization-server`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      throw new Error('platform_offline')
    }
    if (!resp.ok) throw new Error('platform_oauth_metadata_invalid')
    let meta
    try {
      meta = await resp.json()
    } catch {
      throw new Error('platform_oauth_metadata_invalid')
    }
    const checks = [
      ['issuer', ''],
      ['authorization_endpoint', '/oauth/authorize'],
      ['token_endpoint', '/oauth/token'],
      ['revocation_endpoint', '/oauth/revoke'],
    ]
    for (const [field, suffix] of checks) {
      if (meta?.[field] !== `${origin}${suffix}`) {
        throw new Error('platform_oauth_metadata_invalid')
      }
    }
    const includes = [
      ['response_types_supported', 'code'],
      ['grant_types_supported', 'authorization_code'],
      ['grant_types_supported', 'refresh_token'],
      ['token_endpoint_auth_methods_supported', 'none'],
      ['revocation_endpoint_auth_methods_supported', 'none'],
      ['code_challenge_methods_supported', 'S256'],
      ['dpop_signing_alg_values_supported', 'ES256'],
    ]
    for (const [field, wanted] of includes) {
      if (!Array.isArray(meta?.[field]) || !meta[field].includes(wanted)) {
        throw new Error('platform_oauth_metadata_invalid')
      }
    }
    if (meta.authorization_response_iss_parameter_supported !== true) {
      throw new Error('platform_oauth_metadata_invalid')
    }
    if (meta.x_clawpanel_desktop_connect_v1 === true && meta.x_clawpanel_desktop_connection_endpoint === `${origin}/api/v1/desktop-connections`) {
      return 'one_connect'
    }
    if (!meta.x_clawpanel_desktop_connect_v1 && meta.x_clawpanel_desktop_connection_endpoint == null) {
      return 'legacy'
    }
    throw new Error('platform_oauth_metadata_invalid')
  }

  async function startLoopbackCallback(epoch, expectedState, deadlineMs) {
    closeCallbackServer()
    let settled = false
    let resolveCode
    let rejectCode
    const codePromise = new Promise((resolve, reject) => {
      resolveCode = resolve
      rejectCode = reject
    })

    const server = http.createServer((req, res) => {
      const addr = server.address()
      const expectedHost = `127.0.0.1:${addr?.port || 0}`
      const remoteIp = String(req.socket?.remoteAddress || '')
      const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1'
      if (!isLoopback) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      if (state.epoch !== epoch || Date.now() >= deadlineMs) {
        const page = buildCallbackPageResponse('rejected', prefersEnglish(req.headers['accept-language']))
        res.writeHead(page.statusCode, page.headers)
        res.end(page.body)
        if (!settled) {
          settled = true
          rejectCode(new Error(state.epoch !== epoch ? 'platform_account_changed' : 'platform_authorization_timeout'))
        }
        return
      }
      const result = validateCallbackRequest(req, expectedHost, origin, expectedState)
      const outcome = result.ok ? 'received' : (result.outcome || 'rejected')
      const page = buildCallbackPageResponse(outcome, prefersEnglish(req.headers['accept-language']))
      res.writeHead(page.statusCode, page.headers)
      res.end(page.body)
      if (!settled && (result.ok || result.error === 'platform_authorization_denied')) {
        settled = true
        if (result.ok) resolveCode(result.code)
        else rejectCode(new Error(result.error))
      }
    })

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    state.callbackServer = server
    activeServers.add(server)
    const { port } = server.address()
    const redirectUri = `http://127.0.0.1:${port}/oauth/callback`
    state.pendingCallback = {
      epoch,
      expectedState,
      expectedHost: `127.0.0.1:${port}`,
      redirectUri,
      resolveCode(code) {
        if (!settled) {
          settled = true
          state.pendingCallback = null
          resolveCode(code)
        }
      },
      rejectCode(err) {
        if (!settled) {
          settled = true
          state.pendingCallback = null
          rejectCode(err)
        }
      },
    }
    const timer = setTimeout(() => {
      activeTimers.delete(timer)
      if (!settled) {
        settled = true
        state.pendingCallback = null
        rejectCode(new Error('platform_authorization_timeout'))
      }
    }, Math.max(50, deadlineMs - Date.now()))
    timer.unref?.()
    activeTimers.add(timer)

    const waitForCode = async () => {
      try {
        return await codePromise
      } finally {
        clearTimeout(timer)
        activeTimers.delete(timer)
        state.pendingCallback = null
        if (state.callbackServer === server) closeCallbackServer()
        else {
          activeServers.delete(server)
          try { server.closeAllConnections?.() } catch {}
          try { server.close() } catch {}
        }
      }
    }
    return {
      redirectUri,
      waitForCode,
      abort(err) {
        clearTimeout(timer)
        activeTimers.delete(timer)
        state.pendingCallback = null
        if (!settled) {
          settled = true
          rejectCode(err instanceof Error ? err : new Error(String(err || 'platform_connection_cancelled')))
        }
        if (state.callbackServer === server) closeCallbackServer()
      },
    }
  }

  async function acceptCredential(epoch, cred) {
    return withMutex('refresh', async () => {
      const keyPair = vaultKeyPair()
      const meWire = await sendRequest({
        keyPair,
        token: cred.access_token,
        audience: PLATFORM_AUD,
        method: 'GET',
        reqPath: '/api/v1/member/me',
        challengeStatus: 401,
      })
      const me = parseJsonResponse(meWire)
      const memberId = me?.member_id
      if (!safeId(memberId)) throw new Error('platform_oauth_response_invalid')
      if (cred.device_id) {
        if (me.device_id !== cred.device_id || me.binding_required !== false || me.status !== 'active') {
          throw new Error('platform_oauth_response_invalid')
        }
      }
      assertCurrentEpoch(epoch)
      if (!state.vault) throw new Error('platform_key_unavailable')
      if (state.vault.member_id && state.vault.member_id !== memberId && state.vault.bound_device) {
        throw new Error('platform_installation_account_mismatch')
      }

      let revoked = false
      if (!cred.device_id && state.vault.bound_device) {
        const devicesWire = await sendRequest({
          keyPair,
          token: cred.access_token,
          audience: PLATFORM_AUD,
          method: 'GET',
          reqPath: '/api/v1/devices',
          challengeStatus: 401,
        })
        const devices = parseJsonResponse(devicesWire)
        const dev = (devices?.items || []).find(item => item.device_id === state.vault.bound_device)
        if (!dev || dev.jwk_thumbprint !== keyPair.thumb) throw new Error('platform_binding_response_invalid')
        if (dev.status === 'revoked') revoked = true
        else if (dev.status !== 'active') throw new Error('platform_binding_response_invalid')
      }

      assertCurrentEpoch(epoch)
      const old = state.vault.credential
      state.vault.member_id = memberId
      state.vault.credential = cred
      state.vault.refresh_pending = false
      if (Array.isArray(me.eligible_model_ids)) {
        state.vault.eligible_model_ids = me.eligible_model_ids.filter(v => typeof v === 'string' && v)
      }
      if (cred.device_id) state.vault.bound_device = cred.device_id
      else if (revoked) state.vault.bound_device = null
      if (old) enqueueRevocation(state.vault, old)
      saveVault(state.vault)

      state.phase = cred.device_id ? 'bound' : (state.vault.bound_device ? 'reauthorizing' : 'logged_in')
      if (state.phase === 'bound') state.authorizeUrl = null
      state.member = project(me, [
        'member_id', 'email_masked', 'device_id', 'binding_required',
        'eligible_model_ids', 'plan_id', 'plan_display_name',
      ])

      if (old) {
        try {
          await revokeCredential(keyPair, old)
          if (state.epoch === epoch && state.vault) {
            confirmRevocation(state.vault, old.session_id)
            saveVault(state.vault)
          }
        } catch {}
      }
    })
  }

  async function deletePendingConnection(pending) {
    if (!pending || !state.vault) return
    try {
      const keyPair = vaultKeyPair()
      await sendConnection(keyPair, 'DELETE', `/api/v1/desktop-connections/${pending.id}`, Buffer.from(''), pending.cancelKey)
    } catch {}
  }

  function fail(epoch, errCode) {
    if (state.epoch !== epoch) return
    const code = typeof errCode === 'string' ? errCode : (errCode?.message || 'platform_request_failed')
    state.error = code
    state.authorizeUrl = null
    if (code.startsWith('platform_storage') || code.startsWith('platform_journal') || code === 'platform_key_unavailable') {
      state.phase = 'storage_error'
    } else if (['authorizing', 'binding', 'reauthorizing'].includes(state.phase)) {
      if (state.vault?.credential) state.phase = state.vault.credential.device_id ? 'bound' : 'logged_in'
      else state.phase = 'guest'
    }
  }

  async function startOneConnect(epoch, deviceName, language) {
    if (state.pendingConnection) {
      const stale = state.pendingConnection
      state.pendingConnection = null
      await deletePendingConnection(stale)
    }
    assertCurrentEpoch(epoch)
    state.phase = 'authorizing'
    state.binding = null

    const keyPair = vaultKeyPair()
    const oauthState = randomId()
    const verifier = randomId()
    const challenge = sha256Base64Url(verifier)
    const startedMs = Date.now()
    const deadlineInit = startedMs + AUTH_TIMEOUT_MS
    const listener = await startLoopbackCallback(epoch, oauthState, deadlineInit)

    let created
    let connId
    try {
      const body = JSON.stringify({
        response_type: 'code',
        client_id: 'clawpanel-public',
        redirect_uri: listener.redirectUri,
        scope: BOUND_SCOPES,
        state: oauthState,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        dpop_jkt: keyPair.thumb,
        device_name: deviceName,
        instance_kind: 'desktop',
        platform: desktopPlatform(),
        public_jwk: keyPair.pubJwk,
      })
      const wire = await sendConnection(keyPair, 'POST', '/api/v1/desktop-connections', body, randomId())
      if (wire.status !== 201) {
        if (wire.status === 429 || wire.status === 503) captureRetryAfter(epoch, wire.headers)
        throw new Error(wire.error || 'platform_connection_response_invalid')
      }
      const cacheControl = wire.headers.get('cache-control') || ''
      if (!cacheControl.split(',').some(p => p.trim() === 'no-store')) {
        throw new Error('platform_connection_response_invalid')
      }
      created = parseJsonResponse(wire)
      connId = created?.connection_id
      if (typeof connId !== 'string' || connId.length !== 32 || !connId.startsWith('connect_') || !safeId(connId)) {
        throw new Error('platform_connection_response_invalid')
      }
    } catch (err) {
      listener.abort(err)
      throw err
    }

    const pending = { epoch, id: connId, cancelKey: randomId() }
    if (state.epoch !== epoch) {
      listener.abort(new Error('platform_account_changed'))
      await deletePendingConnection(pending)
      throw new Error('platform_account_changed')
    }
    state.pendingConnection = pending

    const nowSec = Math.floor(Date.now() / 1000)
    const expMs = Date.parse(created.expires_at)
    const interval = created.poll_interval_seconds
    if (
      created.status !== 'pending'
      || !Number.isFinite(expMs)
      || !Number.isSafeInteger(interval)
      || interval < 5
      || interval > 300
    ) {
      listener.abort(new Error('platform_connection_response_invalid'))
      state.pendingConnection = null
      await deletePendingConnection(pending)
      throw new Error('platform_connection_response_invalid')
    }
    const expSec = Math.floor(expMs / 1000)
    if (expSec <= nowSec - CLOCK_SKEW_SECS || expSec > nowSec + 300 + CLOCK_SKEW_SECS) {
      listener.abort(new Error('platform_clock_skew'))
      state.pendingConnection = null
      await deletePendingConnection(pending)
      throw new Error('platform_clock_skew')
    }

    const expectedUri = `${origin}/oauth/connect?connection_id=${connId}`
    if (created.browser_authorization_uri !== expectedUri) {
      listener.abort(new Error('platform_connection_response_invalid'))
      state.pendingConnection = null
      await deletePendingConnection(pending)
      throw new Error('platform_connection_response_invalid')
    }
    const browserUrl = new URL(expectedUri)
    if (language === 'zh' || language === 'en') browserUrl.searchParams.set('lang', language)
    const authorizeUrl = browserUrl.toString()

    state.connection = {
      connection_id: connId,
      status: created.status,
      expires_at: created.expires_at,
      poll_interval_seconds: interval,
    }
    state.authorizeUrl = authorizeUrl

    const windowSec = Math.min(305, Math.max(1, expSec - nowSec))
    const deadlineMs = Math.min(startedMs + AUTH_TIMEOUT_MS, Date.now() + (windowSec + CLOCK_SKEW_SECS) * 1000)

    if (typeof openBrowser === 'function') {
      try { await openBrowser(authorizeUrl) } catch {}
    }

    // Background completion task: wait for callback or poll rejection/expiration
    state.authTaskPromise = (async () => {
      let pollingActive = true
      let currentSleep = null
      const pollLoop = (async () => {
        while (pollingActive) {
          currentSleep = sleepCancelable(interval * 1000)
          await currentSleep.promise
          currentSleep = null
          if (!pollingActive || state.epoch !== epoch) return
          if (Date.now() >= deadlineMs) throw new Error('platform_authorization_timeout')
          const wire = await sendConnection(keyPair, 'GET', `/api/v1/desktop-connections/${connId}`)
          if (wire.status !== 200) {
            if (wire.status === 429 || wire.status === 503) captureRetryAfter(epoch, wire.headers)
            throw new Error(wire.error || 'platform_connection_response_invalid')
          }
          const cacheControl = wire.headers.get('cache-control') || ''
          if (!cacheControl.split(',').some(p => p.trim() === 'no-store')) {
            throw new Error('platform_connection_response_invalid')
          }
          const val = parseJsonResponse(wire)
          if (val.connection_id !== connId || Math.floor(Date.parse(val.expires_at) / 1000) !== expSec) {
            throw new Error('platform_connection_response_invalid')
          }
          if (!['pending', 'approved', 'redeemed', 'rejected', 'cancelled', 'expired'].includes(val.status)) {
            throw new Error('platform_connection_response_invalid')
          }
          if (state.epoch !== epoch) return
          state.connection = {
            connection_id: val.connection_id,
            status: val.status,
            expires_at: val.expires_at,
            poll_interval_seconds: interval,
          }
          if (val.status === 'rejected') throw new Error('platform_authorization_denied')
          if (val.status === 'cancelled') throw new Error('platform_connection_cancelled')
          if (val.status === 'expired') throw new Error('platform_authorization_timeout')
        }
      })()
      // Avoid unhandled rejection if callback resolves first
      pollLoop.catch(() => {})

      try {
        const code = await Promise.race([
          listener.waitForCode(),
          pollLoop.then(() => { throw new Error('platform_connection_response_invalid') }),
        ])
        pollingActive = false
        currentSleep?.cancel()
        assertCurrentEpoch(epoch)
        if (Date.now() >= deadlineMs) throw new Error('platform_authorization_timeout')

        const tokenBody = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'clawpanel-public',
          code,
          redirect_uri: listener.redirectUri,
          code_verifier: verifier,
        }).toString()
        const tokenWire = await sendRequest({
          keyPair,
          token: null,
          audience: PLATFORM_AUD,
          method: 'POST',
          reqPath: '/oauth/token',
          body: tokenBody,
          contentType: 'application/x-www-form-urlencoded',
          challengeStatus: 400,
        })
        const cc = tokenWire.headers.get('cache-control') || ''
        const pragma = tokenWire.headers.get('pragma') || ''
        if (!tokenWire.error && (!cc.split(',').some(p => p.trim() === 'no-store') || pragma.toLowerCase() !== 'no-cache')) {
          throw new Error('platform_oauth_response_invalid')
        }
        const tokenJson = parseJsonResponse(tokenWire)
        const deviceId = tokenJson?.device_id
        if (!safeId(deviceId)) throw new Error('platform_oauth_response_invalid')
        const granted = typeof tokenJson?.scope === 'string' ? tokenJson.scope.split(/\s+/).filter(Boolean) : []
        const allowedSet = new Set(BOUND_SCOPES.split(/\s+/))
        if (!granted.length || granted.some(s => !allowedSet.has(s)) || new Set(granted).size !== granted.length) {
          throw new Error('platform_oauth_response_invalid')
        }
        const nextCred = validateCredentialResponse(tokenJson, deviceId)
        try {
          await acceptCredential(epoch, nextCred)
        } catch (err) {
          await revokeCredential(keyPair, nextCred).catch(() => {})
          throw err
        }
        assertCurrentEpoch(epoch)
        if (state.connection) state.connection.status = 'redeemed'
        state.authorizeUrl = null
        await refreshSnapshot()
      } catch (err) {
        pollingActive = false
        currentSleep?.cancel()
        listener.abort(err)
        if (state.pendingConnection?.epoch === epoch) {
          const p = state.pendingConnection
          state.pendingConnection = null
          await deletePendingConnection(p)
        }
        fail(epoch, err)
      } finally {
        if (state.pendingConnection?.epoch === epoch) state.pendingConnection = null
      }
    })()

    return snapshot()
  }

  async function startLegacyPkce(epoch, deviceId = null) {
    const keyPair = vaultKeyPair()
    const oauthState = randomId()
    const verifier = randomId()
    const challenge = sha256Base64Url(verifier)
    const deadlineMs = Date.now() + AUTH_TIMEOUT_MS
    const listener = await startLoopbackCallback(epoch, oauthState, deadlineMs)

    const authUrl = new URL(`${origin}/oauth/authorize`)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', 'clawpanel-public')
    authUrl.searchParams.set('redirect_uri', listener.redirectUri)
    authUrl.searchParams.set('scope', deviceId ? BOUND_SCOPES : INITIAL_SCOPES)
    authUrl.searchParams.set('state', oauthState)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('dpop_jkt', keyPair.thumb)
    if (deviceId) authUrl.searchParams.set('device_id', deviceId)

    const authorizeUrl = authUrl.toString()
    state.authorizeUrl = authorizeUrl
    if (typeof openBrowser === 'function') {
      try { await openBrowser(authorizeUrl) } catch {}
    }

    const completePromise = (async () => {
      const code = await listener.waitForCode()
      assertCurrentEpoch(epoch)
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'clawpanel-public',
        code,
        redirect_uri: listener.redirectUri,
        code_verifier: verifier,
      }).toString()
      const wire = await sendRequest({
        keyPair,
        token: null,
        audience: PLATFORM_AUD,
        method: 'POST',
        reqPath: '/oauth/token',
        body: tokenBody,
        contentType: 'application/x-www-form-urlencoded',
        challengeStatus: 400,
      })
      const cc = wire.headers.get('cache-control') || ''
      if (!wire.error && !cc.includes('no-store')) {
        throw new Error('platform_oauth_response_invalid')
      }
      const tokenJson = parseJsonResponse(wire)
      return validateCredentialResponse(tokenJson, deviceId)
    })()

    return { authorizeUrl, completePromise, abort: err => listener.abort(err) }
  }

  async function beginLogin(deviceNameArg, languageArg) {
    load(true)
    await retryPendingRevocations()
    const defaultName = `ClawPanel Web (${desktopPlatform()})`
    const deviceName = String(deviceNameArg || defaultName).trim()
    if (!deviceName || deviceName.length > 80) throw new Error('invalid_device_name')
    const language = languageArg === 'zh' || languageArg === 'en' ? languageArg : null

    const alreadyBound = await withMutex('refresh', async () => {
      return Boolean(state.vault?.credential?.device_id)
    })
    if (alreadyBound) {
      return refreshSnapshot()
    }

    if (['authorizing', 'binding', 'reauthorizing'].includes(state.phase)) {
      throw new Error('platform_authorization_in_progress')
    }

    const epoch = await withMutex('refresh', async () => {
      state.epoch += 1
      state.error = null
      state.connection = null
      state.authorizeUrl = null
      state.vault.epoch = state.epoch
      saveVault(state.vault)
      state.phase = state.vault.bound_device ? 'reauthorizing' : 'authorizing'
      return state.epoch
    })

    try {
      const capability = await validateMetadata()
      if (capability === 'one_connect') {
        return await startOneConnect(epoch, deviceName, language)
      }
      const hasInitial = Boolean(state.vault?.credential)
      if (!hasInitial) {
        const step1 = await startLegacyPkce(epoch, null)
        void (async () => {
          try {
            const cred1 = await step1.completePromise
            await acceptCredential(epoch, cred1)
            const activeDevice = state.vault?.bound_device
            if (activeDevice) {
              const step2 = await startLegacyPkce(epoch, activeDevice)
              const cred2 = await step2.completePromise
              await acceptCredential(epoch, cred2)
            }
            await refreshSnapshot()
          } catch (err) {
            fail(epoch, err)
          }
        })()
        return snapshot()
      }
      const activeDevice = state.vault?.bound_device
      if (activeDevice) {
        const step2 = await startLegacyPkce(epoch, activeDevice)
        void (async () => {
          try {
            const cred2 = await step2.completePromise
            await acceptCredential(epoch, cred2)
            await refreshSnapshot()
          } catch (err) {
            fail(epoch, err)
          }
        })()
        return snapshot()
      }
      return await refreshSnapshot()
    } catch (err) {
      fail(epoch, err)
      throw err
    }
  }

  async function beginBinding(deviceNameArg, languageArg) {
    load(false)
    const deviceName = String(deviceNameArg || `ClawPanel Web (${desktopPlatform()})`).trim()
    if (!deviceName || deviceName.length > 80) throw new Error('invalid_device_name')
    const language = languageArg === 'zh' || languageArg === 'en' ? languageArg : null

    if (state.phase !== 'logged_in') throw new Error('platform_binding_not_ready')
    const epoch = await withMutex('refresh', async () => {
      state.epoch += 1
      state.vault.epoch = state.epoch
      saveVault(state.vault)
      state.connection = null
      state.authorizeUrl = null
      state.phase = 'binding'
      state.error = null
      return state.epoch
    })

    try {
      const capability = await validateMetadata()
      if (capability === 'one_connect') {
        return await startOneConnect(epoch, deviceName, language)
      }
      const existingDevice = state.vault?.bound_device
      if (existingDevice) {
        state.phase = 'reauthorizing'
        const step = await startLegacyPkce(epoch, existingDevice)
        void (async () => {
          try {
            const cred = await step.completePromise
            await acceptCredential(epoch, cred)
            await refreshSnapshot()
          } catch (err) {
            fail(epoch, err)
          }
        })()
        return snapshot()
      }

      const keyPair = vaultKeyPair()
      const intentBody = JSON.stringify({
        device_name: deviceName,
        instance_kind: 'desktop',
        platform: desktopPlatform(),
        public_jwk: keyPair.pubJwk,
      })
      const intent = await resource(epoch, 'POST', '/api/v1/devices/binding-intents', intentBody, randomId())
      const id = intent?.intent_id
      if (!safeId(id)) throw new Error('platform_binding_response_invalid')
      const expectedUri = `${origin}/member?binding_intent=${id}`
      if (intent.verification_uri !== expectedUri || intent.jwk_thumbprint !== keyPair.thumb) {
        throw new Error('platform_binding_response_invalid')
      }
      state.binding = project(intent, [
        'intent_id', 'status', 'display_code', 'expires_at', 'poll_interval_seconds',
        'jwk_thumbprint', 'device_name', 'platform', 'instance_kind', 'device_id',
      ])
      state.authorizeUrl = expectedUri
      if (typeof openBrowser === 'function') {
        try { await openBrowser(expectedUri) } catch {}
      }

      const expiresTs = Date.parse(intent.expires_at)
      if (!Number.isFinite(expiresTs)) throw new Error('platform_binding_response_invalid')

      void (async () => {
        let interval = Math.min(300, Math.max(1, Number(intent.poll_interval_seconds) || 5))
        try {
        while (true) {
          const pollWait = sleepCancelable(interval * 1000)
          await pollWait.promise
          assertCurrentEpoch(epoch)
            if (Date.now() >= expiresTs) throw new Error('binding_intent_expired')
            let polled
            try {
              polled = await resource(epoch, 'GET', `/api/v1/devices/binding-intents/${id}`)
            } catch (err) {
              if (err?.message === 'binding_poll_too_fast') {
                interval = 10
                continue
              }
              throw err
            }
            state.binding = project(polled, [
              'intent_id', 'status', 'display_code', 'expires_at', 'poll_interval_seconds',
              'jwk_thumbprint', 'device_name', 'platform', 'instance_kind', 'device_id',
            ])
            if (polled.status === 'pending') continue
            if (polled.status === 'rejected') throw new Error('platform_binding_rejected')
            if (polled.status === 'expired') throw new Error('binding_intent_expired')
            if (polled.status === 'approved') {
              const devId = polled.device_id
              if (!safeId(devId)) throw new Error('platform_binding_response_invalid')
              assertCurrentEpoch(epoch)
              state.vault.bound_device = devId
              saveVault(state.vault)
              state.phase = 'reauthorizing'
              const step = await startLegacyPkce(epoch, devId)
              const cred = await step.completePromise
              await acceptCredential(epoch, cred)
              await refreshSnapshot()
              return
            }
            throw new Error('platform_binding_response_invalid')
          }
        } catch (err) {
          fail(epoch, err)
        }
      })()

      return snapshot()
    } catch (err) {
      fail(epoch, err)
      throw err
    }
  }

  async function cancelLogin() {
    closeCallbackServer()
    const pending = await withMutex('refresh', async () => {
      state.epoch += 1
      const phase = state.vault?.credential
        ? (state.vault.credential.device_id ? 'bound' : 'logged_in')
        : 'guest'
      if (state.vault) {
        state.vault.epoch = state.epoch
        saveVault(state.vault)
      }
      state.phase = phase
      state.error = null
      state.authorizeUrl = null
      if (state.connection) state.connection.status = 'cancelled'
      const p = state.pendingConnection
      state.pendingConnection = null
      return p
    })
    if (pending) await deletePendingConnection(pending)
    return snapshot()
  }

  async function logout(localOnly = false, unbind = false) {
    closeCallbackServer()
    if (!state.loaded) load(false)
    if (!state.vault) throw new Error('platform_login_required')

    state.epoch += 1
    const epoch = state.epoch
    const keyPair = vaultKeyPair()
    const old = state.vault.credential
    const device = state.vault.bound_device
    state.vault.credential = null
    state.vault.refresh_pending = false
    if (old) enqueueRevocation(state.vault, old)
    state.vault.epoch = epoch
    saveVault(state.vault)

    state.phase = 'guest'
    state.modelSession = null
    state.member = null
    state.entitlements = null
    state.trial = null
    state.wallet = null
    state.dailyAllowance = null
    state.grants = null
    state.usage = null
    state.models = null
    state.binding = null
    state.connection = null
    state.authorizeUrl = null
    state.benefits = null
    state.updatedAt = null
    state.error = null
    const pending = state.pendingConnection
    state.pendingConnection = null
    if (pending) await deletePendingConnection(pending)

    if (old) {
      let revokeErr = null
      if (localOnly) {
        revokeErr = new Error('platform_revocation_pending')
      } else if (unbind) {
        if (!device) throw new Error('platform_binding_required')
        const wire = await sendRequest({
          keyPair,
          token: old.access_token,
          audience: PLATFORM_AUD,
          method: 'DELETE',
          reqPath: `/api/v1/devices/${device}`,
          body: '{}',
          contentType: 'application/json',
          businessKey: randomId(),
          challengeStatus: 401,
        }).catch(err => ({ error: err?.message || 'platform_revocation_pending' }))
        if (wire.error) revokeErr = new Error(wire.error)
      } else {
        try {
          await revokeCredential(keyPair, old)
        } catch (err) {
          revokeErr = err
        }
      }
      if (state.epoch === epoch) {
        if (!revokeErr && state.vault) {
          confirmRevocation(state.vault, old.session_id)
          if (unbind) {
            state.vault.bound_device = null
            state.vault.member_id = null
            state.vault.eligible_model_ids = []
          }
          saveVault(state.vault)
          state.error = null
        } else if (!localOnly) {
          state.error = 'platform_revocation_pending'
        }
      }
    }
    return snapshot()
  }

  async function getModelCredential(epoch, wanted = null, runtimeName = 'openclaw') {
    return withMutex('model', async () => {
      assertCurrentEpoch(epoch)
      if (state.phase !== 'bound') throw new Error('platform_binding_required')
      const nowSec = Math.floor(Date.now() / 1000)
      if (state.vault && Number(state.vault.retry_after_until) > nowSec) {
        throw new Error('rate_limited')
      }
      if (
        state.modelSession
        && state.modelSession.epoch === epoch
        && state.modelSession.expires_at > nowSec + 10
        && (!wanted || state.modelSession.models.includes(wanted))
      ) {
        return state.modelSession
      }
      if (!state.vault) throw new Error('platform_login_required')
      if (Number(state.vault.model_issue_pending_until) > nowSec) {
        throw new Error('model_session_issuance_unknown')
      }
      const deviceId = state.vault.credential?.device_id
      if (!deviceId) throw new Error('platform_binding_required')
      let candidates = Array.isArray(state.member?.eligible_model_ids)
        ? state.member.eligible_model_ids.filter(v => typeof v === 'string' && v)
        : []
      if (!candidates.length && Array.isArray(state.vault?.eligible_model_ids)) {
        candidates = state.vault.eligible_model_ids.filter(v => typeof v === 'string' && v)
      }
      if (!candidates.length && Array.isArray(state.models?.data)) {
        candidates = state.models.data.map(m => m?.id).filter(Boolean)
      }
      if (wanted) {
        if (candidates.length && !candidates.includes(wanted)) {
          throw new Error('model_not_allowed')
        }
        candidates = [wanted, ...candidates.filter(id => id !== wanted)]
      }
      candidates = candidates.slice(0, 8)
      if (!candidates.length) throw new Error('official_models_unavailable')

      state.vault.model_issue_pending_until = nowSec + 300
      saveVault(state.vault)

      let val
      try {
        val = await resource(
          epoch,
          'POST',
          '/api/v1/model-sessions',
          JSON.stringify({ device_id: deviceId, requested_model_ids: candidates, runtime: runtimeName }),
          randomId()
        )
      } catch (err) {
        const msg = err?.message || ''
        if ([
          'insufficient_credit', 'model_not_allowed', 'model_session_limit',
          'entitlements_unavailable', 'account_restricted', 'budget_unavailable', 'upstream_disabled',
        ].includes(msg)) {
          if (state.epoch === epoch && state.vault) {
            state.vault.model_issue_pending_until = 0
            saveVault(state.vault)
          }
        }
        throw err
      }

      if (
        val?.token_type !== 'DPoP'
        || val?.audience !== MODEL_AUD
        || val?.expires_in !== 300
        || val?.gateway_base_url !== origin
        || val?.device_id !== deviceId
        || !Array.isArray(val?.allowed_model_ids)
        || typeof val?.access_token !== 'string'
        || !val.access_token
      ) {
        throw new Error('platform_model_session_invalid')
      }
      if (val.allowed_model_ids.some(id => !candidates.includes(id))) {
        throw new Error('platform_model_session_invalid')
      }
      const session = {
        token: val.access_token,
        expires_at: nowSec + 300,
        models: val.allowed_model_ids,
        epoch,
      }
      assertCurrentEpoch(epoch)
      if (state.vault) {
        state.vault.model_issue_pending_until = 0
        saveVault(state.vault)
      }
      state.modelSession = session
      return session
    })
  }

  async function fetchModels(modelId = null, runtimeName = 'assistant') {
    if (!state.loaded) load(false)
    const epoch = state.epoch
    const session = await getModelCredential(epoch, modelId || null, runtimeName)
    const keyPair = vaultKeyPair()
    const wire = await sendRequest({
      keyPair,
      token: session.token,
      audience: MODEL_AUD,
      method: 'GET',
      reqPath: '/v1/models',
      challengeStatus: 401,
    })
    const val = parseJsonResponse(wire)
    if (!Array.isArray(val?.data)) throw new Error('platform_response_invalid')
    const models = val.data.map(m => project(m, [
      'id', 'object', 'owned_by', 'display_name', 'capabilities',
      'context_tokens', 'default_output_tokens', 'max_output_tokens', 'price',
    ]))
    assertCurrentEpoch(epoch)
    state.models = { data: models }
    return state.models
  }

  async function dispatchOfficialChat(payloadObj, { runtime: runtimeName = 'openclaw', signal = null, fetchFn = null } = {}) {
    if (!state.loaded) load(false)
    if (state.phase !== 'bound') throw new Error('platform_binding_required')
    const epoch = state.epoch
    if (!state.member && !(state.vault?.eligible_model_ids?.length)) {
      try { await refreshSnapshot() } catch {}
    }
    const model = String(payloadObj?.model || '').trim()
      || state.member?.eligible_model_ids?.[0]
      || state.vault?.eligible_model_ids?.[0]
      || ''
    if (!model) throw new Error('official_models_unavailable')
    // 冷启动时模型目录为空，先尽力拉取一次以缓存 max_output_tokens 与工具能力，失败不阻断对话
    if (!Array.isArray(state.models?.data) || state.models.data.length === 0) {
      try {
        await fetchModels(model, runtimeName)
      } catch {}
    }
    const bodyObj = sanitizeOfficialChatBody({ ...payloadObj, model }, state.models?.data || [])
    const session = await getModelCredential(epoch, model, runtimeName)
    const keyPair = vaultKeyPair()
    const wire = await sendRequest({
      keyPair,
      token: session.token,
      audience: MODEL_AUD,
      method: 'POST',
      reqPath: '/v1/chat/completions',
      body: JSON.stringify(bodyObj),
      contentType: 'application/json',
      businessKey: randomId(),
      challengeStatus: 401,
      signal,
      streamResponse: true,
      fetchFn,
    })
    if (wire.status === 429) captureRetryAfter(epoch, wire.headers)
    if (wire.response) return wire.response
    const msg = wire.error || 'platform_request_failed'
    if (wire.status === 401 && msg === 'invalid_token') {
      state.modelSession = null
    }
    return new Response(JSON.stringify({ error: { code: msg, message: msg } }), {
      status: wire.status || 502,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  async function fetchPublicBenefits() {
    try {
      const resp = await fetchImpl(`${origin}/api/v1/registration-offer`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(2500),
      })
      if (!resp.ok) return { registrationOffer: normalizeRegistrationOffer(null) }
      const raw = await resp.json()
      return { registrationOffer: normalizeRegistrationOffer(raw) }
    } catch {
      return { registrationOffer: normalizeRegistrationOffer(null) }
    }
  }

  function getOfficialRouterProvider() {
    if (!state.loaded) {
      try { load(false) } catch {}
    }
    if (state.phase !== 'bound' || !state.vault?.credential?.device_id) return null
    const catalog = Array.isArray(state.models?.data) ? state.models.data : []
    const eligibleIds = Array.isArray(state.member?.eligible_model_ids)
      ? state.member.eligible_model_ids
      : (Array.isArray(state.vault?.eligible_model_ids) ? state.vault.eligible_model_ids : [])
    const byId = new Map()
    for (const m of catalog) {
      if (m?.id) byId.set(m.id, { id: m.id, ...(m.display_name ? { name: m.display_name } : {}) })
    }
    for (const id of eligibleIds) {
      if (id && !byId.has(id)) byId.set(id, { id })
    }
    const models = Array.from(byId.values())
    return {
      id: 'clawpanel-official',
      name: 'ClawPanel 官方通道',
      presetKey: 'clawpanel-official',
      protocol: 'openai-completions',
      baseUrl: `${origin}/v1`,
      authMode: 'platform_dpop',
      apiKey: '',
      apiKeyRef: null,
      providerConfig: {},
      models,
      defaultModel: models[0]?.id || '',
      priority: 0,
      enabled: true,
      credentialVersion: 0,
      costMultiplier: 1.0,
      _platformWeb: runtime,
    }
  }

  async function restore() {
    load(false)
    await retryPendingRevocations()
    if (state.vault?.credential) {
      try {
        return await refreshSnapshot()
      } catch (err) {
        fail(state.epoch, err)
        return snapshot()
      }
    }
    if (state.phase === 'guest') state.error = null
    return snapshot()
  }

  async function readInvitationPoster() {
    if (!state.loaded) load(false)
    if (!state.vault?.credential) throw new Error('platform_login_required')
    const memberId = state.member?.member_id || state.vault?.member_id
    if (!memberId) throw new Error('platform_login_required')
    const epoch = state.epoch
    let view = unavailablePosterView()
    let qrBytes = null
    try {
      const rawView = await resource(epoch, 'GET', '/api/v1/member/invitation-poster')
      const projected = projectPosterView(rawView, origin)
      if (!projected) throw new Error('platform_poster_unavailable')
      view = projected
      if (view.available) {
        const { keyPair, credential } = await refreshPlatformToken(epoch)
        const wireQr = await sendRequest({
          keyPair,
          token: credential.access_token,
          audience: PLATFORM_AUD,
          method: 'GET',
          reqPath: '/api/v1/member/invitation-poster/qr.png',
          streamResponse: true,
          challengeStatus: 401,
        })
        if (wireQr.status !== 200 || !wireQr.response) {
          throw new Error(wireQr.error || 'platform_poster_unavailable')
        }
        const ct = String(wireQr.headers.get('content-type') || '').split(';')[0].trim()
        if (ct !== 'image/png') throw new Error('platform_poster_unavailable')
        const ab = await wireQr.response.arrayBuffer()
        if (ab.byteLength > 1024 * 1024) throw new Error('platform_poster_unavailable')
        const buf = Buffer.from(ab)
        if (!isValidPngBytes(buf, 512, 512, 1024 * 1024)) throw new Error('platform_poster_unavailable')
        qrBytes = buf
      }
    } catch (err) {
      const msg = err?.message || ''
      if (['invalid_token', 'insufficient_scope', 'platform_account_changed', 'platform_login_required', 'platform_reauthorization_required', 'platform_key_unavailable'].includes(msg) || msg.startsWith('platform_storage')) {
        throw err
      }
      view = unavailablePosterView()
      qrBytes = null
    }
    const normalized = { ...view }
    delete normalized.server_time
    const qrDigest = qrBytes ? crypto.createHash('sha256').update(qrBytes).digest('base64url') : null
    const revision = crypto.createHash('sha256')
      .update(JSON.stringify({ epoch, member: memberId, view: normalized, qr: qrDigest }), 'utf8')
      .digest('base64url')
    return {
      epoch,
      memberId,
      origin,
      revision,
      view,
      qrDataUrl: qrBytes ? `data:image/png;base64,${qrBytes.toString('base64')}` : null,
    }
  }

  async function saveInvitationPoster(args = {}) {
    if (!state.loaded) load(false)
    const epoch = args?.epoch
    const member = args?.memberId
    const revision = args?.revision
    const template = args?.template
    const language = args?.language
    const encoded = args?.pngBase64
    if (!Number.isSafeInteger(epoch) || typeof member !== 'string' || !member) throw new Error('invalid_platform_arguments')
    if (typeof revision !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(revision)) throw new Error('invalid_platform_arguments')
    if (!['warm', 'dark', 'paper'].includes(template) || !['zh', 'en'].includes(language)) throw new Error('invalid_platform_arguments')
    const maxB64Len = Math.ceil((8 * 1024 * 1024) / 3) * 4
    if (typeof encoded !== 'string' || !encoded || encoded.length > maxB64Len) throw new Error('platform_poster_png_invalid')
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded || !isValidPngBytes(bytes, 1080, 1440, 8 * 1024 * 1024)) {
      throw new Error('platform_poster_png_invalid')
    }
    const fresh = await readInvitationPoster()
    if (fresh.epoch !== epoch || fresh.memberId !== member) throw new Error('platform_account_changed')
    if (fresh.revision !== revision) return { status: 'updated', poster: fresh }
    if (fresh.view?.available !== true) throw new Error('platform_poster_unavailable')

    const customSave = process.env.CLAWPANEL_PLATFORM_POSTER_SAVE_DIR
    const { baseDir } = vaultPaths()
    const targetDir = customSave
      ? assertSafeDirectory(customSave, baseDir)
      : assertSafeDirectory(path.join(os.homedir(), 'Downloads', 'ClawPanel', 'Invitations'), os.homedir())
    const realBaseDir = fs.realpathSync(path.resolve(baseDir))
    if (customSave && !path.resolve(targetDir).startsWith(realBaseDir + path.sep)) {
      throw new Error('platform_poster_save_unavailable')
    }
    if (state.epoch !== epoch || (state.member?.member_id || state.vault?.member_id) !== member || !state.vault?.credential) {
      throw new Error('platform_account_changed')
    }
    const filePath = path.join(targetDir, `ClawPanel-invitation-${template}-${language}-${randomId()}.png`)
    try {
      fs.writeFileSync(filePath, bytes, { mode: 0o600, flag: 'wx' })
    } catch {
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath) } catch {}
      throw new Error('platform_poster_save_unavailable')
    }
    return { status: 'saved', path: filePath }
  }

  function clearOutstanding(epoch, opId) {
    if (state.epoch !== epoch || !state.vault) return
    const nextOp = state.operations.find(op => op.operationId !== opId && !['settled', 'released'].includes(op.state))
    if (state.vault.outstanding_operation === opId) {
      state.vault.outstanding_operation = nextOp ? nextOp.operationId : null
      saveVault(state.vault)
    }
  }

  function markOperation(epoch, opId, { requestId, opState, replyComplete, admissionRejected } = {}) {
    if (state.epoch !== epoch) throw new Error('platform_account_changed')
    const op = state.operations.find(o => o.operationId === opId)
    if (!op) return
    if (requestId !== undefined && requestId !== null) op.requestId = requestId
    if (opState !== undefined && opState !== null) op.state = opState
    if (replyComplete !== undefined && replyComplete !== null) op.replyComplete = Boolean(replyComplete)
    if (admissionRejected !== undefined && admissionRejected !== null) op.admissionRejected = Boolean(admissionRejected)
    saveJournal(state.operations)
  }

  async function executeModelOperation(epoch, opId) {
    const op = state.operations.find(o => o.operationId === opId)
    if (!op) return
    try {
      const bodyObj = JSON.parse(op.bodyJson)
      const session = await getModelCredential(epoch, bodyObj.model, op.runtime || 'assistant')
      const keyPair = vaultKeyPair()
      const wire = await sendRequest({
        keyPair,
        token: session.token,
        audience: MODEL_AUD,
        method: 'POST',
        reqPath: '/v1/chat/completions',
        body: op.bodyJson,
        contentType: 'application/json',
        businessKey: opId,
        challengeStatus: 401,
        streamResponse: true,
      })
      if (wire.status === 429) captureRetryAfter(epoch, wire.headers)
      const headerReqId = wire.headers?.get?.('x-model-request-id')
      let reqId = headerReqId && safeId(headerReqId) ? headerReqId : null
      if (!reqId) {
        const loc = wire.headers?.get?.('location')
        if (loc) {
          try {
            const locUrl = new URL(loc, origin)
            if (locUrl.origin === origin && locUrl.pathname.startsWith('/api/v1/model-requests/')) {
              const cand = locUrl.pathname.slice('/api/v1/model-requests/'.length)
              if (safeId(cand)) reqId = cand
            }
          } catch {}
        }
      }
      if (reqId) {
        markOperation(epoch, opId, { requestId: reqId, opState: 'dispatching' })
      }
      const hasRef = Boolean(wire.headers?.get?.('x-model-request-id') || wire.headers?.get?.('location'))
      if (wire.error) {
        const rejected = !hasRef && wire.status >= 400 && wire.status < 500
        if (rejected) {
          markOperation(epoch, opId, { opState: 'released', replyComplete: false, admissionRejected: true })
          clearOutstanding(epoch, opId)
        } else {
          markOperation(epoch, opId, { opState: 'unknown', replyComplete: false })
        }
        return
      }
      if (wire.response) {
        if (bodyObj.stream) {
          await wire.response.text().catch(() => '')
          markOperation(epoch, opId, { opState: 'settled', replyComplete: true })
          clearOutstanding(epoch, opId)
        } else {
          const text = await wire.response.text()
          const parsed = JSON.parse(text)
          if (Array.isArray(parsed?.choices) && parsed?.usage && typeof parsed.usage === 'object') {
            markOperation(epoch, opId, { opState: 'settled', replyComplete: true })
            clearOutstanding(epoch, opId)
          } else {
            markOperation(epoch, opId, { opState: 'unknown', replyComplete: false })
          }
        }
      }
    } catch {
      const existing = state.operations.find(o => o.operationId === opId)
      if (existing && !['settled', 'released'].includes(existing.state)) {
        try { markOperation(epoch, opId, { opState: 'unknown', replyComplete: false }) } catch {}
      }
    }
  }

  async function sendModelOperation(args = {}) {
    if (!state.loaded) load(false)
    const id = args?.operationId
    if (!safeId(id)) throw new Error('invalid_operation_id')
    const body = args?.body
    validateModelRequestBody(body, false)
    const rawJson = JSON.stringify(body)
    if (Buffer.byteLength(rawJson, 'utf8') > 1024 * 1024) throw new Error('official_request_too_large')
    const bodyHash = crypto.createHash('sha256').update(rawJson, 'utf8').digest('hex')

    const epoch = await withMutex('refresh', async () => {
      if (state.phase !== 'bound') throw new Error('platform_binding_required')
      const memberId = state.vault?.member_id || state.member?.member_id
      if (!memberId) throw new Error('platform_login_required')

      const old = state.operations.find(op => op.operationId === id)
      if (old) {
        if (old.memberId !== memberId || old.bodyHash !== bodyHash || (old.runtime || 'assistant') !== 'assistant') {
          throw new Error('idempotency_conflict')
        }
        return {
          replay: {
            epoch: state.epoch,
            operationId: id,
            accepted: false,
            requestId: old.requestId || null,
            state: old.state,
            replyComplete: Boolean(old.replyComplete),
            recoveryRequired: true,
          },
        }
      }
      if (state.operations.some(op => op.memberId === memberId && !['settled', 'released'].includes(op.state))) {
        throw new Error('official_request_recovery_required')
      }
      if (state.platformStatus?.fixture_mode === false && state.platformStatus?.real_upstream_enabled === false) {
        throw new Error('upstream_disabled')
      }
      if (state.operations.length >= 96) {
        let remove = state.operations.length - 64
        state.operations = state.operations.filter(op => {
          if (remove > 0 && ['settled', 'released'].includes(op.state)) {
            remove -= 1
            return false
          }
          return true
        })
      }
      if (state.operations.length >= 128) throw new Error('platform_journal_limit')

      state.vault.outstanding_operation = id
      saveVault(state.vault)
      state.operations.push({
        operationId: id,
        memberId,
        epoch: state.epoch,
        bodyHash,
        requestId: null,
        state: 'preparing',
        replyComplete: false,
        cancellationRequested: false,
        cancelKey: randomId(),
        runtime: 'assistant',
        admissionRejected: false,
        bodyJson: rawJson,
      })
      saveJournal(state.operations)
      return { epoch: state.epoch }
    })

    if (epoch.replay) return epoch.replay
    void executeModelOperation(epoch.epoch, id)
    return { epoch: epoch.epoch, operationId: id, accepted: true }
  }

  async function controlModelOperation(operationId, cancel = false) {
    if (!state.loaded) load(false)
    if (!safeId(operationId)) throw new Error('invalid_operation_id')
    const memberId = state.vault?.member_id || state.member?.member_id
    if (!memberId) throw new Error('platform_login_required')
    const epoch = state.epoch
    const op = state.operations.find(o => o.operationId === operationId && o.memberId === memberId)
    if (!op) throw new Error('platform_request_not_found')
    if (cancel) {
      op.cancellationRequested = true
      saveJournal(state.operations)
    }
    if (!op.requestId) throw new Error('official_request_id_unknown')
    const reqPath = `/api/v1/model-requests/${op.requestId}${cancel ? '/cancel' : ''}`
    let value
    try {
      value = await resource(
        epoch,
        cancel ? 'POST' : 'GET',
        reqPath,
        cancel ? JSON.stringify({ reason: 'user_cancelled' }) : null,
        cancel ? op.cancelKey : null
      )
    } catch (err) {
      if (op.admissionRejected && err?.message === 'not_found') {
        throw new Error('official_request_not_created')
      }
      throw err
    }
    if (value?.request_id !== op.requestId) throw new Error('platform_request_id_invalid')
    if (!['reserved', 'dispatching', 'streaming', 'reconciling', 'settled', 'released'].includes(value?.state)) {
      throw new Error('platform_response_invalid')
    }
    markOperation(epoch, operationId, { opState: value.state })
    if (['settled', 'released'].includes(value.state)) {
      clearOutstanding(epoch, operationId)
    }
    return project(value, [
      'request_id', 'state', 'cancellation_requested', 'public_reason_code', 'created_at', 'updated_at',
    ])
  }

  async function submitCallback(args = {}) {
    if (!state.loaded) load(false)
    const pending = state.pendingCallback
    if (!pending || pending.epoch !== state.epoch) {
      throw new Error('platform_callback_not_pending')
    }
    let code = String(args?.code || '').trim()
    let cbState = String(args?.state || '').trim()
    let iss = String(args?.iss || '').trim()
    let errParam = String(args?.error || '').trim()
    if (args?.callbackUrl) {
      let parsed
      try {
        parsed = new URL(String(args.callbackUrl).trim())
      } catch {
        throw new Error('platform_callback_rejected')
      }
      if (parsed.pathname !== '/oauth/callback' || parsed.hash) {
        throw new Error('platform_callback_rejected')
      }
      code = parsed.searchParams.get('code') || ''
      cbState = parsed.searchParams.get('state') || ''
      iss = parsed.searchParams.get('iss') || ''
      errParam = parsed.searchParams.get('error') || ''
    }
    if (cbState !== pending.expectedState || (iss && iss !== origin)) {
      throw new Error('platform_callback_rejected')
    }
    if (errParam) {
      if (errParam === 'access_denied') {
        pending.rejectCode(new Error('platform_authorization_denied'))
        throw new Error('platform_authorization_denied')
      }
      throw new Error('platform_callback_rejected')
    }
    if (!code || code.length > 1024) {
      throw new Error('platform_callback_rejected')
    }
    pending.resolveCode(code)
    try { await state.authTaskPromise } catch {}
    return snapshot()
  }

  async function dispatch(command, args = {}) {
    syncDirChange()
    switch (command) {
      case 'public_benefits':
        return fetchPublicBenefits()
      case 'read_invitation_poster':
      case 'get_invitation_poster':
        return readInvitationPoster()
      case 'save_invitation_poster':
        return saveInvitationPoster(args || {})
      case 'snapshot':
        if (!state.loaded) {
          try { load(false) } catch (err) { fail(state.epoch, err) }
        }
        return snapshot()
      case 'restore':
        return restore()
      case 'login':
        return beginLogin(args?.deviceName, args?.language)
      case 'login_cancel':
        return cancelLogin()
      case 'submit_callback':
        return submitCallback(args || {})
      case 'bind':
        return beginBinding(args?.deviceName, args?.language)
      case 'refresh': {
        if (['authorizing', 'reauthorizing'].includes(state.phase) && !state.vault?.credential) {
          return snapshot()
        }
        try {
          return await refreshSnapshot()
        } catch (err) {
          fail(state.epoch, err)
          throw err
        }
      }
      case 'claim_daily_allowance':
        return claimDailyAllowance()
      case 'models':
        return fetchModels(args?.modelId || null)
      case 'send':
        return sendModelOperation(args || {})
      case 'cancel':
        return controlModelOperation(args?.operationId, true)
      case 'recover':
        return controlModelOperation(args?.operationId, false)
      case 'logout':
        return logout(Boolean(args?.localOnly), false)
      case 'unbind':
        return logout(false, true)
      case 'open_member': {
        const sec = args?.section === 'referrals' ? 'referrals' : 'account'
        const suffix = sec === 'referrals' ? '/member#referrals' : '/member'
        return { opened: true, url: `${origin}${suffix}` }
      }
      default:
        throw new Error('unsupported_platform_command')
    }
  }

  const handlers = {
    platform_call: ({ command, args } = {}) => dispatch(command, args || {}),
    platform_public_benefits: () => dispatch('public_benefits', {}),
    platform_read_invitation_poster: () => dispatch('read_invitation_poster', {}),
    platform_save_invitation_poster: (args = {}) => dispatch('save_invitation_poster', args),
    platform_snapshot: () => dispatch('snapshot', {}),
    platform_restore: () => dispatch('restore', {}),
    platform_login: (args = {}) => dispatch('login', args),
    platform_login_cancel: () => dispatch('login_cancel', {}),
    platform_submit_callback: (args = {}) => dispatch('submit_callback', args),
    platform_bind: (args = {}) => dispatch('bind', args),
    platform_refresh: () => dispatch('refresh', {}),
    platform_claim_daily_allowance: () => dispatch('claim_daily_allowance', {}),
    platform_models: (args = {}) => dispatch('models', args),
    platform_send: (args = {}) => dispatch('send', args),
    platform_cancel: (args = {}) => dispatch('cancel', args),
    platform_recover: (args = {}) => dispatch('recover', args),
    platform_logout: (args = {}) => dispatch('logout', args),
    platform_unbind: () => dispatch('unbind', {}),
    platform_open_member: (args = {}) => dispatch('open_member', args),
  }

  function dispose() {
    closeCallbackServer()
    for (const timer of [...activeTimers]) {
      activeTimers.delete(timer)
      clearTimeout(timer)
    }
    for (const srv of [...activeServers]) {
      activeServers.delete(srv)
      try { srv.closeAllConnections?.() } catch {}
      try { srv.close() } catch {}
    }
    if (state.openclawDir && _runtimeRegistry.get(state.openclawDir) === runtime) {
      _runtimeRegistry.delete(state.openclawDir)
    }
  }

  const runtime = {
    origin,
    handlers,
    dispatch,
    snapshot,
    restore,
    load,
    isBound: () => state.phase === 'bound' && Boolean(state.vault?.credential?.device_id),
    getOfficialRouterProvider,
    dispatchOfficialChat,
    dispose,
  }

  syncDirChange()
  return runtime
}
