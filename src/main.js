/**
 * ClawPanel 入口
 */

// 标记 JS 模块已加载（供 index.html 多阶段启动检测使用）
window._jsLoaded = true

import { registerRoute, initRouter, navigate, setDefaultRoute, setBeforeRoute, getCurrentRoute } from './router.js'
import { renderSidebar, updateSidebarAccount, openMobileSidebar } from './components/sidebar.js'
import { initTheme } from './lib/theme.js'
import { detectOpenclawStatus, isOpenclawReady, isUpgrading, isGatewayRunning, isGatewayForeign, onGatewayChange, startGatewayPoll, onGuardianGiveUp, resetAutoRestart, loadActiveInstance, getActiveInstance, onInstanceChange } from './lib/app-state.js'
import { wsClient } from './lib/ws-client.js'
import { api, checkBackendHealth, getBackendHealth, invalidate, isBackendOnline, isTauriRuntime, onBackendStatusChange, safeTauriListen } from './lib/tauri-api.js'
const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'
import { statusIcon } from './lib/icons.js'
import { isForeignGatewayError, showGatewayConflictGuidance } from './lib/gateway-ownership.js'
import { tryShowEngagement } from './components/engagement.js'
import { toast } from './components/toast.js'
import { initI18n, t, getLang, setLang, getAvailableLangs } from './lib/i18n.js'
import { renderMarkdown } from './lib/markdown.js'
import { initFeatureGates } from './lib/feature-gates.js'
import { onKernelChange } from './lib/kernel.js'
import { showFloorBlocker, hideFloorBlocker } from './components/floor-blocker.js'
import { currentRoutePath, isSwitchHubRoute } from './lib/hub-routes.js'
import { registerEngine, initEngineManager, getActiveEngine, getActiveEngineId, needsInitialEngineChoice, isEngineSetupDeferred, adoptActiveEngineSelection, onEngineChange, resolveEngineIdByRoute, syncEngineByRoute } from './lib/engine-manager.js'
import { initSiteMessageCenter, refreshSiteMessageCenter } from './components/site-message-center.js'
import { initProgressTray } from './components/sw-progress-tray.js'
import openclawEngine from './engines/openclaw/index.js'
import hermesEngine from './engines/hermes/index.js'
import deepseekHarnessEngine from './engines/deepseek-harness/index.js'
import openCodeEngine from './engines/opencode/index.js'
import piEngine from './engines/pi/index.js'
import { showGatewayStartDiagnostics } from './lib/gateway-start-diagnostics.js'
import { restorePlatformAccount, installPlatformAccountReturnRefresh, onPlatformAccountChange } from './lib/platform-account.js'
import './style/platform-account.css'

// 样式
import './style/variables.css'
import './style/reset.css'
import './style/layout.css'
import './style/components.css'
import './style/pages.css'
import './style/chat.css'
import './style/agents.css'
import './style/debug.css'
import './style/assistant.css'
import './style/ai-drawer.css'
import './style/site-message-center.css'
import './style/switch.css'
import './style/theme-packs.css'
// 引擎专属样式（scope 到 [data-engine="<id>"] 子树，不影响其他引擎）
import './engines/hermes/style/hermes.css'
import './engines/xintian/style/xintian.css'

// 初始化主题 + 国际化
initTheme()
const i18nReady = initI18n()

/** HTML 转义，防止 XSS 注入 */
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeReleaseNotesHtml(html) {
  if (!html || typeof DOMParser === 'undefined') return ''
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html')
  const root = doc.body.firstElementChild
  const allowedTags = new Set([
    'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DIV', 'EM', 'H1', 'H2', 'H3', 'H4',
    'LI', 'OL', 'P', 'PRE', 'SPAN', 'STRONG', 'TABLE', 'TBODY', 'TD',
    'TH', 'THEAD', 'TR', 'UL',
  ])
  const blockedTags = new Set(['EMBED', 'IFRAME', 'MATH', 'OBJECT', 'SCRIPT', 'STYLE', 'SVG'])

  const walk = (node) => {
    for (const child of Array.from(node.children)) {
      if (blockedTags.has(child.tagName)) {
        child.remove()
        continue
      }
      if (!allowedTags.has(child.tagName)) {
        walk(child)
        child.replaceWith(...Array.from(child.childNodes))
        continue
      }

      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        if (name.startsWith('on') || name === 'style') {
          child.removeAttribute(attr.name)
        }
      }

      if (child.tagName === 'A') {
        const href = child.getAttribute('href') || ''
        const safe = safeExternalHref(href, '')
        if (safe) {
          child.setAttribute('href', safe)
          child.setAttribute('target', '_blank')
          child.setAttribute('rel', 'noopener')
        } else {
          child.removeAttribute('href')
        }
      } else {
        child.removeAttribute('href')
        child.removeAttribute('src')
        child.removeAttribute('target')
        child.removeAttribute('rel')
      }

      walk(child)
    }
  }

  walk(root)
  return root.innerHTML
}

function renderReleaseNotesMarkdown(markdown) {
  const text = String(markdown || '').trim()
  if (!text) return ''
  return sanitizeReleaseNotesHtml(renderMarkdown(text))
}

function safeExternalHref(raw, fallback = 'https://claw.qt.cool') {
  try {
    const url = new URL(String(raw || '').trim() || fallback, 'https://claw.qt.cool')
    const host = url.hostname.toLowerCase()
    if (host === 'claw.qt.cool') {
      url.protocol = 'https:'
      return url.toString()
    }
    if ((host === 'github.com' || host === 'api.github.com') && url.protocol === 'https:') {
      return url.toString()
    }
  } catch {}
  return fallback
}

function compareVersions(a, b) {
  const parse = (value) => String(value || '').replace(/^v/i, '').split(/[^0-9]/).filter(Boolean).map(Number)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const av = pa[i] || 0
    const bv = pb[i] || 0
    if (av > bv) return 1
    if (av < bv) return -1
  }
  return 0
}

async function getInstalledAppVersion() {
  if (!isTauriRuntime()) return APP_VERSION
  try {
    const { getVersion } = await import('@tauri-apps/api/app')
    return await getVersion()
  } catch {
    return APP_VERSION
  }
}

function formatBytes(value, fallback = '') {
  const size = Number(value)
  if (!Number.isFinite(size) || size <= 0) return fallback
  const units = ['B', 'KB', 'MB', 'GB']
  let next = size
  let unit = 0
  while (next >= 1024 && unit < units.length - 1) {
    next /= 1024
    unit += 1
  }
  return `${next >= 10 || unit === 0 ? next.toFixed(0) : next.toFixed(1)} ${units[unit]}`
}

function getInstallerAsset(panelInfo) {
  const asset = panelInfo?.recommendedAsset
  return asset && typeof asset === 'object' ? asset : null
}

function getInstallerUrl(panelInfo) {
  return safeExternalHref(
    panelInfo?.recommendedAsset?.downloadUrl || panelInfo?.downloadUrl || 'https://claw.qt.cool'
  )
}

function getGitHubReleaseUrl(panelInfo) {
  if (panelInfo?.source === 'site') return 'https://github.com/qingchencloud/clawpanel/releases'
  return safeExternalHref(panelInfo?.url, 'https://github.com/qingchencloud/clawpanel/releases')
}

function getInstallerStepKey(asset) {
  const platform = String(asset?.platform || '').toLowerCase()
  const fileType = String(asset?.fileType || '').toLowerCase()
  const name = String(asset?.name || '').toLowerCase()
  if (platform === 'windows' || fileType === 'exe' || fileType === 'msi') return 'about.installerStepWindows'
  if (platform === 'macos' || fileType === 'dmg') return 'about.installerStepMacos'
  if (platform === 'linux') {
    if (fileType === 'deb') return 'about.installerStepLinuxDeb'
    if (fileType === 'rpm') return 'about.installerStepLinuxRpm'
    if (fileType === 'appimage' || name.endsWith('.appimage')) return 'about.installerStepLinuxAppImage'
    return 'about.installerStepLinux'
  }
  return 'about.installerStepGeneric'
}

function formatInstallerMeta(asset) {
  if (!asset) return ''
  const parts = []
  const platform = [asset.platform, asset.arch].filter(Boolean).join(' / ')
  const size = asset.sizeText || formatBytes(asset.size)
  if (platform) parts.push(platform)
  if (asset.fileType) parts.push(String(asset.fileType).toUpperCase())
  if (size) parts.push(size)
  if (asset.sourceText) parts.push(asset.sourceText)
  return parts.join(' · ')
}

let _cleanupInstallerUpdateModal = null

function showInstallerUpdateModal({ panelInfo, latest, installedVersion }) {
  if (_cleanupInstallerUpdateModal) {
    try { _cleanupInstallerUpdateModal() } catch {}
    _cleanupInstallerUpdateModal = null
  }
  const old = document.getElementById('installer-update-overlay')
  if (old) old.remove()

  const asset = getInstallerAsset(panelInfo)
  const downloadUrl = getInstallerUrl(panelInfo)
  const githubUrl = getGitHubReleaseUrl(panelInfo)
  const assetName = asset?.name || t('about.downloadFullInstaller')
  const assetMeta = formatInstallerMeta(asset)
  const changelog = String(panelInfo?.releaseNotes || '').trim()
  const versionKey = String(latest || '').trim()
  const sessionKey = versionKey ? `clawpanel_update_seen_session_${versionKey}` : ''

  const overlay = document.createElement('div')
  overlay.id = 'installer-update-overlay'
  overlay.className = 'modal-overlay installer-update-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.innerHTML = `
    <div class="modal installer-update-modal" tabindex="-1">
      <button class="installer-update-close" id="btn-installer-update-close" title="${escapeHtml(t('common.close'))}">&times;</button>
      <div class="installer-update-head">
        <div class="installer-update-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <path d="M7 10l5 5 5-5"/>
            <path d="M12 15V3"/>
          </svg>
        </div>
        <div class="installer-update-title-wrap">
          <div class="installer-update-kicker">${escapeHtml(t('about.installerUpdateKicker'))}</div>
          <div class="installer-update-title">${escapeHtml(t('about.versionAvailable', { version: latest }))}</div>
          <div class="installer-update-subtitle">${escapeHtml(t('about.installerUpdateSubtitle'))}</div>
        </div>
      </div>

      <div class="installer-update-grid">
        <div class="installer-update-version-card">
          <span>${escapeHtml(t('about.currentAppVersion'))}</span>
          <strong>v${escapeHtml(installedVersion || APP_VERSION)}</strong>
        </div>
        <div class="installer-update-version-card installer-update-version-card-new">
          <span>${escapeHtml(t('about.latestAppVersion'))}</span>
          <strong>v${escapeHtml(latest)}</strong>
        </div>
      </div>

      <div class="installer-update-asset">
        <div class="installer-update-asset-label">${escapeHtml(t('about.recommendedInstaller'))}</div>
        <div class="installer-update-asset-name">${escapeHtml(assetName)}</div>
        ${assetMeta ? `<div class="installer-update-asset-meta">${escapeHtml(assetMeta)}</div>` : ''}
      </div>

      <div class="installer-update-steps">
        <div class="installer-update-section-title">${escapeHtml(t('about.installerStepsTitle'))}</div>
        <ol>
          <li>${escapeHtml(t('about.installerStepDownload'))}</li>
          <li>${escapeHtml(t(getInstallerStepKey(asset)))}</li>
          <li>${escapeHtml(t('about.installerStepRestart'))}</li>
        </ol>
      </div>

      ${changelog ? `
        <div class="installer-update-notes">
          <div class="installer-update-section-title">${escapeHtml(t('about.releaseNotes'))}</div>
          <div class="installer-update-release-text installer-update-release-markdown">${renderReleaseNotesMarkdown(changelog)}</div>
        </div>
      ` : ''}

      <div class="installer-update-actions">
        <button class="btn btn-secondary btn-sm" id="btn-installer-update-later">${escapeHtml(t('about.remindLater'))}</button>
        <button class="btn btn-secondary btn-sm" id="btn-installer-update-ignore">${escapeHtml(t('about.dismissVersion'))}</button>
        <a class="btn btn-secondary btn-sm" id="btn-installer-update-github" href="${escapeHtml(githubUrl)}" target="_blank" rel="noopener">${escapeHtml(t('about.downloadFromGitHub'))}</a>
        <a class="btn btn-primary btn-sm" id="btn-installer-update-download" href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener">${escapeHtml(t('about.downloadRecommendedInstaller'))}</a>
      </div>
    </div>
  `

  const onDocKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      closeForSession()
    }
  }
  const cleanup = () => {
    document.removeEventListener('keydown', onDocKeyDown, true)
    overlay.remove()
    if (_cleanupInstallerUpdateModal === cleanup) _cleanupInstallerUpdateModal = null
  }
  const closeForSession = () => {
    if (sessionKey) sessionStorage.setItem(sessionKey, '1')
    cleanup()
  }
  const ignoreVersion = () => {
    if (versionKey) localStorage.setItem('clawpanel_update_dismissed', versionKey)
    cleanup()
  }
  _cleanupInstallerUpdateModal = cleanup

  document.body.appendChild(overlay)
  document.addEventListener('keydown', onDocKeyDown, true)
  overlay.querySelector('#btn-installer-update-close')?.addEventListener('click', closeForSession)
  overlay.querySelector('#btn-installer-update-later')?.addEventListener('click', closeForSession)
  overlay.querySelector('#btn-installer-update-ignore')?.addEventListener('click', ignoreVersion)
  overlay.querySelector('#btn-installer-update-download')?.addEventListener('click', closeForSession)
  overlay.querySelector('#btn-installer-update-github')?.addEventListener('click', closeForSession)
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeForSession()
  })
  const modal = overlay.querySelector('.installer-update-modal')
  if (modal) {
    modal.scrollTop = 0
    modal.focus({ preventScroll: true })
    requestAnimationFrame(() => { modal.scrollTop = 0 })
  }
}

async function openGatewayConflict(error = null) {
  const services = await api.getServicesStatus().catch(() => [])
  const gw = services?.find?.(s => s.label === 'ai.openclaw.gateway') || services?.[0] || null
  await showGatewayConflictGuidance({ error, service: gw })
}

// === 访问密码保护（Web + 桌面端通用） ===
const isTauri = isTauriRuntime()

async function checkAuth() {
  if (isTauri) {
    // 桌面端：读 clawpanel.json，检查密码配置
    try {
      const { api } = await import('./lib/tauri-api.js')
      const cfg = await api.readPanelConfig()
      if (!cfg.accessPassword) return { ok: true }
      if (sessionStorage.getItem('clawpanel_authed') === '1') return { ok: true }
      // 默认密码：直接传给登录页明文预填提示。判定与 security.js 一致——
      // 密码为出厂值 123456 即视为默认（U 盘便携包等预置配置可能没有
      // mustChangePassword 标记，不能只依赖标记）
      const isDefaultPw = cfg.accessPassword === '123456' || !!cfg.mustChangePassword
      const defaultPw = isDefaultPw ? cfg.accessPassword : null
      return { ok: false, defaultPw, mustChangePassword: isDefaultPw }
    } catch { return { ok: true } }
  }
  // Web 模式：后端已取消回传 defaultPassword 明文，改由 mustChangePassword 驱动强制改密交互
  try {
    const resp = await fetch('/__api/auth_check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const data = await resp.json()
    if (!data.required) return { ok: true }
    if (data.authenticated) {
      if (data.mustChangePassword) {
        return { ok: false, defaultPw: null, mustChangePassword: true, forceChangeOnly: true }
      }
      return { ok: true }
    }
    return { ok: false, defaultPw: null, mustChangePassword: Boolean(data.mustChangePassword) }
  } catch { return { ok: true } }
}

const _logoSvg = `<svg class="login-logo" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
  <path d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/>
  <path d="M18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z"/>
</svg>`

function _hideSplash() {
  const splash = document.getElementById('splash')
  if (splash) { splash.classList.add('hide'); setTimeout(() => splash.remove(), 500) }
}

// === 后端离线检测（Web 模式） ===
let _backendRetryTimer = null

function showBackendDownOverlay() {
  if (document.getElementById('backend-down-overlay')) return
  _hideSplash()
  const health = getBackendHealth()
  const versionMismatch = !!health?.ok && health?.compatible === false
  const backendVersion = health?.backendVersion || t('common.unknown')
  const title = escapeHtml(versionMismatch ? t('common.backendMismatchTitle') : t('common.backendDownTitle'))
  const desc = escapeHtml(versionMismatch
    ? t('common.backendMismatchDesc', { frontendVersion: APP_VERSION, backendVersion })
    : t('common.backendDownDesc'))
  const hint = escapeHtml(versionMismatch ? t('common.backendMismatchHint') : t('common.backendDownHint'))
  const overlay = document.createElement('div')
  overlay.id = 'backend-down-overlay'
  overlay.innerHTML = `
    <div class="login-card" style="text-align:center">
      ${_logoSvg}
      <div class="login-title" style="color:var(--error,#ef4444)">${title}</div>
      <div class="login-desc" style="line-height:1.8">
        ${desc}<br>
        <span style="font-size:12px;color:var(--text-tertiary)">${hint}</span>
      </div>
      <div style="background:var(--bg-tertiary);border-radius:var(--radius-md,8px);padding:14px 18px;margin:16px 0;text-align:left;font-family:var(--font-mono,monospace);font-size:12px;line-height:1.8;user-select:all;color:var(--text-secondary)">
        <div style="color:var(--text-tertiary);margin-bottom:4px"># ${escapeHtml(t('common.devMode'))}</div>
        npm run dev<br>
        <div style="color:var(--text-tertiary);margin-top:8px;margin-bottom:4px"># ${escapeHtml(t('common.prodMode'))}</div>
        npm run serve
      </div>
      <button class="login-btn" id="btn-backend-retry" style="margin-top:8px">
        <span id="backend-retry-text">${escapeHtml(t('common.checkAgain'))}</span>
      </button>
      <div id="backend-retry-status" style="font-size:12px;color:var(--text-tertiary);margin-top:12px"></div>
      <div style="margin-top:16px;font-size:11px;color:var(--text-tertiary)">
        <a href="https://claw.qt.cool" target="_blank" rel="noopener" style="color:var(--text-tertiary);text-decoration:none">claw.qt.cool</a>
        <span style="margin:0 6px">&middot;</span>v${escapeHtml(APP_VERSION)}
      </div>
    </div>
  `
  document.body.appendChild(overlay)

  let retrying = false
  const btn = overlay.querySelector('#btn-backend-retry')
  const statusEl = overlay.querySelector('#backend-retry-status')
  const textEl = overlay.querySelector('#backend-retry-text')

  btn.addEventListener('click', async () => {
    if (retrying) return
    retrying = true
    btn.disabled = true
    textEl.textContent = t('common.checking')
    statusEl.textContent = ''

    const ok = await checkBackendHealth()
    if (ok) {
      statusEl.textContent = t('common.backendConnectedLoading')
      statusEl.style.color = 'var(--success,#22c55e)'
      overlay.classList.add('hide')
      setTimeout(() => { overlay.remove(); location.reload() }, 600)
    } else {
      statusEl.textContent = t('common.backendStillDown')
      statusEl.style.color = 'var(--error,#ef4444)'
      textEl.textContent = t('common.checkAgain')
      btn.disabled = false
      retrying = false
    }
  })

  // 自动轮询：每 5 秒检测一次
  if (_backendRetryTimer) clearInterval(_backendRetryTimer)
  _backendRetryTimer = setInterval(async () => {
    const ok = await checkBackendHealth()
    if (ok) {
      clearInterval(_backendRetryTimer)
      _backendRetryTimer = null
      statusEl.textContent = t('common.backendConnectedLoading')
      statusEl.style.color = 'var(--success,#22c55e)'
      overlay.classList.add('hide')
      setTimeout(() => { overlay.remove(); location.reload() }, 600)
    }
  }, 5000)
}

let _loginFailCount = 0
const CAPTCHA_THRESHOLD = 3

function _genCaptcha() {
  const a = Math.floor(Math.random() * 20) + 1
  const b = Math.floor(Math.random() * 20) + 1
  return { q: `${a} + ${b} = ?`, a: a + b }
}

function renderLoginLanguageSwitch() {
  const langs = getAvailableLangs()
  const current = getLang()
  const currentLang = langs.find(lang => lang.code === current) || langs[0]
  const options = langs.map(lang => `
    <option value="${escapeHtml(lang.code)}" ${lang.code === current ? 'selected' : ''}>
      ${escapeHtml(lang.label)} · ${escapeHtml(lang.code)}
    </option>
  `).join('')
  return `
    <label class="login-lang-switch">
      <span class="login-lang-label">Language</span>
      <select id="login-lang-select" aria-label="Language">
        ${options}
      </select>
      <span class="login-lang-current">${escapeHtml(currentLang?.code || current)}</span>
    </label>
  `
}

function validateLocalNewPassword(pw) {
  if (!pw || pw.length < 6) return t('security.pwMin6')
  if (pw.length > 64) return t('security.pwMax64')
  if (/^\d+$/.test(pw)) return t('security.pwNoDigitOnly')
  return ''
}

function showLoginOverlay(defaultPw, authOpts = {}) {
  const hasDefault = !!defaultPw
  const mustChange = !!authOpts.mustChangePassword
  const forceChangeOnly = !!authOpts.forceChangeOnly
  const oldOld = document.getElementById('login-overlay')
  if (oldOld) oldOld.remove()

  const overlay = document.createElement('div')
  overlay.id = 'login-overlay'
  let _captcha = _loginFailCount >= CAPTCHA_THRESHOLD ? _genCaptcha() : null
  const securityLabel = escapeHtml(t('sidebar.security'))
  const accessPasswordField = '<code>accessPassword</code>'
  const resetPath = '<code>~/.openclaw/clawpanel.json</code>'

  const renderCardFrame = (copyHtml, formHtml, extraHtml = '') => {
    overlay.innerHTML = `
      <div class="login-card">
        <div class="login-topbar">
          <div class="login-brand">
            <span class="login-brand-mark"><img src="/images/logo.png" alt="" aria-hidden="true"></span>
            <div class="login-brand-copy">
              <span class="login-brand-kicker">claw.qt.cool</span>
              <span class="login-title">ClawPanel</span>
            </div>
          </div>
          ${renderLoginLanguageSwitch()}
        </div>
        <div class="login-copy">${copyHtml}</div>
        ${formHtml}
        ${extraHtml}
        <div class="login-footer">
          <a href="https://claw.qt.cool" target="_blank" rel="noopener">claw.qt.cool</a>
          <span>v${escapeHtml(APP_VERSION)}</span>
        </div>
      </div>
    `
  }

  const loginHeading = hasDefault
    ? escapeHtml(t('security.firstLoginHint'))
    : (isTauri ? escapeHtml(t('security.appLocked')) : escapeHtml(t('security.loginPrompt')))
  const loginNote = hasDefault
    ? `<div class="login-security-note">${statusIcon('warn', 14)}<span>${t('security.firstLoginChangeHint', { security: securityLabel })}</span></div>`
    : (mustChange
        ? `<div class="login-security-note">${statusIcon('warn', 14)}<span>${escapeHtml(t('common.defaultPasswordBanner'))}</span></div>`
        : `<div class="login-desc">${escapeHtml(t('security.accessPasswordPlaceholder'))}</div>`)

  renderCardFrame(
    `<div class="login-heading">${loginHeading}</div>${loginNote}`,
    `<form id="login-form">
      <div class="login-field">
        <input class="login-input" type="${hasDefault ? 'text' : 'password'}" id="login-pw" placeholder="${escapeHtml(t('security.accessPasswordPlaceholder'))}" autocomplete="current-password" autofocus value="${hasDefault ? escapeHtml(defaultPw) : ''}" />
      </div>
      <div id="login-captcha" class="login-captcha" style="display:${_captcha ? 'block' : 'none'}">
        <div class="login-captcha-label">${escapeHtml(t('security.captchaPrompt'))}<strong id="captcha-q">${_captcha ? escapeHtml(_captcha.q) : ''}</strong></div>
        <input class="login-input login-captcha-input" type="number" id="login-captcha-input" placeholder="${escapeHtml(t('security.captchaPlaceholder'))}" />
      </div>
      <button class="login-btn" type="submit">${escapeHtml(t('security.loginAction'))}</button>
      <div class="login-error" id="login-error"></div>
    </form>`,
    !hasDefault ? `<details class="login-forgot">
      <summary>${escapeHtml(t('security.forgotPassword'))}</summary>
      <div class="login-forgot-body">
        ${isTauri
          ? `${t('security.resetPasswordLocal', { field: accessPasswordField })}<br>${resetPath}`
          : `${t('security.resetPasswordRemote', { field: accessPasswordField })}<br>${resetPath}`
        }
      </div>
    </details>` : ''
  )
  document.body.appendChild(overlay)
  _hideSplash()

  return new Promise((resolve) => {
    const finishOverlay = () => {
      overlay.classList.add('hide')
      setTimeout(() => overlay.remove(), 400)
      resolve()
    }

    const bindLangSwitch = (onReloadView) => {
      overlay.querySelector('#login-lang-select')?.addEventListener('change', async (event) => {
        const next = event.target.value
        if (!next || next === getLang()) return
        await setLang(next)
        onReloadView()
      })
    }

    const enterForceChangeStep = (knownCurrentPw = '') => {
      const needOldInput = !knownCurrentPw
      renderCardFrame(
        `<div class="login-heading">${escapeHtml(t('security.changePassword'))}</div>
         <div class="login-security-note">${statusIcon('warn', 14)}<span>${escapeHtml(t('common.defaultPasswordBanner'))}</span></div>`,
        `<form id="login-change-pw-form">
          ${needOldInput ? `<div class="login-field" style="margin-bottom:10px">
            <input class="login-input" type="password" id="login-old-pw" placeholder="${escapeHtml(t('security.currentPasswordPlaceholder'))}" autocomplete="current-password" autofocus />
          </div>` : ''}
          <div class="login-field" style="margin-bottom:10px">
            <input class="login-input" type="password" id="login-new-pw" placeholder="${escapeHtml(t('security.newPasswordPlaceholder'))}" autocomplete="new-password" ${needOldInput ? '' : 'autofocus'} />
          </div>
          <div class="login-field">
            <input class="login-input" type="password" id="login-confirm-pw" placeholder="${escapeHtml(t('security.confirmPasswordPlaceholder'))}" autocomplete="new-password" />
          </div>
          <button class="login-btn" type="submit">${escapeHtml(t('security.confirmChange'))}</button>
          <div class="login-error" id="login-error"></div>
        </form>`
      )
      bindLangSwitch(() => enterForceChangeStep(knownCurrentPw))
      overlay.querySelector('#login-change-pw-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault()
        const oldPassword = needOldInput ? (overlay.querySelector('#login-old-pw')?.value || '') : knownCurrentPw
        const newPassword = overlay.querySelector('#login-new-pw')?.value || ''
        const confirmPassword = overlay.querySelector('#login-confirm-pw')?.value || ''
        const btn = overlay.querySelector('.login-btn')
        const errEl = overlay.querySelector('#login-error')
        errEl.textContent = ''

        if (!oldPassword) {
          errEl.textContent = t('security.wrongPassword')
          return
        }
        const weakErr = validateLocalNewPassword(newPassword)
        if (weakErr) {
          errEl.textContent = weakErr
          return
        }
        if (newPassword !== confirmPassword) {
          errEl.textContent = t('security.passwordMismatch')
          return
        }
        if (newPassword === oldPassword) {
          errEl.textContent = t('security.pwSameAsOld')
          return
        }
        btn.disabled = true
        btn.textContent = t('security.submitting')
        try {
          const resp = await fetch('/__api/auth_change_password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ oldPassword, newPassword }),
          })
          const resData = await resp.json().catch(() => ({}))
          if (!resp.ok) {
            errEl.textContent = resData.error || t('security.operationFailed')
            btn.disabled = false
            btn.textContent = t('security.confirmChange')
            return
          }
          sessionStorage.removeItem('clawpanel_must_change_pw')
          finishOverlay()
        } catch (err) {
          errEl.textContent = `${t('common.networkError')}: ${err.message || err}`
          btn.disabled = false
          btn.textContent = t('security.confirmChange')
        }
      })
    }

    if (forceChangeOnly && !isTauri) {
      enterForceChangeStep('')
      return
    }

    bindLangSwitch(() => {
      overlay.remove()
      showLoginOverlay(defaultPw, authOpts).then(resolve)
    })

    overlay.querySelector('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault()
      const pw = overlay.querySelector('#login-pw').value
      const btn = overlay.querySelector('.login-btn')
      const errEl = overlay.querySelector('#login-error')
      btn.disabled = true
      btn.textContent = t('security.loginSubmitting')
      errEl.textContent = ''
      // 验证码校验
      if (_captcha) {
        const captchaVal = parseInt(overlay.querySelector('#login-captcha-input')?.value)
        if (captchaVal !== _captcha.a) {
          errEl.textContent = t('security.wrongCaptcha')
          _captcha = _genCaptcha()
          const qEl = overlay.querySelector('#captcha-q')
          if (qEl) qEl.textContent = _captcha.q
          overlay.querySelector('#login-captcha-input').value = ''
          btn.disabled = false
          btn.textContent = t('security.loginAction')
          return
        }
      }
      try {
        if (isTauri) {
          // 桌面端：本地比对密码
          const { api } = await import('./lib/tauri-api.js')
          const cfg = await api.readPanelConfig()
          if (pw !== cfg.accessPassword) {
            _loginFailCount++
            if (_loginFailCount >= CAPTCHA_THRESHOLD && !_captcha) {
              _captcha = _genCaptcha()
              const cEl = overlay.querySelector('#login-captcha')
              if (cEl) { cEl.style.display = 'block'; cEl.querySelector('#captcha-q').textContent = _captcha.q }
            }
            errEl.textContent = `${t('security.loginWrongPassword')}${_loginFailCount >= CAPTCHA_THRESHOLD ? '' : ` (${_loginFailCount}/${CAPTCHA_THRESHOLD})`}`
            btn.disabled = false
            btn.textContent = t('security.loginAction')
            return
          }
          sessionStorage.setItem('clawpanel_authed', '1')
          // 同步建立 web session（WEB_ONLY_CMDS 需要 cookie 认证）
          try {
            await fetch('/__api/auth_login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password: pw }),
            })
          } catch {}
          if (cfg.accessPassword === '123456' || cfg.mustChangePassword) {
            sessionStorage.setItem('clawpanel_must_change_pw', '1')
          }
          finishOverlay()
        } else {
          // Web 模式：调后端
          const resp = await fetch('/__api/auth_login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: pw }),
          })
          const data = await resp.json()
          if (!resp.ok) {
            _loginFailCount++
            if (_loginFailCount >= CAPTCHA_THRESHOLD && !_captcha) {
              _captcha = _genCaptcha()
              const cEl = overlay.querySelector('#login-captcha')
              if (cEl) { cEl.style.display = 'block'; cEl.querySelector('#captcha-q').textContent = _captcha.q }
            }
            errEl.textContent = (data.error || t('security.loginFailed')) + (_loginFailCount >= CAPTCHA_THRESHOLD ? '' : ` (${_loginFailCount}/${CAPTCHA_THRESHOLD})`)
            btn.disabled = false
            btn.textContent = t('security.loginAction')
            return
          }
          if (data.mustChangePassword) {
            // 后端在 mustChangePassword=true 时会以 403 拦截除白名单外所有接口，登录成功后即刻引导改密
            enterForceChangeStep(pw)
            return
          }
          finishOverlay()
        }
      } catch (err) {
        errEl.textContent = `${t('common.networkError')}: ${err.message || err}`
        btn.disabled = false
        btn.textContent = t('security.loginAction')
      }
    })
  })
}

// 全局 401 拦截：API 返回 401 时弹出登录
window.__clawpanel_show_login = async function() {
  if (document.getElementById('login-overlay')) return
  await showLoginOverlay()
  location.reload()
}

const sidebar = document.getElementById('sidebar')
const content = document.getElementById('content')

async function boot() {
  // 注册 5 大受管运行时引擎（心甜Claw 作为生态产品移至「关于/生态」展示，保留源码待升级真引擎）
  registerEngine(openclawEngine)
  registerEngine(hermesEngine)
  registerEngine(deepseekHarnessEngine)
  registerEngine(openCodeEngine)
  registerEngine(piEngine)

  // 注册所有引擎的深度管理路由（确保从工具台任意卡片跳转或旧书签直达始终可用）
  for (const eng of [openclawEngine, hermesEngine, deepseekHarnessEngine, openCodeEngine, piEngine]) {
    for (const r of eng.getRoutes()) {
      registerRoute(r.path, r.loader)
    }
  }

  // 注册 Switch-First 核心 5 入口与全局共享路由
  registerRoute('/apps', () => import('./pages/apps.js'))
  registerRoute('/router', () => import('./pages/router.js'))
  registerRoute('/assets', () => import('./pages/assets.js'))
  registerRoute('/activity', () => import('./pages/activity.js'))
  registerRoute('/engine-select', () => import('./pages/engine-select.js'))
  registerRoute('/media', () => import('./pages/media.js'))
  registerRoute('/model-channels', () => import('./pages/model-channels.js'))
  registerRoute('/account', () => import('./pages/account.js'))
  registerRoute('/x/landing', () => import('./engines/xintian/pages/landing.js'))

  // 初始化引擎管理器：优先按当前 URL 对齐引擎状态，保留受管运行时状态同步
  await initEngineManager(currentRoutePath())

  // Switch-First 默认首屏统一进入工具台（不再强制拦截 /engine-select）
  setDefaultRoute('/apps')

  // 订阅内核版本变化：低于硬地板时弹出全屏拦截，恢复后自动隐藏；
  // 同时刷新 sidebar 以反映 "内核可升级" 提示卡片状态。
  // 触发时机：Gateway 握手成功 / 重连后版本变化 / 引擎切换 / 路由变化
  // 拦截层可见性是派生状态：低于地板 ∧ 未选择只读 ∧ 处于 OpenClaw 非 Hub 深度页面
  let _readonlyModeActive = false
  let _kernelSnap = null
  const isOpenclawDeepView = (route = currentRoutePath()) => (
    getActiveEngineId() === 'openclaw'
    && resolveEngineIdByRoute(route) === 'openclaw'
    && !isSwitchHubRoute(route)
  )
  const syncFloorBlocker = () => {
    const snap = _kernelSnap
    if (!snap?.version) return // 还未拿到版本，保持当前状态不变
    if (snap.aboveFloor) _readonlyModeActive = false
    if (!snap.aboveFloor && !_readonlyModeActive && isOpenclawDeepView()) {
      showFloorBlocker({
        currentVersion: snap.version,
        floor: snap.floor,
        target: snap.target,
        onIgnore: () => { _readonlyModeActive = true },
      })
    } else {
      hideFloorBlocker()
    }
  }
  window.addEventListener('hashchange', syncFloorBlocker)
  onKernelChange((snap) => {
    if (snap?.version && !snap.aboveFloor && snap.version !== _kernelSnap?.version) {
      console.warn(`[kernel] 检测到内核版本 ${snap.version} 低于 ${snap.engine} 硬地板 ${snap.floor}`)
    }
    if (snap?.version) _kernelSnap = snap
    syncFloorBlocker()
    // sidebar 卡片显隐依赖 snapshot，状态变化时刷新一次
    if (sidebar) {
      try { renderSidebar(sidebar) } catch (e) { console.warn('[main] kernel-change renderSidebar 失败', e) }
    }
  })

  // 每次路由渲染前同步对齐多引擎状态机与 FloorBlocker（覆盖点击安装向导、前进/后退与链接直达）
  setBeforeRoute((routePath) => {
    syncEngineByRoute(routePath)
    syncFloorBlocker()
  })

  initProgressTray()
  renderSidebar(sidebar)
  initRouter(content)
  window.addEventListener('hashchange', () => {
    syncEngineByRoute(currentRoutePath())
    syncFloorBlocker()
    if (sidebar) renderSidebar(sidebar)
  })
  // 官网离线或系统凭据库不可用均不阻塞本地工作区。
  if (isTauriRuntime()) {
    onPlatformAccountChange(() => updateSidebarAccount(sidebar))
    void restorePlatformAccount().catch(() => {})
    installPlatformAccountReturnRefresh()

    // 桌面端深链接与系统托盘热切联动（含冷启动 / 轻量模式队列补收）
    const handledDeeplinks = new Set()
    const openIncomingDeeplink = async rawUrl => {
      const url = typeof rawUrl === 'string' ? rawUrl.trim() : String(rawUrl?.url || '').trim()
      if (!url || handledDeeplinks.has(url)) return
      handledDeeplinks.add(url)
      setTimeout(() => handledDeeplinks.delete(url), 3000)
      try {
        const { openDeeplinkImportModal } = await import('./components/deeplink-import-modal.js')
        const res = await openDeeplinkImportModal(url)
        if (res) {
          invalidate(
            'switch_providers_list',
            'switch_apps_status',
            'switch_router_status',
            'switch_mcp_list',
            'switch_prompts_list',
            'switch_skills_list',
            'switch_snapshots_list',
          )
          window.dispatchEvent(new CustomEvent('clawpanel:switch-updated', { detail: { source: 'deeplink' } }))
        }
      } catch (err) {
        console.warn('[main] openIncomingDeeplink 失败:', err)
      }
    }

    let trayRefreshTimer = null
    const scheduleSwitchRefresh = () => {
      invalidate(
        'switch_apps_status',
        'switch_providers_list',
        'switch_router_status',
        'switch_traffic_query',
        'switch_traffic_analytics',
        'switch_snapshots_list',
        'read_openclaw_config',
      )
      clearTimeout(trayRefreshTimer)
      trayRefreshTimer = setTimeout(() => {
        // 派发增量刷新事件，避免销毁用户填写中的表单
        window.dispatchEvent(new CustomEvent('clawpanel:switch-updated', { detail: { source: 'tray' } }))
      }, 120)
    }

    safeTauriListen('switch://deeplink', e => {
      openIncomingDeeplink(e?.payload ?? e)
    }).then(async () => {
      const pending = typeof api.takePendingDeeplinks === 'function'
        ? await api.takePendingDeeplinks().catch(() => [])
        : []
      for (const url of Array.isArray(pending) ? pending : []) {
        await openIncomingDeeplink(url)
      }
    }).catch(() => {})

    safeTauriListen('switch://tray-updated', () => {
      scheduleSwitchRefresh()
    }).catch(() => {})
  }

  // 移动端顶栏（汉堡菜单 + 标题）
  const mainCol = document.getElementById('main-col')
  const topbar = document.createElement('div')
  topbar.className = 'mobile-topbar'
  topbar.id = 'mobile-topbar'
  topbar.innerHTML = `
    <button class="mobile-hamburger" id="btn-mobile-menu">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
    </button>
    <span class="mobile-topbar-title">ClawPanel</span>
  `
  topbar.querySelector('.mobile-hamburger').addEventListener('click', openMobileSidebar)
  mainCol.prepend(topbar)

  // 隐藏启动加载屏
  const splash = document.getElementById('splash')
  if (splash) {
    splash.classList.add('hide')
    setTimeout(() => splash.remove(), 500)
  }

  // 启动 3 秒后提示 @homebridge/ciao cmd 弹窗问题（仅 Windows 受影响）
  // 只在桌面端跑——Web 模式下的 dev-api.js 桩会直接返回 affected:false
  setTimeout(async () => {
    try {
      const { checkAndWarnCiaoBug } = await import('./lib/ciao-bug-warning.js')
      checkAndWarnCiaoBug()
    } catch (err) {
      console.debug('[ciao-bug] module skipped:', err)
    }
  }, 3000)

  // 默认密码提醒横幅
  if (sessionStorage.getItem('clawpanel_must_change_pw') === '1') {
    const banner = document.createElement('div')
    banner.id = 'pw-change-banner'
    banner.className = 'password-change-banner'
    banner.innerHTML = `
      <span class="password-change-text">${statusIcon('warn', 14)} ${t('common.defaultPasswordBanner')}</span>
      <a class="password-change-action" href="#/security" data-pw-banner-action>${t('common.goSecurity')}</a>
      <button class="password-change-close" type="button" aria-label="${t('common.close')}" title="${t('common.close')}" data-pw-banner-close>✕</button>
    `
    document.body.classList.add('has-password-change-banner')
    const removePasswordBanner = () => {
      banner.remove()
      document.body.classList.remove('has-password-change-banner')
    }
    banner.querySelector('[data-pw-banner-action]')?.addEventListener('click', () => {
      sessionStorage.removeItem('clawpanel_must_change_pw')
      removePasswordBanner()
    })
    banner.querySelector('[data-pw-banner-close]')?.addEventListener('click', removePasswordBanner)
    document.body.prepend(banner)
  }

  // Tauri 模式：确保 web session 存在（页面刷新后 cookie 可能丢失），然后加载实例和检测状态
  const ensureWebSession = isTauri
    ? api.readPanelConfig().then(cfg => {
        if (cfg.accessPassword) {
          return fetch('/__api/auth_login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: cfg.accessPassword }),
          }).catch(() => {})
        }
      }).catch(() => {})
    : Promise.resolve()

  // --- 引擎状态监听管理 ---
  let _engineStateUnsub = null
  let _engineReadyUnsub = null
  let _openclawInstanceLoaded = false
  let _openclawRuntimeHooksBound = false
  let _openclawTaskEventsBound = false

  function ensureOpenclawRuntimeHooks(engine) {
    if (!engine || engine.id !== 'openclaw') return
    if (!_openclawInstanceLoaded) {
      _openclawInstanceLoaded = true
      void loadActiveInstance().catch(() => {})
    }
    if (engine.isReady() && !_openclawRuntimeHooksBound) {
      _openclawRuntimeHooksBound = true
      if (isGatewayRunning()) {
        autoConnectWebSocket()
      }
      onGatewayChange((running) => {
        if (getActiveEngineId() !== 'openclaw') return
        if (running) {
          autoConnectWebSocket()
          setTimeout(tryShowEngagement, 5000)
        } else {
          wsClient.disconnect()
        }
      })
      if (isTauriRuntime()) {
        import('@tauri-apps/api/event').then(async ({ listen }) => {
          await listen('guardian-event', (e) => {
            if (e.payload?.kind === 'give_up') showGuardianRecovery()
            else if (e.payload?.kind === 'auto_fix_start') toast(t('dashboard.fixing'), 'info')
            else if (e.payload?.kind === 'auto_fix_retry') toast(t('dashboard.fixDoneRestarting'), 'info')
            else if (e.payload?.kind === 'auto_fix_success') toast(t('dashboard.fixDoneRestarted'), 'success')
            else if (e.payload?.kind === 'auto_fix_failure') toast(String(e.payload?.message || t('dashboard.fixDoneRestartFail')).slice(0, 240), 'error')
          })
        }).catch(() => {})
        api.guardianStatus().then(status => {
          if (status?.giveUp) showGuardianRecovery()
        }).catch(() => {})
      } else {
        onGuardianGiveUp(() => {
          showGuardianRecovery()
        })
      }
      onInstanceChange(async () => {
        wsClient.disconnect()
        await detectOpenclawStatus()
        if (isGatewayRunning()) autoConnectWebSocket()
      })
    }
    if (isTauriRuntime() && !_openclawTaskEventsBound) {
      _openclawTaskEventsBound = true
      import('@tauri-apps/api/event').then(async ({ listen }) => {
        const refreshAfterTask = async () => {
          const { invalidate } = await import('./lib/tauri-api.js')
          invalidate('check_installation', 'get_services_status', 'get_version_info')
          await detectOpenclawStatus()
          renderSidebar(sidebar)
          if (getActiveEngineId() !== 'openclaw') return
          if (isOpenclawReady() && window.location.hash === '#/setup') {
            navigate('/dashboard')
          }
          // 保持全局默认首屏 /apps，仅当用户正停留在 /dashboard 且 OpenClaw 被卸载时跳回 /setup
          if (!isOpenclawReady() && !isUpgrading()) {
            const current = currentRoutePath()
            if (current === '/dashboard') {
              navigate('/setup')
            }
          }
          window.dispatchEvent(new CustomEvent('openclaw:runtime-changed'))
        }
        await listen('upgrade-done', refreshAfterTask)
        await listen('upgrade-error', refreshAfterTask)
      }).catch(() => {})
    }
  }

  function bindEngineListeners(engine) {
    // 清理旧监听
    if (_engineStateUnsub) { _engineStateUnsub(); _engineStateUnsub = null }
    if (_engineReadyUnsub) { _engineReadyUnsub(); _engineReadyUnsub = null }
    // 注册新监听
    if (engine.onStateChange) {
      _engineStateUnsub = engine.onStateChange(() => renderSidebar(sidebar))
    }
    if (engine.onReadyChange) {
      _engineReadyUnsub = engine.onReadyChange(() => {
        renderSidebar(sidebar)
        ensureOpenclawRuntimeHooks(engine)
      })
    }
  }

  // 引擎切换时：重新绑定状态监听 + 刷新侧边栏 + 隐藏/同步非当前引擎横幅与拦截层
  onEngineChange((engine) => {
    bindEngineListeners(engine)
    syncFloorBlocker()
    ensureOpenclawRuntimeHooks(engine)
    renderSidebar(sidebar)
  })

  ensureWebSession.then(() => {
    if (getActiveEngineId() === 'openclaw') {
      _openclawInstanceLoaded = true
      return loadActiveInstance()
    }
    return Promise.resolve()
  }).then(async () => {
    const engine = getActiveEngine()
    if (!engine) return

    // 立即显示骨架屏，避免 boot() 期间内容区空白
    if (!content.querySelector('.page')) {
      content.innerHTML = `<div class="page" style="padding:32px">
        <div class="skeleton-line" style="width:200px;height:28px;margin-bottom:24px"></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px;margin-bottom:20px">
          ${[1,2,3].map(() => '<div class="card"><div class="card-body" style="padding:16px"><div class="skeleton-line" style="width:60%;height:12px;margin-bottom:10px"></div><div class="skeleton-line" style="width:80%;height:20px"></div></div></div>').join('')}
        </div>
        <div class="card"><div class="card-body" style="padding:20px"><div class="skeleton-line" style="width:40%;height:16px;margin-bottom:16px"></div><div class="skeleton-line" style="height:36px"></div></div></div>
      </div>`
    }

    // 引擎启动（检测安装状态 + 初始化轮询等）
    await engine.boot()

    // 重新渲染侧边栏（引擎检测完成后状态已更新）
    renderSidebar(sidebar)

    // 监听引擎状态变化（如 setup 完成后 ready 变为 true），自动刷新侧边栏
    bindEngineListeners(getActiveEngine() || engine)

    if (needsInitialEngineChoice() && engine.isReady()) {
      await adoptActiveEngineSelection({ choice: 'auto-detected' })
      renderSidebar(sidebar)
    }

    // Switch-First：默认落地 /apps；保留空 hash 时进入工具台，不把新用户强行锁在 /engine-select 或 /setup
    const currentHash = window.location.hash.slice(1) || ''
    if (!currentHash) {
      navigate('/apps')
    }

    // Gateway 横幅（始终挂载一次，内部按当前路由与引擎实时判断显隐）
    setupGatewayBanner()

    // 若当前激活且已就绪的是 OpenClaw，则绑定其专属运行时钩子
    ensureOpenclawRuntimeHooks(getActiveEngine() || engine)
  })
}

async function autoConnectWebSocket() {
  try {
    const inst = getActiveInstance()
    console.log(`[main] 自动连接 WebSocket (实例: ${inst.name})...`)
    const config = await api.readOpenclawConfig()
    const port = config?.gateway?.port || 18789
    const rawToken = config?.gateway?.auth?.token
    const token = (typeof rawToken === 'string') ? rawToken : ''
    const rawPassword = config?.gateway?.auth?.password
    const password = (typeof rawPassword === 'string') ? rawPassword : ''

    // 启动前先确保设备已配对 + allowedOrigins 已写入，无需用户手动操作。
    // 不在这里自动重启 Gateway：Windows 上手动启动的 Gateway 会被 stop/restart 打断。
    let needReload = false
    try {
      const pairResult = await api.autoPairDevice()
      console.log('[main] 设备配对 + origins 已就绪:', pairResult)
    } catch (pairErr) {
      console.warn('[main] autoPairDevice 失败（非致命）:', pairErr)
    }

    // 确保模型配置包含 vision 支持（input: ["text", "image"]）
    try {
      const patched = await api.patchModelVision()
      if (patched) {
        console.log('[main] 已为模型添加 vision 支持')
        needReload = true
      }
    } catch (visionErr) {
      console.warn('[main] patchModelVision 失败（非致命）:', visionErr)
    }

    // 统一 reload Gateway（配对 origins + vision patch 合并为一次 reload）
    if (needReload && isTauriRuntime()) {
      try {
        await api.reloadGateway()
        console.log('[main] Gateway 已重载')
      } catch (reloadErr) {
        console.warn('[main] reloadGateway 失败（非致命）:', reloadErr)
      }
    } else if (needReload) {
      console.log('[main] Web/headless 模式跳过自动 reload Gateway')
    }

    // TCP 端口就绪探测：等待 Gateway 端口可达后再发起 WS 连接（仅 Tauri 桌面端）
    if (isTauriRuntime()) {
      const probeStart = Date.now()
      const probeTimeout = 3000
      let portReady = false
      while (Date.now() - probeStart < probeTimeout) {
        try {
          portReady = await api.probeGatewayPort()
          if (portReady) break
        } catch {}
        await new Promise(r => setTimeout(r, 300))
      }
      if (!portReady) {
        console.warn(`[main] Gateway 端口 ${port} 在 ${probeTimeout / 1000}s 内未就绪，仍尝试连接`)
      }
    }

    let host
    const inst2 = getActiveInstance()
    if (inst2.type !== 'local' && inst2.endpoint) {
      try {
        const url = new URL(inst2.endpoint)
        host = `${url.hostname}:${inst2.gatewayPort || port}`
      } catch {
        host = isTauriRuntime() ? `127.0.0.1:${port}` : location.host
      }
    } else {
      host = isTauriRuntime() ? `127.0.0.1:${port}` : location.host
    }
    wsClient.connect(host, token, { password })
    console.log(`[main] WebSocket 连接已启动 -> ${host}${password ? ' (password mode)' : ''}`)
  } catch (e) {
    console.error('[main] 自动连接 WebSocket 失败:', e)
  }
}

function setupGatewayBanner() {
  const banner = document.getElementById('gw-banner')
  if (!banner) return

  function renderStartFailure(error, message = t('dashboard.startFail')) {
    const errMsg = String(error?.message || error || '').slice(0, 800)
    banner.classList.remove('gw-banner-hidden')
    banner.innerHTML = `
      <div class="gw-banner-content" style="flex-wrap:wrap">
        <span class="gw-banner-icon">${statusIcon('warning', 16)}</span>
        <span>${message}</span>
        <button class="btn btn-sm btn-secondary" id="btn-gw-retry" style="margin-left:auto">${t('dashboard.retry')}</button>
        <button class="btn btn-sm btn-ghost" id="btn-gw-details">${t('services.gatewayDiagnosticsTitle')}</button>
        <a class="btn btn-sm btn-ghost" href="#/logs">${t('sidebar.logs')}</a>
      </div>
      ${errMsg ? `<div style="font-size:11px;opacity:0.75;margin-top:4px;font-family:monospace;white-space:pre-wrap;word-break:break-word">${escapeHtml(errMsg)}</div>` : ''}
    `
    banner.querySelector('#btn-gw-retry')?.addEventListener('click', () => {
      update(false)
      queueMicrotask(() => banner.querySelector('#btn-gw-start')?.click())
    })
    banner.querySelector('#btn-gw-details')?.addEventListener('click', () => {
      showGatewayStartDiagnostics(error).catch(err => console.error('[banner] diagnostics failed:', err))
    })
  }

  let _lastRunning = true
  let _lastForeign = false

  function update(running, foreign) {
    _lastRunning = running
    _lastForeign = foreign
    // 非 OpenClaw 引擎或 Switch-First 主工作台视图下不展示 OpenClaw 外部 Gateway 横幅
    if (!canShowGatewayBanner()) {
      banner.classList.add('gw-banner-hidden')
      return
    }
    if (running || sessionStorage.getItem('gw-banner-dismissed')) {
      banner.classList.add('gw-banner-hidden')
      return
    }
    banner.classList.remove('gw-banner-hidden')

    if (foreign) {
      // Gateway 在运行但属于外部实例 —— 显示认领按钮
      banner.innerHTML = `
        <div class="gw-banner-content">
          <span class="gw-banner-icon">${statusIcon('warning', 16)}</span>
          <span>${t('dashboard.foreignGatewayBanner')}</span>
          <button class="btn btn-sm btn-secondary" id="btn-gw-claim" style="margin-left:auto">${t('dashboard.claimGateway')}</button>
          <a class="btn btn-sm btn-ghost" href="#/services">${t('sidebar.services')}</a>
          <button class="gw-banner-close" id="btn-gw-dismiss" title="${t('common.close')}">&times;</button>
        </div>
      `
      banner.querySelector('#btn-gw-dismiss')?.addEventListener('click', () => {
        banner.classList.add('gw-banner-hidden')
        sessionStorage.setItem('gw-banner-dismissed', '1')
      })
      banner.querySelector('#btn-gw-claim')?.addEventListener('click', async (e) => {
        const btn = e.target
        btn.disabled = true
        btn.textContent = t('common.processing')
        try {
          await api.claimGateway()
          // 认领后立刻刷新全局状态
          const { refreshGatewayStatus } = await import('./lib/app-state.js')
          await refreshGatewayStatus()
        } catch (err) {
          btn.disabled = false
          btn.textContent = t('dashboard.claimGateway')
          console.error('[banner] claim failed:', err)
        }
      })
      return
    }

    // Gateway 未运行 —— 显示启动按钮
    banner.innerHTML = `
      <div class="gw-banner-content">
        <span class="gw-banner-icon">${statusIcon('info', 16)}</span>
        <span>${t('dashboard.controlUINotRunning')}</span>
        <button class="btn btn-sm btn-secondary" id="btn-gw-start" style="margin-left:auto">${t('dashboard.startBtn')}</button>
        <a class="btn btn-sm btn-ghost" href="#/services">${t('sidebar.services')}</a>
        <button class="gw-banner-close" id="btn-gw-dismiss" title="${t('common.close')}">&times;</button>
      </div>
    `
    banner.querySelector('#btn-gw-dismiss')?.addEventListener('click', () => {
      banner.classList.add('gw-banner-hidden')
      sessionStorage.setItem('gw-banner-dismissed', '1')
    })
    banner.querySelector('#btn-gw-start')?.addEventListener('click', async (e) => {
        const btn = e.target
        btn.disabled = true
        btn.classList.add('btn-loading')
        btn.textContent = t('dashboard.starting')
        try {
          await api.startService('ai.openclaw.gateway')
        } catch (err) {
          if (isForeignGatewayError(err)) {
            await openGatewayConflict(err)
            update(false)
            return
          }
          renderStartFailure(err)
          await showGatewayStartDiagnostics(err)
          return
        }
        // 轮询等待实际启动
        const t0 = Date.now()
        while (Date.now() - t0 < 30000) {
          try {
            const s = await api.getServicesStatus()
            const gw = s?.find?.(x => x.label === 'ai.openclaw.gateway') || s?.[0]
            if (gw?.running) { update(true); return }
          } catch {}
          const sec = Math.floor((Date.now() - t0) / 1000)
          btn.textContent = `${t('dashboard.starting')} ${sec}s`
          await new Promise(r => setTimeout(r, 1500))
        }
        // 超时后尝试获取日志帮助排查
        let logHint = ''
        try {
          invalidate('read_log_tail')
          const logs = await api.readLogTail('gateway-err', 20)
          if (logs?.trim()) logHint = logs.trim().split('\n').slice(-12).join('\n')
        } catch {}
        const timeoutError = new Error([t('dashboard.startTimeout'), logHint].filter(Boolean).join('\n\n'))
        renderStartFailure(timeoutError, t('dashboard.startTimeout'))
        await showGatewayStartDiagnostics(timeoutError)
      })
  }

  update(isGatewayRunning(), isGatewayForeign())
  onGatewayChange(update)
  window.addEventListener('hashchange', () => update(_lastRunning, _lastForeign))
  // 引擎切换时刷新横幅（Hermes 模式隐藏，OpenClaw 模式按 Gateway 状态显示）
  onEngineChange(() => update(isGatewayRunning(), isGatewayForeign()))
}

/** OpenClaw Gateway 横幅（含守护恢复）只属于 OpenClaw 深度页，绝不覆盖 Switch Hub 与其他引擎工作台 */
function canShowGatewayBanner() {
  const route = currentRoutePath()
  return getActiveEngineId() === 'openclaw'
    && resolveEngineIdByRoute(route) === 'openclaw'
    && !isSwitchHubRoute(route)
}

function showGuardianRecovery() {
  const banner = document.getElementById('gw-banner')
  if (!banner || !canShowGatewayBanner()) return
  banner.classList.remove('gw-banner-hidden')
  banner.innerHTML = `
    <div class="gw-banner-content" style="flex-wrap:wrap;gap:8px">
      <span class="gw-banner-icon">${statusIcon('warn', 16)}</span>
      <span>${t('dashboard.guardianFailed')}</span>
      <button class="btn btn-sm btn-primary" id="btn-gw-recover-fix" style="margin-left:auto">${t('dashboard.autoFix')}</button>
      <button class="btn btn-sm btn-secondary" id="btn-gw-recover-restart">${t('dashboard.retryStart')}</button>
      <a class="btn btn-sm btn-ghost" href="#/logs">${t('sidebar.logs')}</a>
    </div>
  `
  banner.querySelector('#btn-gw-recover-fix')?.addEventListener('click', async (e) => {
    const btn = e.target
    btn.disabled = true
    btn.textContent = t('dashboard.fixing')
    // 弹出修复弹窗
    const overlay = document.createElement('div')
    overlay.className = 'modal-overlay'
    overlay.innerHTML = `
      <div class="modal" style="max-width:560px">
        <div class="modal-title">${t('dashboard.fixModalTitle')}</div>
        <div style="font-size:var(--font-size-sm);color:var(--text-secondary);margin-bottom:12px">
          ${t('dashboard.fixModalDesc')}
        </div>
        <div id="fix-log" style="font-family:var(--font-mono);font-size:11px;background:var(--bg-tertiary);padding:12px;border-radius:var(--radius-md);max-height:300px;overflow-y:auto;white-space:pre-wrap;line-height:1.6;color:var(--text-secondary)">${t('dashboard.fixRunning')}\n</div>
        <div id="fix-status" style="margin-top:12px;font-size:var(--font-size-sm);font-weight:600"></div>
        <div class="modal-actions" style="margin-top:16px">
          <button class="btn btn-secondary btn-sm" id="fix-close" style="display:none">${t('common.close')}</button>
        </div>
      </div>
    `
    document.body.appendChild(overlay)
    const logEl = overlay.querySelector('#fix-log')
    const statusEl = overlay.querySelector('#fix-status')
    const closeBtn = overlay.querySelector('#fix-close')
    closeBtn.onclick = () => overlay.remove()

    try {
      const result = await api.doctorFix()
      const output = result?.stdout || result?.output || JSON.stringify(result, null, 2)
      logEl.textContent = output || t('dashboard.fixDoneNoOutput')
      logEl.scrollTop = logEl.scrollHeight
      if (result?.errors) {
        statusEl.innerHTML = `<span style="color:var(--warning)">${t('dashboard.fixDoneWarning')}${escapeHtml(String(result.errors).slice(0, 200))}</span>`
      } else {
        statusEl.innerHTML = `<span style="color:var(--success)">${t('dashboard.fixDoneRestarting')}</span>`
        resetAutoRestart()
        try {
          await api.startService('ai.openclaw.gateway')
          statusEl.innerHTML = `<span style="color:var(--success)">${t('dashboard.fixDoneRestarted')}</span>`
        } catch (err) {
          if (isForeignGatewayError(err)) await openGatewayConflict(err)
          statusEl.innerHTML = `<span style="color:var(--warning)">${t('dashboard.fixDoneRestartFail')}</span>`
        }
      }
    } catch (err) {
      logEl.textContent += '\n❌ ' + (err.message || String(err))
      statusEl.innerHTML = `<span style="color:var(--error)">${t('dashboard.fixFailed')}${escapeHtml(String(err.message || err).slice(0, 200))}</span>`
    }
    closeBtn.style.display = ''
    btn.textContent = t('dashboard.autoFix')
    btn.disabled = false
  })
  banner.querySelector('#btn-gw-recover-restart')?.addEventListener('click', async (e) => {
    const btn = e.target
    btn.disabled = true
    btn.textContent = t('dashboard.fixing')
    resetAutoRestart()
    try {
      await api.startService('ai.openclaw.gateway')
      btn.textContent = t('dashboard.startSent')
    } catch (err) {
      if (isForeignGatewayError(err)) await openGatewayConflict(err)
      btn.textContent = t('dashboard.retryStart')
      btn.disabled = false
    }
  })
}

// === 全局版本更新检测 ===
const UPDATE_CHECK_INTERVAL = 30 * 60 * 1000 // 30 分钟
const ANNOUNCEMENT_CHECK_INTERVAL = 30 * 60 * 1000 // 30 分钟
let _updateCheckTimer = null
let _announcementCheckTimer = null

async function checkGlobalUpdate() {
  try {
    const [panelResult, versionResult] = await Promise.allSettled([
      api.checkPanelUpdate(),
      getInstalledAppVersion(),
    ])
    const panelInfo = panelResult.status === 'fulfilled' ? panelResult.value : null
    const installedVersion = versionResult.status === 'fulfilled' ? versionResult.value : APP_VERSION

    const panelLatest = panelInfo?.latest || ''
    const hasFullInstallerUpdate = !!panelLatest && compareVersions(panelLatest, installedVersion) > 0
    if (!hasFullInstallerUpdate) return

    const ver = panelLatest

    // 用户已忽略过该版本，不再打扰
    const dismissed = localStorage.getItem('clawpanel_update_dismissed')
    if (dismissed === ver) return
    if (sessionStorage.getItem(`clawpanel_update_seen_session_${ver}`) === '1') return

    showInstallerUpdateModal({ panelInfo, latest: ver, installedVersion })
  } catch {
    // 检查失败静默忽略
  }
}

async function openInstallerUpdateDialog(options = {}) {
  const panelInfo = options.panelInfo || await api.checkPanelUpdate()
  const installedVersion = options.installedVersion || await getInstalledAppVersion()
  const latest = options.latest || panelInfo?.latest || ''
  if (!latest) return false
  if (!options.force && compareVersions(latest, installedVersion) <= 0) return false

  showInstallerUpdateModal({ panelInfo, latest, installedVersion })
  return true
}

window.addEventListener('clawpanel:show-installer-update', (event) => {
  openInstallerUpdateDialog({ ...(event.detail || {}), force: true }).catch(() => {
    toast(t('about.checkUpdateFailed'), 'error')
  })
})

async function checkSiteAnnouncements() {
  await refreshSiteMessageCenter({ auto: true })
}

function startUpdateChecker() {
  // Web 模式：浏览器每次刷新都拿最新前端，前端热更新无意义；跳过避免 404 噪音
  if (!isTauri) return
  // 启动后 5 秒检查一次
  setTimeout(checkGlobalUpdate, 5000)
  // 之后每 30 分钟检查一次
  _updateCheckTimer = setInterval(checkGlobalUpdate, UPDATE_CHECK_INTERVAL)
}

function startAnnouncementChecker() {
  setTimeout(checkSiteAnnouncements, 8000)
  _announcementCheckTimer = setInterval(checkSiteAnnouncements, ANNOUNCEMENT_CHECK_INTERVAL)
}

// 启动：先检查后端 → 认证 → 加载应用
;(async () => {
  await i18nReady
  // Web 模式：先检测后端是否在线（不在线则显示提示，不加载应用）
  if (!isTauri) {
    const backendOk = await checkBackendHealth()
    if (!backendOk) {
      showBackendDownOverlay()
      return
    }
  }

  const auth = await checkAuth()
  if (!auth.ok) await showLoginOverlay(auth.defaultPw, auth)
  try {
    await boot()
    window._bootDone = true
  } catch (bootErr) {
    window._bootDone = true
    console.error('[main] boot() 失败:', bootErr)
    _hideSplash()
    const app = document.getElementById('app')
    if (app) {
      app.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;padding:20px;text-align:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:var(--bg-primary);color:var(--text-primary)">
        <div style="font-size:48px;margin-bottom:16px">⚠️</div>
        <div style="font-size:18px;font-weight:600;margin-bottom:8px;color:var(--text-primary)">${escapeHtml(t('common.pageLoadFailed'))}</div>
        <div style="font-size:13px;color:var(--text-secondary);max-width:400px;line-height:1.6;margin-bottom:16px">${escapeHtml(String(bootErr?.message || bootErr))}</div>
        <button type="button" id="btn-boot-reload" style="padding:8px 20px;border-radius:8px;border:none;background:var(--accent, #6366f1);color:var(--text-inverse, #fff);font-size:13px;cursor:pointer">${escapeHtml(t('common.reloadRetry'))}</button>
        <div style="margin-top:24px;font-size:11px;color:var(--text-tertiary)">${escapeHtml(t('common.pageLoadFailedHint'))}<br><a href="https://github.com/qingchencloud/clawpanel/issues" target="_blank" rel="noopener noreferrer" style="color:var(--accent, #6366f1)">GitHub Issues</a></div>
      </div>`
      app.querySelector('#btn-boot-reload')?.addEventListener('click', () => location.reload())
    }
  }
  initSiteMessageCenter({
    fetcher: () => api.checkSiteAnnouncements(getLang()),
  })
  startUpdateChecker()
  startAnnouncementChecker()

  // 初始化全局 AI 助手浮动按钮（延迟加载，不阻塞启动）
  setTimeout(async () => {
    const { initAIFab, registerPageContext, openAIDrawerWithError } = await import('./components/ai-drawer.js')
    initAIFab()

    // 注册各页面上下文提供器
    registerPageContext('/chat-debug', async () => {
      const { isOpenclawReady, isGatewayRunning } = await import('./lib/app-state.js')
      const { wsClient } = await import('./lib/ws-client.js')
      const { api } = await import('./lib/tauri-api.js')
      const lines = ['## 系统诊断快照']
      lines.push(`- OpenClaw: ${isOpenclawReady() ? '就绪' : '未就绪'}`)
      lines.push(`- Gateway: ${isGatewayRunning() ? '运行中' : '未运行'}`)
      lines.push(`- WebSocket: ${wsClient.connected ? '已连接' : '未连接'}`)
      try {
        const node = await api.checkNode()
        lines.push(`- Node.js: ${node?.version || '未知'}`)
      } catch {}
      try {
        const ver = await api.getVersionInfo()
        lines.push(`- 版本: 当前 ${ver?.current || '?'} / 推荐 ${ver?.recommended || '?'} / 最新 ${ver?.latest || '?'}${ver?.ahead_of_recommended ? ' / 当前版本高于推荐版' : ''}`)
      } catch {}
      return { detail: lines.join('\n') }
    })

    registerPageContext('/services', async () => {
      const { isGatewayRunning } = await import('./lib/app-state.js')
      const { api } = await import('./lib/tauri-api.js')
      const lines = ['## 服务状态']
      lines.push(`- Gateway: ${isGatewayRunning() ? '运行中' : '未运行'}`)
      try {
        const svc = await api.getServicesStatus()
        if (svc?.[0]) {
          lines.push(`- CLI: ${svc[0].cli_installed ? '已安装' : '未安装'}`)
          lines.push(`- PID: ${svc[0].pid || '无'}`)
        }
      } catch {}
      return { detail: lines.join('\n') }
    })

    registerPageContext('/gateway', async () => {
      const { api } = await import('./lib/tauri-api.js')
      try {
        const config = await api.readOpenclawConfig()
        const gw = config?.gateway || {}
        const lines = ['## Gateway 配置']
        lines.push(`- 端口: ${gw.port || 18789}`)
        lines.push(`- 模式: ${gw.mode || 'local'}`)
        lines.push(`- Token: ${gw.auth?.token ? '已设置' : '未设置'}`)
        if (gw.controlUi?.allowedOrigins) lines.push(`- Origins: ${JSON.stringify(gw.controlUi.allowedOrigins)}`)
        return { detail: lines.join('\n') }
      } catch { return null }
    })

    registerPageContext('/setup', () => {
      return { detail: '用户正在进行 OpenClaw 初始安装，请帮助检查 Node.js 环境和网络状况' }
    })

    // 挂到全局，供安装/升级失败时调用
    window.__openAIDrawerWithError = openAIDrawerWithError
  }, 500)
})()
