/**
 * 完整安装包更新弹窗
 * 负责更新日志规范化与安全渲染、桌面端一键在线更新（下载进度 / 取消 / SHA-256 校验 / 启动安装器），
 * 以及 Web / 不支持环境下的浏览器下载兜底。
 */
import { api, isTauriRuntime, safeTauriListen } from '../lib/tauri-api.js'
import { t } from '../lib/i18n.js'
import { renderMarkdown } from '../lib/markdown.js'

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'
const INSTALLER_BROWSER_FALLBACK_URL = 'https://claw.qt.cool'

/** HTML 转义，防止 XSS 注入 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeVersion(value) {
  return String(value || '').trim().replace(/^v/i, '')
}

/** 仅允许官网与 GitHub 的 HTTPS 外链，避免开放重定向 / 伪协议 */
function safeExternalHref(raw, fallback = INSTALLER_BROWSER_FALLBACK_URL) {
  try {
    const url = new URL(String(raw || '').trim() || fallback, INSTALLER_BROWSER_FALLBACK_URL)
    const host = url.hostname.toLowerCase()
    if (host === 'claw.qt.cool' || host === 'www.claw.qt.cool') {
      url.protocol = 'https:'
      return url.toString()
    }
    if ((host === 'github.com' || host === 'www.github.com' || host === 'api.github.com') && url.protocol === 'https:') {
      return url.toString()
    }
  } catch {}
  return fallback
}

/** 安装包在线下载地址必须为官网或 GitHub 的 HTTPS 地址 */
function isAllowedInstallerDownloadUrl(raw) {
  try {
    const url = new URL(String(raw || '').trim())
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === 'claw.qt.cool' || host === 'www.claw.qt.cool' || host === 'github.com' || host === 'www.github.com'
  } catch {
    return false
  }
}

function getInstallerAsset(panelInfo) {
  const asset = panelInfo?.recommendedAsset
  return asset && typeof asset === 'object' ? asset : null
}

function getInstallerUrl(panelInfo) {
  return safeExternalHref(
    panelInfo?.recommendedAsset?.downloadUrl || panelInfo?.downloadUrl || INSTALLER_BROWSER_FALLBACK_URL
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

/** Windows 安装器与 Linux AppImage 可自动退出当前应用；macOS dmg / Linux deb / rpm 由用户手动完成安装 */
function platformSupportsAutoExit(asset) {
  const platform = String(asset?.platform || '').toLowerCase()
  const fileType = String(asset?.fileType || '').toLowerCase()
  const name = String(asset?.name || '').toLowerCase()
  if (platform === 'windows' || fileType === 'exe' || fileType === 'msi' || name.endsWith('.exe') || name.endsWith('.msi')) return true
  // Linux AppImage 可独立启动新进程，支持启动后退出旧应用；deb / rpm 交给系统包管理器，保持应用打开
  return platform === 'linux' && (fileType === 'appimage' || name.endsWith('.appimage'))
}

function normalizePublishedDate(value) {
  const match = String(value || '').match(/(\d{4}-\d{2}-\d{2})/)
  return match ? match[1] : ''
}

function errorMessage(error) {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (typeof error === 'object') return String(error.message || error.error || '')
  return String(error)
}

function isCancelledError(error) {
  if (!error) return false
  if (typeof error === 'object') {
    const code = String(error.code || '').toLowerCase()
    if (error.cancelled === true || code === 'cancelled' || code === 'canceled' || code === 'aborted') return true
  }
  return /cancel|已取消|取消下载|abort/i.test(errorMessage(error))
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue
    const num = Number(value)
    if (Number.isFinite(num)) return num
  }
  return null
}

/**
 * 判断当前是否可走桌面端一键在线更新：
 * 必须同时满足 ① 处于 Tauri 运行时 ② 推荐安装包有文件名 ③ 下载地址为官网 / GitHub 的 HTTPS 地址
 */
export function canUseOnlineInstallerUpdate({ isTauri, panelInfo } = {}) {
  if (isTauri !== true) return false
  const asset = getInstallerAsset(panelInfo)
  if (!asset) return false
  const name = String(asset.name || '').trim()
  if (!name) return false
  return isAllowedInstallerDownloadUrl(asset.downloadUrl)
}

/* ==================== 更新日志 Markdown 规范化与安全渲染 ==================== */

/**
 * 解析单行版本发布标题，例如：
 *   ## [1.0.2] - 2027-01-02
 *   # [1.0.2](https://github.com/.../compare/v1.0.1...v1.0.2) - 2027-01-02
 *   ## v1.0.2
 *   ### 1.0.2 (2027-01-02)
 * 标题剩余部分必须是纯版本号（可带日期），避免误伤普通文案标题。
 */
function parseReleaseHeadingLine(line, allowBareTitle = false) {
  const raw = String(line || '').trim()
  const match = raw.match(/^#{1,4}\s+(.+?)\s*$/)
  if (!match && !allowBareTitle) return null
  // 裸标题仅接受非列表、非引用行，避免把正文中的 '- 1.0.2' 误判为发布标题
  if (!match && /^[-*+>]\s/.test(raw)) return null
  let title = match ? match[1].trim() : raw
  const linked = title.match(/^\[([^\]]+)\]\(([^)]*)\)\s*(.*)$/)
  if (linked) title = `${linked[1]} ${linked[3] || ''}`.trim()
  let releaseDate = ''
  const dateMatch = title.match(/[（(]?\s*(\d{4}-\d{2}-\d{2})\s*[)）]?/)
  if (dateMatch) releaseDate = dateMatch[1]
  let rest = title
    .replace(/[（(]?\s*\d{4}-\d{2}-\d{2}\s*[)）]?/g, ' ')
    .replace(/[-–—|·:]+/g, ' ')
    .trim()
  if (!rest) return null
  let version = ''
  if (rest.startsWith('[')) {
    const bracketed = rest.match(/^\[([^\]]+)\]\s*(.*)$/)
    if (!bracketed) return null
    version = bracketed[1].trim()
    rest = (bracketed[2] || '').trim()
  } else {
    const tokens = rest.split(/\s+/)
    version = tokens.shift() || ''
    rest = tokens.join(' ').trim()
  }
  version = normalizeVersion(version)
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return null
  if (rest) return null
  return { version, releaseDate }
}

/**
 * 规范化更新日志 Markdown：剥离与弹窗标题重复的顶层版本标题，并提取发布日期。
 * 若日志包含多个版本段落，只剥离当前发布段落（匹配 latestVersion 的标题，缺省时取首个版本标题），
 * 其余历史版本标题原样保留。
 */
export function normalizeReleaseNotesMarkdown(markdown, latestVersion) {
  const raw = String(markdown ?? '').replace(/\r\n?/g, '\n')
  if (!raw.trim()) return { body: '', releaseDate: '' }
  const lines = raw.split('\n')
  const target = normalizeVersion(latestVersion)

  // 跳过开头空行与常见文档级标题（# Changelog / # 更新日志）
  let start = 0
  while (start < lines.length && !lines[start].trim()) start += 1
  if (start < lines.length && /^#\s+(?:changelog|release notes|更新日志|更新日誌|更新紀錄)\s*$/i.test(lines[start].trim())) {
    start += 1
    while (start < lines.length && !lines[start].trim()) start += 1
  }
  if (start >= lines.length) return { body: '', releaseDate: '' }

  // 优先寻找与当前版本匹配的发布标题；没有指定版本时取第一个版本标题
  let headingIndex = -1
  let headingInfo = null
  const firstHeadingIndex = start
  const firstHeading = parseReleaseHeadingLine(lines[firstHeadingIndex], true)
  for (let i = start; i < lines.length; i += 1) {
    const info = parseReleaseHeadingLine(lines[i])
    if (!info) continue
    if (!target || info.version === target) {
      headingIndex = i
      headingInfo = info
      break
    }
  }
  // 指定版本标题不在开头时仍取其冗余标题；找不到匹配版本时退回首个版本标题（通用版本标题容错）
  if (headingIndex === -1 && firstHeading) {
    headingIndex = firstHeadingIndex
    headingInfo = firstHeading
  }
  if (headingIndex === -1 || !headingInfo) {
    return { body: lines.slice(start).join('\n').trim(), releaseDate: '' }
  }

  const removed = new Set([headingIndex])
  let releaseDate = headingInfo.releaseDate || ''
  // 兼容 `## v1.0.2` 下一行单独写日期的情况
  let next = headingIndex + 1
  while (next < lines.length && !lines[next].trim()) next += 1
  if (!releaseDate && next < lines.length) {
    const dateOnly = lines[next].trim().match(/^[（(]?\s*(\d{4}-\d{2}-\d{2})\s*[)）]?$/)
    if (dateOnly) {
      releaseDate = dateOnly[1]
      removed.add(next)
    }
  }
  const body = lines.filter((_, index) => !removed.has(index)).join('\n').trim()
  return { body, releaseDate }
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<(script|style|iframe|object|embed|svg|math|template)[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|ul|ol|h[1-6]|tr|pre|blockquote|table)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]*>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function decodeBasicEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&amp;/gi, '&')
}

/**
 * 严格清洗更新日志 HTML：仅保留白名单标签，移除 on* / style 等危险属性，
 * 并将外链限制为 safeExternalHref 允许的域名且补充 rel="noopener noreferrer"。
 * 在无 DOMParser 的环境（如 Node 单测）中退化为纯文本转义，绝不透传原始 HTML。
 */
export function sanitizeReleaseNotesHtml(html) {
  const source = String(html || '')
  if (!source) return ''
  if (typeof DOMParser === 'undefined') {
    return escapeHtml(decodeBasicEntities(htmlToPlainText(source)))
  }
  const doc = new DOMParser().parseFromString(`<div>${source}</div>`, 'text/html')
  const root = doc.body.firstElementChild
  if (!root) return ''
  const allowedTags = new Set([
    'A', 'BLOCKQUOTE', 'BR', 'CODE', 'DEL', 'DIV', 'EM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HR', 'INS', 'KBD', 'LI', 'OL', 'P', 'PRE', 'SPAN', 'STRONG', 'TABLE', 'TBODY', 'TD',
    'TH', 'THEAD', 'TR', 'UL',
  ])
  const blockedTags = new Set(['EMBED', 'IFRAME', 'MATH', 'OBJECT', 'SCRIPT', 'STYLE', 'SVG', 'TEMPLATE'])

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
      // 仅保留必要属性：链接 href/title 与代码高亮 class，其余（on*、style、src 等）全部移除
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        const keep = (child.tagName === 'A' && (name === 'href' || name === 'title'))
          || ((child.tagName === 'CODE' || child.tagName === 'PRE' || child.tagName === 'SPAN') && name === 'class')
        if (!keep) child.removeAttribute(attr.name)
      }
      if (child.tagName === 'A') {
        const href = child.getAttribute('href') || ''
        const safe = safeExternalHref(href, '')
        if (safe) {
          child.setAttribute('href', safe)
          child.setAttribute('target', '_blank')
          child.setAttribute('rel', 'noopener noreferrer')
        } else {
          child.removeAttribute('href')
          child.removeAttribute('target')
          child.removeAttribute('rel')
        }
      }
      walk(child)
    }
  }

  walk(root)
  return root.innerHTML
}

/** 渲染更新日志：先剥离冗余版本标题，再经 Markdown 渲染与严格清洗 */
export function renderReleaseNotesMarkdown(markdown, latestVersion) {
  const { body } = normalizeReleaseNotesMarkdown(markdown, latestVersion)
  if (!body) return ''
  const rendered = renderMarkdown(body)
  if (typeof DOMParser === 'undefined') {
    // 无 DOM 环境退化为转义纯文本，避免直接输出未清洗 HTML
    return escapeHtml(decodeBasicEntities(htmlToPlainText(rendered)))
  }
  return sanitizeReleaseNotesHtml(rendered)
}

/* ==================== 弹窗 ==================== */

let _cleanupActiveInstallerModal = null
let _activeInstallerModalToken = 0

/**
 * 打开完整安装包更新弹窗。
 * @param {object} options
 * @param {object} options.panelInfo 面板更新信息（含 recommendedAsset / releaseNotes 等）
 * @param {string} options.latest 最新版本号
 * @param {string} options.installedVersion 当前已安装版本号
 * @param {boolean} [options.autoStart=false] 是否在挂载后自动开始桌面端在线更新
 * @returns {Function|null} 关闭并清理弹窗的函数
 */
export function showInstallerUpdateModal({ panelInfo, latest, installedVersion, autoStart = false, titleHtml = '' } = {}) {
  if (typeof document === 'undefined') return null
  if (_cleanupActiveInstallerModal) {
    try { _cleanupActiveInstallerModal() } catch {}
    _cleanupActiveInstallerModal = null
  }
  const previousOverlay = document.getElementById('installer-update-overlay')
  if (previousOverlay) previousOverlay.remove()

  const modalToken = ++_activeInstallerModalToken
  const latestVersion = String(latest || panelInfo?.latest || '').trim()
  const currentVersion = String(installedVersion || APP_VERSION)
  // 默认由组件自行转义标题；允许调用方传入已转义的标题文本（保持与主入口一致）
  const modalTitle = String(titleHtml || '').trim() || escapeHtml(t('about.versionAvailable', { version: latestVersion }))
  const asset = getInstallerAsset(panelInfo)
  const canUseOnline = canUseOnlineInstallerUpdate({ isTauri: isTauriRuntime(), panelInfo })
  const downloadUrl = getInstallerUrl(panelInfo)
  const githubUrl = getGitHubReleaseUrl(panelInfo)
  const assetName = String(asset?.name || '').trim() || t('about.downloadFullInstaller')
  const assetMeta = formatInstallerMeta(asset)
  const rawSize = Number(asset?.size)
  const expectedSize = Number.isFinite(rawSize) && rawSize > 0 ? rawSize : null
  const assetHash = String(asset?.sha256 || '').trim()
  const changelog = String(panelInfo?.releaseNotes || '').trim()
  const normalizedNotes = normalizeReleaseNotesMarkdown(changelog, latestVersion)
  const releaseDate = normalizedNotes.releaseDate || normalizePublishedDate(panelInfo?.publishedAt)
  const notesHtml = changelog ? renderReleaseNotesMarkdown(changelog, latestVersion) : ''
  const versionKey = latestVersion
  const sessionKey = versionKey ? `clawpanel_update_seen_session_${versionKey}` : ''
  const autoExit = platformSupportsAutoExit(asset)

  const state = {
    phase: 'idle', // idle | downloading | verifying | ready | launching | error | cancelled
    runId: 0,
    cancelling: false,
    path: '',
    error: '',
    downloaded: 0,
    total: expectedSize || 0,
    percent: null,
    speed: 0,
    verified: false,
    cached: false,
    launchLocked: false,
    autoExitTimer: null,
    completionHandledRun: 0,
    awaitingEventCompletion: false,
  }
  let disposed = false
  let subscribeGeneration = 0
  let unlisten = null
  let unlistenPending = null

  const sparklesIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.7 4.1L18 8.8l-4.3 1.7L12 14.6l-1.7-4.1L6 8.8l4.3-1.7L12 3z"/><path d="M18.5 14.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1z"/><path d="M5.2 13.6l.7 1.6 1.6.7-1.6.7-.7 1.6-.7-1.6-1.6-.7 1.6-.7.7-1.6z"/></svg>`
  const downloadIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>`

  const overlay = document.createElement('div')
  overlay.id = 'installer-update-overlay'
  overlay.className = 'modal-overlay installer-update-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-labelledby', 'installer-update-title')
  overlay.innerHTML = `
    <div class="modal installer-update-modal" tabindex="-1">
      <button type="button" class="installer-update-close" id="btn-installer-update-close" title="${escapeHtml(t('common.close'))}" aria-label="${escapeHtml(t('common.close'))}">&times;</button>
      <div class="installer-update-head">
        <div class="installer-update-icon" aria-hidden="true">${canUseOnline ? sparklesIcon : downloadIcon}</div>
        <div class="installer-update-title-wrap">
          <div class="installer-update-kicker">${escapeHtml(canUseOnline ? t('about.onlineUpdateKicker') : t('about.installerUpdateKicker'))}</div>
          <div class="installer-update-title" id="installer-update-title">${modalTitle}</div>
          <div class="installer-update-subtitle">${escapeHtml(canUseOnline ? t('about.onlineUpdateSubtitle') : t('about.installerUpdateSubtitle'))}</div>
        </div>
      </div>

      <div class="installer-update-summary">
        <div class="installer-update-summary-top">
          <div class="installer-update-version-flow" aria-label="${escapeHtml(t('about.currentAppVersion'))} → ${escapeHtml(t('about.latestAppVersion'))}">
            <span class="installer-update-version installer-update-version-old">v${escapeHtml(currentVersion)}</span>
            <span class="installer-update-version-arrow" aria-hidden="true">→</span>
            <span class="installer-update-version installer-update-version-new">v${escapeHtml(latestVersion)}</span>
          </div>
          ${assetHash ? `<span class="installer-update-sha-badge" title="SHA-256: ${escapeHtml(assetHash)}">SHA-256</span>` : ''}
        </div>
        <div class="installer-update-summary-asset">
          <span class="installer-update-asset-name" title="${escapeHtml(assetName)}">${escapeHtml(assetName)}</span>
          ${assetMeta ? `<span class="installer-update-asset-meta">${escapeHtml(assetMeta)}</span>` : ''}
        </div>
      </div>

      ${notesHtml ? `
        <div class="installer-update-notes">
          <div class="installer-update-notes-head">
            <span class="installer-update-section-title">${escapeHtml(t('about.releaseNotes'))}</span>
            ${releaseDate ? `<span class="installer-update-date-pill">${escapeHtml(releaseDate)}</span>` : ''}
          </div>
          <div class="installer-update-release-text installer-update-release-markdown">${notesHtml}</div>
        </div>
      ` : ''}

      <details class="installer-update-guide-details">
        <summary>${escapeHtml(t('about.manualInstallGuideToggle'))}</summary>
        <div class="installer-update-guide-body">
          <div class="installer-update-section-title">${escapeHtml(t('about.installerStepsTitle'))}</div>
          <ol>
            <li>${escapeHtml(t('about.installerStepDownload'))}</li>
            <li>${escapeHtml(t(getInstallerStepKey(asset)))}</li>
            <li>${escapeHtml(t('about.installerStepRestart'))}</li>
          </ol>
        </div>
      </details>

      <div class="installer-update-progress" id="installer-update-progress" hidden>
        <div class="installer-update-progress-head">
          <span class="installer-update-progress-stage" id="installer-update-progress-stage" role="status" aria-live="polite"></span>
          <span class="installer-update-progress-pills">
            <span class="installer-update-verified" id="installer-update-verified" hidden>✓ ${escapeHtml(t('about.checksumVerified'))}</span>
            <span class="installer-update-cached" id="installer-update-cached" hidden>${escapeHtml(t('about.cachedInstallerReady'))}</span>
          </span>
        </div>
        <div class="installer-update-progress-bar" id="installer-update-progressbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div class="installer-update-progress-fill" id="installer-update-progress-fill"></div>
        </div>
        <div class="installer-update-progress-meta">
          <span class="installer-update-progress-percent" id="installer-update-progress-percent"></span>
          <span id="installer-update-progress-bytes"></span>
          <span id="installer-update-progress-speed"></span>
        </div>
        <div class="installer-update-progress-error" id="installer-update-progress-error" hidden></div>
        <div class="installer-update-progress-actions" id="installer-update-progress-actions"></div>
      </div>

      <div class="installer-update-actions" id="installer-update-actions"></div>
    </div>
  `

  const closeBtn = overlay.querySelector('#btn-installer-update-close')
  const progressEl = overlay.querySelector('#installer-update-progress')
  const stageEl = overlay.querySelector('#installer-update-progress-stage')
  const verifiedEl = overlay.querySelector('#installer-update-verified')
  const cachedEl = overlay.querySelector('#installer-update-cached')
  const barEl = overlay.querySelector('#installer-update-progressbar')
  const fillEl = overlay.querySelector('#installer-update-progress-fill')
  const percentEl = overlay.querySelector('#installer-update-progress-percent')
  const bytesEl = overlay.querySelector('#installer-update-progress-bytes')
  const speedEl = overlay.querySelector('#installer-update-progress-speed')
  const errorEl = overlay.querySelector('#installer-update-progress-error')
  const progressActionsEl = overlay.querySelector('#installer-update-progress-actions')
  const actionsEl = overlay.querySelector('#installer-update-actions')
  const modal = overlay.querySelector('.installer-update-modal')

  /* ---------- 状态与渲染 ---------- */

  function canDismiss() {
    if (disposed) return false
    // 下载 / 校验期间禁止误触背景与 Esc 关闭，必须走“取消下载”
    if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'ready') return false
    // 启动安装器并准备退出期间保持锁定；非自动退出平台在启动完成后解锁
    if (state.phase === 'launching' && state.launchLocked) return false
    return true
  }

  function stageLabel() {
    switch (state.phase) {
      case 'downloading': return t('about.downloadingInstaller')
      case 'verifying': return t('about.verifyingInstaller')
      case 'ready': return state.cached ? t('about.cachedInstallerReady') : t('about.verifyingInstaller')
      case 'launching': return state.launchLocked ? t('about.launchingInstaller') : t('about.launchingInstallerKeepOpen')
      case 'cancelled': return t('about.downloadCancelled')
      case 'error': return t('about.onlineUpdateFailed', { reason: state.error || '未知错误' })
      default: return ''
    }
  }

  function progressActionsHtml() {
    const parts = []
    if (state.phase === 'error' || state.phase === 'cancelled' || state.phase === 'ready') {
      parts.push(`<button type="button" class="btn btn-secondary btn-sm" id="btn-installer-retry-download">${escapeHtml(t('about.retryDownload'))}</button>`)
      if (state.path) {
        parts.push(`<button type="button" class="btn btn-secondary btn-sm" id="btn-installer-open-folder">${escapeHtml(t('about.openInstallerFolder'))}</button>`)
      }
      parts.push(`<a class="btn btn-secondary btn-sm" id="btn-installer-browser-fallback" href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('about.browserDownloadFallback'))}</a>`)
    } else if (state.phase === 'launching' && !state.launchLocked) {
      if (state.path) {
        parts.push(`<button type="button" class="btn btn-secondary btn-sm" id="btn-installer-open-folder">${escapeHtml(t('about.openInstallerFolder'))}</button>`)
      }
    }
    return parts.join('')
  }

  function footerHtml() {
    if (state.phase === 'idle' || state.phase === 'error' || state.phase === 'cancelled') {
      const primary = state.phase === 'idle'
        ? (canUseOnline
          ? `<button type="button" class="btn btn-primary btn-sm" id="btn-installer-online-update" aria-label="${escapeHtml(t('about.updateNowOnline'))}">${escapeHtml(t('about.updateNowInstall'))}</button>`
          : `<a class="btn btn-primary btn-sm" id="btn-installer-update-download" href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('about.downloadRecommendedInstaller'))}</a>`)
        : ''
      return `
        <button type="button" class="btn btn-secondary btn-sm" id="btn-installer-update-later">${escapeHtml(t('about.remindLater'))}</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-installer-update-ignore">${escapeHtml(t('about.dismissVersion'))}</button>
        <a class="btn btn-secondary btn-sm" id="btn-installer-update-github" href="${escapeHtml(githubUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('about.downloadFromGitHub'))}</a>
        ${primary}
      `
    }
    if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'ready') {
      const disabled = state.phase !== 'downloading' || state.cancelling
      return `<button type="button" class="btn btn-secondary btn-sm" id="btn-installer-cancel-download" ${disabled ? 'disabled aria-disabled="true"' : ''}>${escapeHtml(t('about.cancelDownload'))}</button>`
    }
    if (state.phase === 'launching') {
      if (state.launchLocked) {
        return `<span class="installer-update-foot-hint" role="status"><span class="installer-update-spinner" aria-hidden="true"></span>${escapeHtml(t('about.launchingInstaller'))}</span>`
      }
      return `<button type="button" class="btn btn-secondary btn-sm" id="btn-installer-update-later">${escapeHtml(t('common.close'))}</button>`
    }
    return ''
  }

  function renderProgress() {
    const visible = ['downloading', 'verifying', 'ready', 'launching', 'error', 'cancelled'].includes(state.phase)
    if (progressEl) progressEl.hidden = !visible
    if (!visible) return
    if (stageEl) stageEl.textContent = stageLabel()
    if (verifiedEl) verifiedEl.hidden = !state.verified
    if (cachedEl) cachedEl.hidden = !state.cached
    let percent = state.percent
    if (percent == null && state.total > 0) percent = (state.downloaded / state.total) * 100
    if (['verifying', 'ready', 'launching'].includes(state.phase)) percent = 100
    if (state.phase === 'error' && percent == null) percent = 0
    if (state.phase === 'cancelled' && percent == null) percent = 0
    const determinate = percent != null
    const clamped = determinate ? Math.max(0, Math.min(100, Number(percent) || 0)) : 0
    if (barEl) {
      barEl.classList.toggle('is-indeterminate', !determinate && state.phase === 'downloading')
      barEl.setAttribute('aria-valuenow', determinate ? String(Math.round(clamped)) : '0')
    }
    if (fillEl) fillEl.style.width = determinate ? `${clamped}%` : ''
    if (percentEl) percentEl.textContent = determinate ? `${Math.round(clamped)}%` : '—'
    const downloadedText = state.downloaded > 0 ? formatBytes(state.downloaded) : (state.total > 0 ? '0 B' : '')
    const totalText = state.total > 0 ? formatBytes(state.total) : ''
    if (bytesEl) {
      bytesEl.textContent = downloadedText && totalText
        ? `${downloadedText} / ${totalText}`
        : (totalText ? `/ ${totalText}` : downloadedText)
    }
    const speed = Number(state.speed)
    if (speedEl) {
      speedEl.textContent = state.phase === 'downloading' && Number.isFinite(speed) && speed > 0
        ? `${formatBytes(speed)}/s`
        : ''
    }
    if (errorEl) {
      // 错误阶段的原因已拼接进 stage 文案（onlineUpdateFailed 含 {reason} 占位符），这里仅在启动后提示等场景展示补充信息
      const detail = state.error && state.phase !== 'error' ? state.error : ''
      errorEl.hidden = !detail
      errorEl.textContent = detail
    }
    if (progressActionsEl) progressActionsEl.innerHTML = progressActionsHtml()
  }

  function render() {
    if (disposed) return
    overlay.dataset.installerPhase = state.phase
    const dismissable = canDismiss()
    if (closeBtn) {
      closeBtn.disabled = !dismissable
      closeBtn.setAttribute('aria-disabled', dismissable ? 'false' : 'true')
    }
    if (actionsEl) actionsEl.innerHTML = footerHtml()
    renderProgress()
  }

  /* ---------- 进度事件订阅（仅在在线更新进行期间） ---------- */

  function startProgressSubscription() {
    if (!canUseOnline || disposed) return
    if (unlisten || unlistenPending) return
    const gen = ++subscribeGeneration
    let promise
    try {
      promise = safeTauriListen('app-installer-progress', (event) => {
        if (disposed || gen !== subscribeGeneration || modalToken !== _activeInstallerModalToken) return
        handleProgressEvent(event)
      })
    } catch {
      return
    }
    if (!promise || typeof promise.then !== 'function') return
    unlistenPending = promise
    Promise.resolve(promise).then((off) => {
      if (unlistenPending === promise) unlistenPending = null
      if (typeof off !== 'function') return
      if (disposed || gen !== subscribeGeneration) {
        try { off() } catch {}
        return
      }
      unlisten = off
    }).catch(() => {
      if (unlistenPending === promise) unlistenPending = null
    })
  }

  function stopProgressSubscription() {
    subscribeGeneration += 1
    if (typeof unlisten === 'function') {
      try { unlisten() } catch {}
    }
    unlisten = null
    unlistenPending = null
  }

  function applyPayloadVerification(payload) {
    if (!payload || typeof payload !== 'object') return
    if (payload.verified === true || payload.checksumVerified === true || payload.checksum_verified === true || payload.hashVerified === true || payload.integrityVerified === true) {
      state.verified = true
    }
    if (payload.verified === false || payload.checksumVerified === false || payload.checksum_verified === false) state.verified = false
    if (payload.cached === true || payload.fromCache === true || payload.from_cache === true || payload.cacheHit === true || payload.cache_hit === true) state.cached = true
    const payloadHash = String(payload.sha256 || payload.hash || '').trim().toLowerCase()
    if (payloadHash && assetHash && payloadHash === assetHash.toLowerCase()) state.verified = true
    const candidatePath = payload.path || payload.filePath || payload.file_path || payload.installerPath || payload.installer_path || payload.downloadPath
    if (candidatePath) state.path = String(candidatePath)
    const payloadTotal = firstNumber(payload.total, payload.totalBytes, payload.total_bytes, payload.contentLength, payload.content_length, payload.expectedSize)
    if (payloadTotal != null && payloadTotal > 0) state.total = payloadTotal
  }

  function handleProgressEvent(rawEvent) {
    let payload = rawEvent && typeof rawEvent === 'object' && rawEvent.payload != null ? rawEvent.payload : rawEvent
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload) } catch { return }
    }
    if (typeof payload === 'number' && Number.isFinite(payload)) {
      if (state.phase === 'launching') return
      state.phase = state.phase === 'downloading' ? state.phase : 'downloading'
      state.percent = payload
      render()
      return
    }
    if (!payload || typeof payload !== 'object') return
    if (state.phase === 'launching') return
    const eventVersion = normalizeVersion(payload.version)
    if (eventVersion && versionKey && eventVersion !== normalizeVersion(versionKey)) return
    const eventFile = String(payload.fileName || payload.filename || payload.file_name || '').trim()
    if (eventFile && asset?.name && eventFile !== String(asset.name)) return

    const downloaded = firstNumber(payload.downloaded, payload.downloadedBytes, payload.downloaded_bytes, payload.bytesDownloaded, payload.receivedBytes, payload.received, payload.currentBytes, payload.loaded, payload.loadedBytes)
    const total = firstNumber(payload.total, payload.totalBytes, payload.total_bytes, payload.contentLength, payload.content_length, payload.expectedSize, payload.size)
    const percent = firstNumber(payload.percent, payload.progress, payload.progressPercent, payload.progress_percent, payload.percentage)
    const speedMbps = firstNumber(payload.speedMbps, payload.speedMBps, payload.speed_mbps, payload.megabytesPerSecond)
    const speed = firstNumber(payload.speed, payload.speedBps, payload.speed_bps, payload.bytesPerSecond, payload.bytes_per_second, payload.speedBytesPerSec, payload.bytesPerSec, payload.rate)
    if (downloaded != null) state.downloaded = Math.max(0, downloaded)
    if (total != null && total > 0) state.total = total
    if (percent != null) state.percent = Math.max(0, percent)
    if (speedMbps != null) state.speed = Math.max(0, speedMbps * 1024 * 1024)
    else if (speed != null) state.speed = Math.max(0, speed)

    const rawPhase = String(payload.phase || payload.stage || payload.status || payload.event || payload.state || '').toLowerCase()
    if (payload.cancelled === true || payload.canceled === true || /cancel|abort/.test(rawPhase)) {
      showCancelled()
      return
    }
    if (payload.error || /error|fail/.test(rawPhase)) {
      failDownload(payload.error || payload.message || '')
      return
    }
    if (/verif|checksum|hash|validat/.test(rawPhase)) {
      state.phase = 'verifying'
      state.percent = 100
      applyPayloadVerification(payload)
      render()
      return
    }
    if (/done|complete|finish|success|ready/.test(rawPhase)) {
      state.phase = 'ready'
      state.percent = 100
      applyPayloadVerification(payload)
      render()
      // 后端先返回 started、再通过事件推送最终结果时，由完成事件驱动后续校验与启动
      if (state.awaitingEventCompletion && state.path) {
        state.awaitingEventCompletion = false
        handleDownloadResult(payload, state.runId)
      }
      return
    }
    if (/launch|install|spawn/.test(rawPhase)) {
      state.phase = 'launching'
      applyPayloadVerification(payload)
      render()
      return
    }
    if (/cache/.test(rawPhase)) {
      state.cached = true
      render()
      return
    }
    // 下载进度事件（phase: downloading / progress / started 等）或仅携带数值的进度事件
    if (['idle', 'error', 'cancelled'].includes(state.phase)) state.phase = 'downloading'
    if (rawPhase === '' && downloaded == null && total == null && percent == null && speed == null && speedMbps == null) return
    render()
  }

  /* ---------- 在线更新流程 ---------- */

  function failDownload(error) {
    if (state.autoExitTimer) { clearTimeout(state.autoExitTimer); state.autoExitTimer = null }
    // 使当前下载 / 启动回调失效，避免迟到事件覆盖失败状态
    state.runId += 1
    state.awaitingEventCompletion = false
    state.phase = 'error'
    state.launchLocked = false
    state.cancelling = false
    state.error = errorMessage(error)
    render()
    stopProgressSubscription()
  }

  function showCancelled() {
    if (state.autoExitTimer) { clearTimeout(state.autoExitTimer); state.autoExitTimer = null }
    // 使当前下载回调失效，允许用户重新开始或改用浏览器下载
    state.runId += 1
    state.awaitingEventCompletion = false
    state.phase = 'cancelled'
    state.cancelling = false
    state.launchLocked = false
    state.error = ''
    render()
    stopProgressSubscription()
  }

  async function cancelDownload() {
    if (disposed || state.phase !== 'downloading' || state.cancelling) return
    // 立即让当前下载回调失效并停止监听，避免取消过程中的迟到事件覆盖界面状态
    state.cancelling = true
    state.runId += 1
    stopProgressSubscription()
    render()
    try {
      await api.cancelAppInstallerDownload()
    } catch {
      // 即使后端取消失败也恢复为可重试 / 浏览器下载状态
    }
    if (disposed || modalToken !== _activeInstallerModalToken) return
    showCancelled()
  }

  async function launchInstaller(runId) {
    if (disposed || runId !== state.runId) return
    state.phase = 'launching'
    state.launchLocked = true
    state.error = ''
    state.percent = 100
    render()
    if (autoExit) {
      // 自动退出兜底：若后端未在合理时间内结束应用，解锁界面避免永久卡死
      state.autoExitTimer = setTimeout(() => {
        if (disposed || runId !== state.runId || state.phase !== 'launching') return
        state.launchLocked = false
        render()
      }, 6000)
    }
    try {
      const result = await api.installDownloadedAppInstaller({ path: state.path, autoExit })
      if (disposed || runId !== state.runId) return
      if (state.autoExitTimer) { clearTimeout(state.autoExitTimer); state.autoExitTimer = null }
      if (result && typeof result === 'object' && result.ok === false) {
        if (isCancelledError(result)) { showCancelled(); return }
        throw new Error(result.error || result.message || t('common.operationFailed'))
      }
      if (!autoExit) {
        // macOS dmg / Linux deb 等平台：启动安装器后保留当前应用，并提示用户手动完成安装
        state.launchLocked = false
        render()
      } else if (result && typeof result === 'object' && (result.keepOpen === true || result.autoExit === false || result.willExit === false)) {
        state.launchLocked = false
        render()
      }
    } catch (error) {
      if (disposed || runId !== state.runId) return
      if (state.autoExitTimer) { clearTimeout(state.autoExitTimer); state.autoExitTimer = null }
      failDownload(error)
    }
  }

  async function handleDownloadResult(result, runId) {
    if (disposed || runId !== state.runId) return
    if (state.completionHandledRun === runId) return
    const payload = result && typeof result === 'object' ? result : {}
    const info = payload.data && typeof payload.data === 'object' ? { ...payload, ...payload.data } : payload
    if (info.cancelled === true || info.canceled === true) { showCancelled(); return }
    if (info.ok === false) {
      if (isCancelledError(info)) { showCancelled(); return }
      failDownload(info.error || info.message || info)
      return
    }
    // 兼容后端先返回 started 再通过 app-installer-progress 事件推送最终路径的实现
    const hasPath = !!(info.path || info.filePath || info.file_path || info.installerPath || info.installer_path || info.downloadPath)
    if ((info.started === true || info.async === true || info.background === true) && !hasPath) {
      state.phase = 'downloading'
      state.awaitingEventCompletion = true
      render()
      return
    }
    if (typeof result === 'string' && /[\\/]/.test(result.trim())) state.path = result.trim()
    applyPayloadVerification(info)
    if (!state.path) {
      failDownload(info.error || '安装包下载完成但未返回文件路径')
      return
    }
    // 携带 expectedHash 且后端明确回报校验失败时，禁止启动安装器
    const explicitVerifyFalse = info.verified === false || info.checksumVerified === false || info.checksum_verified === false
    if (assetHash && explicitVerifyFalse) {
      failDownload(info.error || '安装包 SHA-256 校验未通过')
      return
    }
    // 未提供摘要或后端明确回报失败时，不展示已校验徽标
    if (assetHash) state.verified = true
    // 标记本次下载的完成处理，防止 Promise 与进度事件重复触发启动
    state.completionHandledRun = runId
    state.awaitingEventCompletion = false
    state.phase = 'verifying'
    state.percent = 100
    state.cancelling = false
    render()
    await launchInstaller(runId)
  }

  async function startOnlineUpdate() {
    if (!canUseOnline || !asset || disposed) return
    if (['downloading', 'verifying', 'launching'].includes(state.phase)) return
    if (state.cancelling) return
    const runId = ++state.runId
    state.phase = 'downloading'
    state.cancelling = false
    state.path = ''
    state.error = ''
    state.downloaded = 0
    state.total = expectedSize || 0
    state.percent = state.total > 0 ? 0 : null
    state.speed = 0
    state.verified = false
    state.cached = false
    state.launchLocked = false
    state.awaitingEventCompletion = false
    render()
    startProgressSubscription()
    try {
      const result = await api.downloadAppInstaller({
        url: asset.downloadUrl,
        fileName: asset.name,
        expectedHash: assetHash || null,
        expectedSize,
        version: latestVersion || null,
      })
      if (disposed || runId !== state.runId || modalToken !== _activeInstallerModalToken) return
      await handleDownloadResult(result, runId)
    } catch (error) {
      if (disposed || runId !== state.runId || modalToken !== _activeInstallerModalToken) return
      if (state.completionHandledRun === runId) return
      if (state.cancelling || isCancelledError(error)) {
        showCancelled()
        return
      }
      failDownload(error)
    }
  }

  async function openInstallerFolder() {
    if (!state.path || disposed) return
    try {
      await api.revealDownloadedInstaller({ path: state.path })
    } catch (error) {
      if (disposed) return
      state.error = errorMessage(error) || t('common.operationFailed')
      render()
    }
  }

  function closeForSession() {
    if (!canDismiss()) return
    if (sessionKey) {
      try { sessionStorage.setItem(sessionKey, '1') } catch {}
    }
    cleanup()
  }

  function ignoreVersion() {
    if (!canDismiss()) return
    if (versionKey) {
      try { localStorage.setItem('clawpanel_update_dismissed', versionKey) } catch {}
    }
    cleanup()
  }

  function onDocKeyDown(event) {
    if (event.key !== 'Escape' || disposed) return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (canDismiss()) closeForSession()
  }

  function onOverlayClick(event) {
    if (disposed) return
    if (event.target === overlay) {
      if (canDismiss()) closeForSession()
      return
    }
    const control = event.target && typeof event.target.closest === 'function' ? event.target.closest('[id]') : null
    if (!control) return
    switch (control.id) {
      case 'btn-installer-update-close':
      case 'btn-installer-update-later':
        closeForSession()
        break
      case 'btn-installer-update-ignore':
        ignoreVersion()
        break
      case 'btn-installer-online-update':
        event.preventDefault()
        startOnlineUpdate()
        break
      case 'btn-installer-cancel-download':
        event.preventDefault()
        cancelDownload()
        break
      case 'btn-installer-retry-download':
        event.preventDefault()
        startOnlineUpdate()
        break
      case 'btn-installer-open-folder':
        event.preventDefault()
        openInstallerFolder()
        break
      default:
        // GitHub / 浏览器下载等外链保留默认跳转行为
        break
    }
  }

  function cleanup() {
    if (disposed) return
    disposed = true
    if (state.autoExitTimer) { clearTimeout(state.autoExitTimer); state.autoExitTimer = null }
    // 弹窗被外部强制关闭（例如打开了新的更新弹窗）时，若仍在下载则尽力通知后端取消
    if (!state.cancelling && (state.phase === 'downloading' || state.phase === 'verifying')) {
      try { api.cancelAppInstallerDownload().catch(() => {}) } catch {}
    }
    state.runId += 1
    document.removeEventListener('keydown', onDocKeyDown, true)
    overlay.removeEventListener('click', onOverlayClick)
    stopProgressSubscription()
    overlay.remove()
    if (_cleanupActiveInstallerModal === cleanup) _cleanupActiveInstallerModal = null
  }

  _cleanupActiveInstallerModal = cleanup
  document.body.appendChild(overlay)
  document.addEventListener('keydown', onDocKeyDown, true)
  overlay.addEventListener('click', onOverlayClick)
  render()

  if (modal) {
    try { modal.focus({ preventScroll: true }) } catch { modal.focus() }
  }

  // 从关于页“立即在线更新”进入时，挂载后通过微任务自动开始下载
  if (autoStart && canUseOnline) {
    Promise.resolve().then(() => {
      if (!disposed && modalToken === _activeInstallerModalToken && state.phase === 'idle') startOnlineUpdate()
    })
  }

  return cleanup
}
