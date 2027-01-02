/**
 * 全局实时进度系统（Top Slim Progress Bar + Bottom-Right Floating Progress Dock）
 *
 * 设计契约：
 * - 顶部 2.5px 极细进度条（.sw-top-progress-bar）：任意异步动作（withButtonLoading / trackAction / trackLifecycle）自动激活，平滑递增至 ~88%，完成后冲至 100% 并淡出；
 * - 右下角悬浮进度浮窗（.sw-progress-dock）：
 *   - 支持通用异步动作跟踪（默认超过 delayMs 后自动现身，避免短操作闪烁，也可 showImmediately: true 立即展示）；
 *   - 支持应用生命周期任务（安装 / 升级 / 重装 / 卸载）实时轮询 `api.switchAppLifecycleProgress?.()`（500ms 间隔），展示官方图标、百分比、平滑进度条、耗时计时、中文阶段文案与可展开实时日志终端；
 *   - 每次进度变更派发 `window.dispatchEvent(new CustomEvent('clawpanel:lifecycle-progress', { detail }))`，驱动 `#/apps` 卡片与抽屉内的内联进度条实时同步；
 *   - 支持一键折叠为紧凑悬浮胶囊（如「进行中 · 1 个任务 58%」），跨页面浏览不打扰。
 */
import { api } from '../lib/tauri-api.js'
import { renderAppIcon } from '../lib/switch-app-icons.js'
import { t } from '../lib/i18n.js'

const POLL_INTERVAL_MS = 500
const TICK_INTERVAL_MS = 500
const DONE_DISMISS_LIFECYCLE_MS = 4500
const DONE_DISMISS_ACTION_MS = 2600

const CHEVRON_DOWN_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>'
const CHEVRON_UP_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>'
const CLOSE_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
const TERMINAL_MINI_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>'
const BOLT_MINI_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>'
const CHECK_MINI_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
const ALERT_MINI_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function safeT(key, params, fallback = '') {
  try {
    const val = t(key, params)
    return val && val !== key ? val : (fallback || key)
  } catch {
    return fallback || key
  }
}

export function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${m}m ${String(s).padStart(2, '0')}s`
}

export function lifecycleActionTitle(action, appName) {
  const name = appName || ''
  if (action === 'upgrade') return safeT('sw.progressUpgradingTitle', { name }, `Upgrading ${name}`)
  if (action === 'reinstall') return safeT('sw.progressReinstallingTitle', { name }, `Reinstalling ${name}`)
  if (action === 'uninstall') return safeT('sw.progressUninstallingTitle', { name }, `Uninstalling ${name}`)
  return safeT('sw.progressInstallingTitle', { name }, `Installing ${name}`)
}

// === 全局单例状态 ===
let mounted = false
let topBarEl = null
let topFillEl = null
let dockEl = null

// 顶部进度条状态
const activeTopTokens = new Set()
let topBarPercent = 0
let topBarCreepTimer = null
let topBarHideTimer = null
let tokenSeq = 0

// 悬浮进度浮窗状态
const tasks = new Map() // id -> taskRecord
let dockCollapsed = false
let pollTimer = null
let pollInFlight = false
let clockTimer = null

function hasDom() {
  return typeof document !== 'undefined' && Boolean(document.body)
}

function ensureMounted() {
  if (!mounted && hasDom()) initProgressTray()
}

// === 顶部极细进度条控制 ===
function setTopBarWidth(pct) {
  topBarPercent = Math.max(0, Math.min(100, pct))
  if (topFillEl) {
    topFillEl.style.transform = `scaleX(${(topBarPercent / 100).toFixed(4)})`
  }
}

function startTopBar(token) {
  ensureMounted()
  const key = token || `top-${++tokenSeq}`
  const wasIdle = activeTopTokens.size === 0
  activeTopTokens.add(key)

  if (!topBarEl || !topFillEl) return key

  clearTimeout(topBarHideTimer)
  topBarHideTimer = null

  if (wasIdle) {
    topBarEl.classList.remove('is-finishing')
    topBarEl.classList.add('is-active')
    setTopBarWidth(12)
  }

  if (!topBarCreepTimer) {
    topBarCreepTimer = setInterval(() => {
      if (activeTopTokens.size === 0) {
        clearInterval(topBarCreepTimer)
        topBarCreepTimer = null
        return
      }
      // 渐近逼近 88%，永不卡死在 0 或提前到 100
      const remaining = 88 - topBarPercent
      if (remaining > 0.4) {
        const step = Math.max(0.5, remaining * 0.14)
        setTopBarWidth(Math.min(88, topBarPercent + step))
      }
    }, 240)
  }
  return key
}

function endTopBar(token) {
  if (token) activeTopTokens.delete(token)
  if (activeTopTokens.size > 0) return

  if (topBarCreepTimer) {
    clearInterval(topBarCreepTimer)
    topBarCreepTimer = null
  }
  if (!topBarEl || !topFillEl) return

  setTopBarWidth(100)
  topBarEl.classList.add('is-finishing')
  clearTimeout(topBarHideTimer)
  topBarHideTimer = setTimeout(() => {
    if (activeTopTokens.size > 0) return
    topBarEl.classList.remove('is-active', 'is-finishing')
    setTopBarWidth(0)
  }, 320)
}

// === 事件广播（供 #/apps 卡片与抽屉实时同步） ===
function buildLifecycleSnapshot() {
  const list = []
  const byApp = {}
  let activeCount = 0
  for (const item of tasks.values()) {
    if (item.kind !== 'lifecycle') continue
    const snap = {
      id: item.id,
      appId: item.appId,
      appName: item.appName,
      action: item.action,
      status: item.status,
      phase: item.phase,
      percent: item.percent,
      stepLabel: item.stepLabel,
      recentLogs: item.recentLogs,
      startedAt: item.startedAt,
      updatedAt: item.updatedAt,
      finishedAt: item.finishedAt,
      elapsedMs: item.status === 'running'
        ? Math.max(Number(item.elapsedMs || 0), Date.now() - item.startedAt)
        : Number(item.elapsedMs || 0),
      summary: item.summary,
      error: item.error,
    }
    list.push(snap)
    if (item.appId) {
      // 若同一 app 有多个记录，优先保留运行中或最新的
      const prev = byApp[item.appId]
      if (!prev || (prev.status !== 'running' && snap.status === 'running') || snap.updatedAt >= prev.updatedAt) {
        byApp[item.appId] = snap
      }
    }
    if (item.status === 'running') activeCount += 1
  }
  return { tasks: list, byApp, activeCount }
}

function emitLifecycleEvent() {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(new CustomEvent('clawpanel:lifecycle-progress', {
      detail: buildLifecycleSnapshot(),
    }))
  } catch { /* ignore */ }
}

// === 轮询与计时器管理 ===
function hasRunningLifecycleTasks() {
  for (const item of tasks.values()) {
    if (item.kind === 'lifecycle' && item.status === 'running') return true
  }
  return false
}

function hasVisibleRunningTasks() {
  for (const item of tasks.values()) {
    if (item.visible && item.status === 'running') return true
  }
  return false
}

function syncTimers() {
  if (hasRunningLifecycleTasks()) {
    if (!pollTimer) {
      pollTimer = setInterval(() => { void pollBackendLifecycle() }, POLL_INTERVAL_MS)
    }
  } else if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }

  if (hasVisibleRunningTasks()) {
    if (!clockTimer) {
      clockTimer = setInterval(() => {
        if (!hasVisibleRunningTasks()) {
          clearInterval(clockTimer)
          clockTimer = null
          return
        }
        updateElapsedInDom()
        if (hasRunningLifecycleTasks()) emitLifecycleEvent()
      }, TICK_INTERVAL_MS)
    }
  } else if (clockTimer) {
    clearInterval(clockTimer)
    clockTimer = null
  }
}

function mergeBackendTaskIntoLocal(localTask, remote) {
  if (!remote) return
  if (Number.isFinite(Number(remote.percent))) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(remote.percent))))
    localTask.percent = localTask.status === 'running' ? Math.max(localTask.percent, pct) : pct
    localTask.determinate = true
  }
  if (remote.phase) localTask.phase = String(remote.phase)
  if (remote.stepLabel) localTask.stepLabel = String(remote.stepLabel)
  if (Array.isArray(remote.recentLogs)) {
    localTask.recentLogs = remote.recentLogs.map(line => String(line ?? ''))
  }
  if (Number.isFinite(Number(remote.elapsedMs)) && Number(remote.elapsedMs) > 0) {
    localTask.elapsedMs = Number(remote.elapsedMs)
  }
  if (remote.error && !localTask.error) {
    localTask.error = String(remote.error)
  }
  localTask.updatedAt = Date.now()
}

async function pollBackendLifecycle() {
  if (pollInFlight) return
  if (typeof api.switchAppLifecycleProgress !== 'function') return
  pollInFlight = true
  try {
    const res = await api.switchAppLifecycleProgress()
    const remoteTasks = Array.isArray(res?.tasks) ? res.tasks : []
    if (!remoteTasks.length) return

    let changed = false
    for (const item of tasks.values()) {
      if (item.kind !== 'lifecycle') continue
      // 优先按 appId + action 匹配正在运行的后端任务，其次按最新 appId 匹配
      const candidates = remoteTasks.filter(rt => rt && rt.appId === item.appId)
      if (!candidates.length) continue
      const match = candidates.find(rt => rt.status === 'running' && (!item.action || rt.action === item.action))
        || candidates.find(rt => rt.status === 'running')
        || candidates[candidates.length - 1]
      if (match) {
        mergeBackendTaskIntoLocal(item, match)
        changed = true
      }
    }
    if (changed) {
      renderDock()
      emitLifecycleEvent()
    }
  } catch {
    // 后端尚未支持或瞬时失败时静默降级，不打断操作
  } finally {
    pollInFlight = false
  }
}

// === 自动关闭调度 ===
function scheduleAutoDismiss(task, delayMs) {
  if (task.dismissTimer) {
    clearTimeout(task.dismissTimer)
    task.dismissTimer = null
  }
  task.dismissTimer = setTimeout(() => {
    task.dismissTimer = null
    const current = tasks.get(task.id)
    if (!current || current.status !== 'done') return
    // 若用户正展开查看日志，暂缓自动关闭，待收起或手动点 × 关闭
    if (current.logsExpanded) return
    dismissTask(task.id)
  }, delayMs)
}

function dismissTask(id) {
  const item = tasks.get(id)
  if (!item) return
  if (item.revealTimer) clearTimeout(item.revealTimer)
  if (item.dismissTimer) clearTimeout(item.dismissTimer)
  tasks.delete(id)
  renderDock()
  syncTimers()
  if (item.kind === 'lifecycle') emitLifecycleEvent()
}

function clearFinishedTasks() {
  let removedLifecycle = false
  for (const [id, item] of Array.from(tasks.entries())) {
    if (item.status === 'running') continue
    if (item.revealTimer) clearTimeout(item.revealTimer)
    if (item.dismissTimer) clearTimeout(item.dismissTimer)
    if (item.kind === 'lifecycle') removedLifecycle = true
    tasks.delete(id)
  }
  renderDock()
  syncTimers()
  if (removedLifecycle) emitLifecycleEvent()
}

// === 悬浮进度浮窗 DOM 渲染 ===
function getVisibleTasks() {
  return Array.from(tasks.values()).filter(item => item.visible)
}

function updateElapsedInDom() {
  if (!dockEl) return
  for (const item of tasks.values()) {
    if (!item.visible || item.status !== 'running') continue
    const elapsed = Math.max(Number(item.elapsedMs || 0), Date.now() - item.startedAt)
    const el = dockEl.querySelector(`[data-pt-elapsed="${CSS.escape(item.id)}"]`)
    if (el) el.textContent = formatElapsed(elapsed)
  }
}

function renderTaskIcon(item) {
  if (item.appId) {
    return renderAppIcon(item.appId, item.glyph || '', 22)
  }
  if (item.status === 'done') {
    return `<span class="sw-pt-icon is-done">${CHECK_MINI_SVG}</span>`
  }
  if (item.status === 'error') {
    return `<span class="sw-pt-icon is-error">${ALERT_MINI_SVG}</span>`
  }
  return `<span class="sw-pt-icon is-running">${BOLT_MINI_SVG}</span>`
}

function renderCollapsedPill(visible) {
  const running = visible.filter(i => i.status === 'running')
  const errors = visible.filter(i => i.status === 'error')
  let label = ''
  let stateCls = 'is-done'
  if (running.length > 0) {
    stateCls = 'is-running'
    const det = running.filter(i => i.determinate)
    if (det.length > 0) {
      const avg = Math.round(det.reduce((sum, i) => sum + i.percent, 0) / det.length)
      label = safeT('sw.progressRunningPill', { count: running.length, percent: avg }, `Running · ${running.length} (${avg}%)`)
    } else {
      label = safeT('sw.progressRunningPillNoPct', { count: running.length }, `Running · ${running.length}`)
    }
  } else if (errors.length > 0) {
    stateCls = 'is-error'
    label = safeT('sw.progressErrorPill', { count: errors.length }, `${errors.length} failed`)
  } else {
    label = safeT('sw.progressDonePill', { count: visible.length }, `Done · ${visible.length}`)
  }

  return `
    <button type="button" class="sw-pt-pill ${stateCls}" data-pt-toggle-collapse aria-label="${esc(safeT('sw.progressExpandBtn', null, 'Expand'))}">
      <span class="sw-pt-pill-dot"></span>
      <span class="sw-pt-pill-text">${esc(label)}</span>
      <span class="sw-pt-pill-chevron">${CHEVRON_UP_SVG}</span>
    </button>
  `
}

function renderTaskCardHtml(item) {
  const elapsed = item.status === 'running'
    ? Math.max(Number(item.elapsedMs || 0), Date.now() - item.startedAt)
    : Number(item.elapsedMs || Math.max(0, (item.finishedAt || Date.now()) - item.startedAt))
  const isIndeterminate = item.status === 'running' && !item.determinate
  const pct = item.status === 'done' ? 100 : Math.max(0, Math.min(100, Math.round(item.percent || 0)))
  const statusCls = item.status === 'done' ? 'is-done' : (item.status === 'error' ? 'is-error' : 'is-running')
  const logsCount = item.recentLogs?.length || 0
  const showLogsToggle = item.kind === 'lifecycle' && (logsCount > 0 || item.status === 'error')
  const detailText = item.status === 'error'
    ? (item.error || safeT('sw.progressFailed', null, 'Failed'))
    : (item.status === 'done'
      ? (item.summary || safeT('sw.progressCompleted', null, 'Completed'))
      : (item.stepLabel || item.detail || safeT('sw.progressStepRunning', null, 'Working…')))

  return `
    <div class="sw-pt-card ${statusCls}" data-pt-card="${esc(item.id)}">
      <div class="sw-pt-card-head">
        <div class="sw-pt-card-id">
          ${renderTaskIcon(item)}
          <div class="sw-pt-card-titles">
            <div class="sw-pt-card-title" title="${esc(item.title)}">${esc(item.title)}</div>
            <div class="sw-pt-card-step" title="${esc(detailText)}">${esc(detailText)}</div>
          </div>
        </div>
        <div class="sw-pt-card-meta">
          ${item.determinate || item.status === 'done'
            ? `<span class="sw-pt-pct sw-mono">${pct}%</span>`
            : ''}
          <span class="sw-pt-time sw-mono" data-pt-elapsed="${esc(item.id)}">${esc(formatElapsed(elapsed))}</span>
          ${item.status !== 'running' ? `
            <button type="button" class="sw-pt-icon-btn" data-pt-dismiss="${esc(item.id)}" title="${esc(safeT('sw.progressDismissBtn', null, 'Dismiss'))}" aria-label="${esc(safeT('sw.progressDismissBtn', null, 'Dismiss'))}">${CLOSE_SVG}</button>
          ` : ''}
        </div>
      </div>

      <div class="sw-pt-bar-track">
        <div class="sw-pt-bar-fill ${isIndeterminate ? 'is-indeterminate' : ''} ${statusCls}" style="${isIndeterminate ? '' : `width:${pct}%`}"></div>
      </div>

      ${showLogsToggle ? `
        <div class="sw-pt-card-foot">
          <button type="button" class="sw-pt-log-toggle ${item.logsExpanded ? 'is-open' : ''}" data-pt-toggle-logs="${esc(item.id)}">
            ${TERMINAL_MINI_SVG}
            <span>${esc(item.logsExpanded
              ? safeT('sw.progressHideLogs', null, 'Hide Logs')
              : safeT('sw.progressViewLogs', { count: logsCount }, `View Logs (${logsCount})`))}</span>
          </button>
        </div>
      ` : ''}

      ${item.logsExpanded ? `
        <pre class="sw-pt-logs sw-mono" data-pt-log-box="${esc(item.id)}">${esc(logsCount
          ? item.recentLogs.join('\n')
          : safeT('sw.progressLogsEmpty', null, 'Waiting for logs…'))}</pre>
      ` : ''}
    </div>
  `
}

function renderDock() {
  if (!dockEl) return
  const visible = getVisibleTasks()
  if (!visible.length) {
    dockEl.classList.remove('is-visible')
    dockEl.innerHTML = ''
    return
  }

  dockEl.classList.add('is-visible')
  if (dockCollapsed) {
    dockEl.innerHTML = renderCollapsedPill(visible)
    return
  }

  const runningCount = visible.filter(i => i.status === 'running').length
  const clearableCount = visible.filter(i => i.status !== 'running').length
  const clearLabel = safeT('sw.clearProgressRecords', null, '清除记录')
  dockEl.innerHTML = `
    <div class="sw-pt-panel" role="region" aria-label="${esc(safeT('sw.progressDockAria', null, 'Live Progress'))}">
      <div class="sw-pt-panel-head">
        <div class="sw-pt-panel-title">
          <span class="sw-pt-live-dot ${runningCount > 0 ? 'is-running' : ''}"></span>
          <span>${esc(safeT('sw.progressDockTitle', null, 'Live Progress'))}</span>
          <span class="sw-pt-count sw-mono">${visible.length}</span>
        </div>
        <div class="sw-pt-panel-actions">
          ${clearableCount > 0 ? `<button type="button" class="btn btn-ghost btn-sm sw-pt-clear-btn" data-pt-clear-finished style="height:22px;padding:0 6px;font-size:11px">${esc(clearLabel)}</button>` : ''}
          <button type="button" class="sw-pt-icon-btn" data-pt-toggle-collapse title="${esc(safeT('sw.progressCollapseBtn', null, 'Collapse'))}" aria-label="${esc(safeT('sw.progressCollapseBtn', null, 'Collapse'))}">${CHEVRON_DOWN_SVG}</button>
        </div>
      </div>
      <div class="sw-pt-list">
        ${visible.map(renderTaskCardHtml).join('')}
      </div>
    </div>
  `

  // 自动将已展开的实时日志滚到底部
  for (const box of dockEl.querySelectorAll('[data-pt-log-box]')) {
    box.scrollTop = box.scrollHeight
  }
}

// === 初始化与挂载 ===
export function initProgressTray() {
  if (mounted || !hasDom()) return
  mounted = true

  topBarEl = document.getElementById('sw-top-progress-bar')
  if (!topBarEl) {
    topBarEl = document.createElement('div')
    topBarEl.id = 'sw-top-progress-bar'
    topBarEl.className = 'sw-top-progress-bar'
    topBarEl.setAttribute('aria-hidden', 'true')
    topBarEl.innerHTML = '<div class="sw-top-progress-fill"></div>'
    document.body.appendChild(topBarEl)
  }
  topFillEl = topBarEl.querySelector('.sw-top-progress-fill')

  dockEl = document.getElementById('sw-progress-dock')
  if (!dockEl) {
    dockEl = document.createElement('div')
    dockEl.id = 'sw-progress-dock'
    dockEl.className = 'sw-progress-dock'
    document.body.appendChild(dockEl)
  }

  dockEl.addEventListener('click', e => {
    const clearFinishedBtn = e.target.closest('[data-pt-clear-finished]')
    if (clearFinishedBtn) {
      clearFinishedTasks()
      return
    }
    const collapseBtn = e.target.closest('[data-pt-toggle-collapse]')
    if (collapseBtn) {
      dockCollapsed = !dockCollapsed
      renderDock()
      return
    }
    const dismissBtn = e.target.closest('[data-pt-dismiss]')
    if (dismissBtn) {
      dismissTask(dismissBtn.dataset.ptDismiss)
      return
    }
    const logToggle = e.target.closest('[data-pt-toggle-logs]')
    if (logToggle) {
      const item = tasks.get(logToggle.dataset.ptToggleLogs)
      if (!item) return
      item.logsExpanded = !item.logsExpanded
      // 用户收起已完成任务的日志后重新启动自动淡出
      if (!item.logsExpanded && item.status === 'done') {
        scheduleAutoDismiss(item, 2400)
      }
      renderDock()
    }
  })
}

// === 对外控制器 ===
export const swProgress = {
  init: initProgressTray,

  clearFinished() {
    clearFinishedTasks()
  },

  startTop(token) {
    return startTopBar(token)
  },

  endTop(token) {
    endTopBar(token)
  },

  /** 展开悬浮窗并可选展开某个应用的实时日志 */
  openDock({ appId = '', expandLogs = false } = {}) {
    ensureMounted()
    dockCollapsed = false
    if (appId && expandLogs) {
      for (const item of tasks.values()) {
        if (item.appId === appId && item.kind === 'lifecycle') {
          item.logsExpanded = true
        }
      }
    }
    renderDock()
  },

  /** 获取当前某个应用最近的生命周期任务快照 */
  getLifecycleTask(appId) {
    if (!appId) return null
    const snap = buildLifecycleSnapshot()
    return snap.byApp[appId] || null
  },

  /** 获取全部生命周期任务快照 */
  getLifecycleSnapshot() {
    return buildLifecycleSnapshot()
  },

  /**
   * 跟踪任意前端异步操作：
   * - 顶部 2.5px 进度条立即激活；
   * - 默认在 delayMs (350ms) 后若仍未结束则在悬浮窗中展示；showImmediately: true 则立刻展示。
   */
  trackAction({
    id = '',
    title = '',
    detail = '',
    appId = '',
    glyph = '',
    showImmediately = false,
    delayMs = 350,
    skipDock = false,
  } = {}) {
    ensureMounted()
    const taskId = id || `act-${++tokenSeq}`
    const topToken = startTopBar(taskId)
    const now = Date.now()

    const record = {
      id: taskId,
      kind: 'action',
      appId: String(appId || ''),
      glyph: String(glyph || ''),
      title: String(title || safeT('sw.progressWorking', null, 'Working…')),
      detail: String(detail || ''),
      stepLabel: String(detail || ''),
      status: 'running',
      determinate: false,
      percent: 0,
      recentLogs: [],
      logsExpanded: false,
      startedAt: now,
      updatedAt: now,
      finishedAt: 0,
      elapsedMs: 0,
      summary: '',
      error: '',
      visible: Boolean(showImmediately && !skipDock),
      revealTimer: null,
      dismissTimer: null,
    }

    if (!skipDock) {
      tasks.set(taskId, record)
      if (record.visible) {
        renderDock()
        syncTimers()
      } else {
        record.revealTimer = setTimeout(() => {
          record.revealTimer = null
          if (record.status !== 'running' || !tasks.has(taskId)) return
          record.visible = true
          renderDock()
          syncTimers()
        }, Math.max(0, Number(delayMs) || 0))
      }
    }

    let ended = false
    const finalize = (status, text) => {
      if (ended) return
      ended = true
      endTopBar(topToken)
      if (record.revealTimer) {
        clearTimeout(record.revealTimer)
        record.revealTimer = null
      }
      if (skipDock || !tasks.has(taskId)) return

      record.status = status
      record.finishedAt = Date.now()
      record.updatedAt = record.finishedAt
      record.elapsedMs = record.finishedAt - record.startedAt

      if (status === 'done') {
        record.percent = 100
        record.summary = text ? String(text) : safeT('sw.progressCompleted', null, 'Completed')
        if (!record.visible) {
          tasks.delete(taskId)
        } else {
          renderDock()
          scheduleAutoDismiss(record, DONE_DISMISS_ACTION_MS)
        }
      } else {
        record.error = text ? String(text) : safeT('sw.progressFailed', null, 'Failed')
        if (!record.visible && !showImmediately) {
          tasks.delete(taskId)
        } else {
          record.visible = true
          renderDock()
        }
      }
      syncTimers()
    }

    return {
      id: taskId,
      update({ title: nextTitle, detail: nextDetail, percent } = {}) {
        if (ended) return
        if (nextTitle !== undefined) record.title = String(nextTitle)
        if (nextDetail !== undefined) {
          record.detail = String(nextDetail)
          record.stepLabel = String(nextDetail)
        }
        if (Number.isFinite(Number(percent))) {
          record.determinate = true
          record.percent = Math.max(0, Math.min(100, Math.round(Number(percent))))
        }
        record.updatedAt = Date.now()
        if (record.visible) renderDock()
      },
      done(summary = '') {
        finalize('done', summary)
      },
      error(err) {
        const msg = typeof err === 'string' ? err : (err?.message || String(err || ''))
        finalize('error', msg)
      },
    }
  },

  /**
   * 跟踪应用安装 / 升级 / 重装 / 卸载生命周期任务：
   * - 立即在右下角悬浮进度窗创建富状态卡片，并启动 500ms 轮询 `api.switchAppLifecycleProgress?.()`；
   * - 实时向 `clawpanel:lifecycle-progress` 派发进度快照供 `#/apps` 卡片和抽屉内联进度条使用。
   */
  trackLifecycle({ appId, appName = '', glyph = '', action = 'install' } = {}) {
    ensureMounted()
    const cleanAppId = String(appId || '')
    const displayName = String(appName || cleanAppId)
    const taskId = `lc-${cleanAppId}-${++tokenSeq}`
    const topToken = startTopBar(taskId)
    const now = Date.now()

    // 清理同一 app 之前已完成的旧卡片，避免视觉堆积
    for (const [existingId, existing] of tasks.entries()) {
      if (existing.kind === 'lifecycle' && existing.appId === cleanAppId && existing.status !== 'running') {
        dismissTask(existingId)
      }
    }

    const record = {
      id: taskId,
      kind: 'lifecycle',
      appId: cleanAppId,
      appName: displayName,
      glyph: String(glyph || ''),
      action: String(action || 'install'),
      title: lifecycleActionTitle(action, displayName),
      phase: 'preparing',
      stepLabel: safeT('sw.progressStepPreparing', null, 'Preparing…'),
      detail: '',
      status: 'running',
      determinate: true,
      percent: 6,
      recentLogs: [],
      logsExpanded: false,
      startedAt: now,
      updatedAt: now,
      finishedAt: 0,
      elapsedMs: 0,
      summary: '',
      error: '',
      visible: true,
      revealTimer: null,
      dismissTimer: null,
    }

    tasks.set(taskId, record)
    dockCollapsed = false
    renderDock()
    syncTimers()
    emitLifecycleEvent()
    // 立即拉一次后端初始进度（不阻塞）
    setTimeout(() => { void pollBackendLifecycle() }, 180)

    let settled = false
    return {
      id: taskId,
      async finish(result = null) {
        if (settled) return
        settled = true
        endTopBar(topToken)
        // 做一次收尾轮询拿到最终日志与版本号
        await pollBackendLifecycle().catch(() => {})
        record.status = 'done'
        record.percent = 100
        record.finishedAt = Date.now()
        record.updatedAt = record.finishedAt
        record.elapsedMs = record.finishedAt - record.startedAt

        const rawVer = result?.version || result?.installedVersion || result?.latestVersion || ''
        const ver = rawVer ? `v${String(rawVer).replace(/^v/i, '')}` : ''
        record.summary = ver
          ? safeT('sw.progressCompletedWithVer', { version: ver }, `Completed · ${ver}`)
          : safeT('sw.progressCompleted', null, 'Completed')
        record.stepLabel = record.summary

        renderDock()
        syncTimers()
        emitLifecycleEvent()
        scheduleAutoDismiss(record, DONE_DISMISS_LIFECYCLE_MS)
      },
      async fail(err) {
        if (settled) return
        settled = true
        endTopBar(topToken)
        await pollBackendLifecycle().catch(() => {})
        record.status = 'error'
        record.finishedAt = Date.now()
        record.updatedAt = record.finishedAt
        record.elapsedMs = record.finishedAt - record.startedAt
        record.error = typeof err === 'string' ? err : (err?.message || String(err || safeT('sw.progressFailed', null, 'Failed')))
        record.stepLabel = record.error
        dockCollapsed = false
        renderDock()
        syncTimers()
        emitLifecycleEvent()
      },
      stop() {
        if (settled) return
        settled = true
        endTopBar(topToken)
        dismissTask(taskId)
      },
    }
  },
}
