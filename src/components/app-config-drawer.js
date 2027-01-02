/**
 * 右侧滑出式统一应用详情与配置抽屉（Unified App Detail & Config Drawer）
 *
 * 兼容全部 4 类卡片入口：
 * 1. Provider 能力已就绪工具（Tab 1 模型与路由配置 / Tab 2 详情与维护）；
 * 2. 资产同步类 IDE / 扩展（直达应用详情与 MCP/规则/Skills 资产面板，零冗余模型表单）；
 * 3. L3 桌面套件如心甜Claw（展示运行态、主程序/CLI/数据路径、实时检查更新、启动与产品页）；
 * 4. 未安装工具（展示安装概览、预期路径、自定义/WSL 目录配置及一键安装/下载入口）。
 *
 * 所有层级共享同一个「安装与维护」区块：安装 / 升级 / 重装 / 卸载 四个生命周期动作
 * 统一经 `runAppLifecycle` 下发，能力判定统一经 `resolveAppLifecycle` 推导。
 */
import { api, getActiveSwitchNode, openExternalUrl } from '../lib/tauri-api.js'
import { getPlatformAccount, onPlatformAccountChange, restorePlatformAccount } from '../lib/platform-account.js'
import { renderAppBrandBadge, renderOfficialBrandIcon } from '../lib/switch-app-icons.js'
import { switchEngine } from '../lib/engine-manager.js'
import { enhanceSwSelects } from './sw-select.js'
import { mountModelPicker } from './model-picker.js'
import { showConfigDiffModal } from './config-diff-modal.js'
import { showConfirm } from './modal.js'
import { toast } from './toast.js'
import { swProgress, formatElapsed } from './sw-progress-tray.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { navigate } from '../router.js'
import { t } from '../lib/i18n.js'

const TERM_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>'
const STAR_OUTLINE_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
const STAR_FILLED_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
const MANAGED_ENGINES = new Set(['openclaw', 'hermes', 'opencode', 'deepseek-harness', 'pi'])

let _activeDrawerClose = null

export function closeActiveAppConfigDrawer() {
  if (_activeDrawerClose) {
    try { _activeDrawerClose(null) } catch {}
  }
}

function tr(k, fb, p) {
  const v = t(k, p)
  if (v && v !== k) return v
  let out = String(fb ?? '')
  if (p) {
    for (const [pk, pv] of Object.entries(p)) {
      out = out.replace(new RegExp(`\\{${pk}\\}`, 'g'), String(pv))
    }
  }
  return out
}

const RECENT_INSTALLED_KEY = 'clawpanel_recent_installed_v1'
export const RECENT_INSTALL_TTL_MS = 10 * 60 * 1000 // 10 分钟「刚刚安装」短暂置顶窗口

/** 读取仍在 10 分钟有效期内的「刚刚安装」记录映射 { [appId]: timestampMs } */
export function getRecentInstalledMap() {
  try {
    const raw = sessionStorage.getItem(RECENT_INSTALLED_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const now = Date.now()
    const clean = {}
    let pruned = false
    for (const [id, ts] of Object.entries(parsed)) {
      const n = Number(ts)
      if (Number.isFinite(n) && n > 0 && (now - n) < RECENT_INSTALL_TTL_MS) {
        clean[id] = n
      } else {
        pruned = true
      }
    }
    if (pruned) {
      sessionStorage.setItem(RECENT_INSTALLED_KEY, JSON.stringify(clean))
    }
    return clean
  } catch {
    return {}
  }
}

/** 获取指定应用的「刚刚安装」时间戳（过期或未记录返回 0） */
export function getRecentInstalledTimestamp(appId) {
  if (!appId) return 0
  return Number(getRecentInstalledMap()[appId] || 0)
}

/** 记录某应用刚刚通过 ClawPanel 完成安装，启动 10 分钟短暂置顶加权 */
export function recordRecentInstalled(appId) {
  if (!appId) return 0
  const ts = Date.now()
  try {
    const map = getRecentInstalledMap()
    map[appId] = ts
    sessionStorage.setItem(RECENT_INSTALLED_KEY, JSON.stringify(map))
  } catch { /* 隐私模式下忽略 */ }
  return ts
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 判断当前浏览器是否运行在 Windows 宿主 */
export function isWindowsHost() {
  return typeof navigator !== 'undefined' && (
    navigator.platform?.startsWith('Win') || navigator.userAgent?.includes('Windows')
  )
}

/** 推导各工具在 WSL Linux 主目录下的默认配置子路径（对齐 catalog.js 28 工具真实目录） */
export function wslSubdirForApp(app) {
  const edition = app?.preference?.edition || ''
  const map = {
    'claude-code': '.claude',
    'claude-desktop': '.config/Claude',
    codex: '.codex',
    chatgpt: '.codex',
    'gemini-cli': '.gemini',
    antigravity: '.gemini',
    'grok-build': '.grok',
    cursor: '.cursor',
    'devin-desktop': '.devin',
    windsurf: '.codeium/windsurf',
    'kimi-code': '.kimi-code',
    'qwen-code': '.qwen',
    'minimax-code': '.minimax',
    'copilot-cli': '.copilot',
    'qoder-cli': edition === 'cn' ? '.qoder-cn' : '.qoder',
    openclaw: '.openclaw',
    hermes: '.hermes',
    opencode: '.config/opencode',
    'deepseek-harness': '.openclaw/clawpanel/deepseek-harness',
    pi: '.openclaw/clawpanel/pi/home/agent',
    'oh-my-pi': '.omp',
    cline: '.cline',
    'roo-code': '.config/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings',
    kiro: '.kiro',
    codebuddy: '.workbuddy',
    'factory-droid': '.factory',
    aider: '',
    zcode: '.zcode',
    'step-code': '.step-code',
    'xintian-claw': '.xintian-claw',
  }
  if (Object.prototype.hasOwnProperty.call(map, app.id)) return map[app.id]
  const raw = String(app.configDir || '').replace(/\\/g, '/')
  const homeMatch = raw.match(/\/(?:Users|home)\/[^/]+\/(.+)$/)
  if (homeMatch) return homeMatch[1].replace(/^\/+|\/+$/g, '')
  return `.${app.id}`
}

function getOfficialModels(account) {
  if (!account) return []
  if (Array.isArray(account?.member?.eligible_model_ids) && account.member.eligible_model_ids.length) {
    return account.member.eligible_model_ids.filter(Boolean)
  }
  if (Array.isArray(account?.models)) {
    return account.models.map(m => (typeof m === 'string' ? m : m?.id)).filter(Boolean)
  }
  return []
}

function formatSnippetText(val) {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'object' && Object.keys(val).length === 0) return ''
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return ''
  }
}

function buildDrawerModelList(selectedProv, isOfficialSelected, officialModels, currentModelId) {
  const byId = new Map()
  const addItem = m => {
    const obj = typeof m === 'string' ? { id: m } : (m && m.id ? { ...m } : null)
    if (!obj || !obj.id) return
    if (!byId.has(obj.id)) byId.set(obj.id, obj)
  }
  if (!isOfficialSelected && selectedProv) {
    if (selectedProv.defaultModel) addItem(selectedProv.defaultModel)
    for (const m of (selectedProv.models || [])) addItem(m)
  }
  for (const m of (officialModels || [])) addItem(m)
  if (currentModelId) addItem(currentModelId)
  return Array.from(byId.values())
}

function compatDotClass(status) {
  if (status === 'pass' || status === 'ok') return 'is-pass'
  if (status === 'warn' || status === 'warning') return 'is-warn'
  return 'is-fail'
}

function compatOverallMeta(overall) {
  if (overall === 'pass') return { cls: 'is-ok', label: t('sw.compatOverallPass') }
  if (overall === 'warn') return { cls: 'is-warn', label: t('sw.compatOverallWarn') }
  return { cls: 'is-err', label: t('sw.compatOverallFail') }
}

function getDrawerTier(app) {
  if (!app?.installed) return 'uninstalled'
  if (app.capabilities?.versionManage) return 'suite'
  if (!app.capabilities?.provider) return 'asset'
  return 'provider'
}

function headerStatusBadgeHtml(app, tier) {
  if (tier === 'uninstalled') {
    return `<span class="sw-pill">${esc(t('sw.drawerBadgeUninstalled'))}</span>`
  }
  if (tier === 'suite') {
    return app.running
      ? `<span class="sw-pill is-running"><span class="sw-status-dot is-on"></span>${esc(t('sw.badgeSuiteRunning'))}</span>`
      : `<span class="sw-pill is-ok">${esc(t('sw.badgeSuiteInstalled'))}</span>`
  }
  if (tier === 'asset') {
    return `<span class="sw-pill">${esc(t('sw.badgeAssetSync'))}</span>`
  }
  if (app.liveMode === 'router') {
    if (app.binding?.routeMode === 'aggregate') {
      return `<span class="sw-pill is-router">${esc(t('sw.badgeAggregate'))}</span>`
    }
    return `<span class="sw-pill is-router">${esc(t('sw.badgeRouted'))}</span>`
  }
  if (app.liveMode === 'direct') return `<span class="sw-pill is-ok">${esc(t('sw.badgeDirect'))}</span>`
  return `<span class="sw-pill">${esc(t('sw.badgeReadyDefault'))}</span>`
}

function kindLabel(kind) {
  if (kind === 'cli') return 'CLI'
  if (kind === 'ide') return t('sw.kindIdeShort')
  return t('sw.kindManagedShort')
}

function renderCopyInfoRow(label, value, { mono = true, emptyText = '' } = {}) {
  const str = String(value || '').trim()
  const display = str || emptyText || '—'
  return `
    <div class="sw-info-row">
      <div class="sw-info-main">
        <div class="sw-info-label">${esc(label)}</div>
        <div class="sw-info-val ${mono ? 'sw-mono' : ''}" style="${str ? '' : 'color:var(--text-tertiary)'}">${esc(display)}</div>
      </div>
      ${str ? `<button type="button" class="btn btn-secondary btn-sm sw-copy-btn" data-dr-copy="${esc(str)}">${esc(t('sw.drawerCopyBtn'))}</button>` : ''}
    </div>
  `
}

function renderAssetPathLine(pathStr) {
  const str = String(pathStr || '').trim()
  if (!str) return ''
  return `
    <div class="sw-drawer-path-line">
      <span class="sw-drawer-path-text sw-mono">${esc(str)}</span>
      <button type="button" class="btn btn-ghost btn-sm sw-copy-btn" data-dr-copy="${esc(str)}">${esc(t('sw.drawerCopyBtn'))}</button>
    </div>
  `
}

/**
 * 从后端应用对象推导生命周期能力（唯一事实来源：installPkg / installMethod / canAuto*）。
 * 旧版后端未下发 canAuto* 时，以「是否存在 npm/pip 包名」作为自动托管的判据。
 */
export function resolveAppLifecycle(app) {
  const pkg = String(app?.installPkg || '').trim()
  const auto = Boolean(pkg)
  const method = app?.installMethod || (pkg ? 'npm' : (app?.setupRoute ? 'wizard' : (app?.downloadUrl ? 'download' : '')))
  const flag = v => (typeof v === 'boolean' ? v : auto)
  return {
    pkg,
    method,
    auto,
    canInstall: flag(app?.canAutoInstall),
    canUpgrade: flag(app?.canAutoUpgrade),
    canReinstall: flag(app?.canAutoReinstall),
    canUninstall: flag(app?.canAutoUninstall),
  }
}

/** 格式化版本号徽章：仅当版本号以数字开头时前置 `v`（避免 `vOpenClaw 2026.7.1-zh.2` 双前缀） */
export function formatVersionBadge(raw) {
  const str = String(raw || '').trim()
  if (!str) return ''
  return /^\d/.test(str) ? `v${str}` : str
}

/** 安装来源短标签：`npm · @google/gemini-cli` / `pip · aider-chat` / 桌面客户端 */
export function appSourceLabel(app) {
  const lc = resolveAppLifecycle(app)
  if (lc.pkg) return `${lc.method === 'pip' ? 'pip' : 'npm'} · ${lc.pkg}`
  if (lc.method === 'wizard') return t('sw.installWizard')
  if (lc.method === 'download') return t('sw.sourceDesktopClient')
  return ''
}

const LIFECYCLE_API = {
  install: 'switchAppInstall',
  upgrade: 'switchAppUpgrade',
  reinstall: 'switchAppReinstall',
  uninstall: 'switchAppUninstall',
}

/**
 * 统一下发 安装 / 升级 / 重装 / 卸载；旧后端缺少 upgrade 时回落为 install（npm @latest 等价升级）。
 * 自动接入全局实时进度系统（swProgress.trackLifecycle），并在安装成功时记录「刚刚安装」10 分钟置顶。
 */
export async function runAppLifecycle(action, appId, meta = {}) {
  let fn = api[LIFECYCLE_API[action]]
  if (typeof fn !== 'function' && action === 'upgrade') fn = api.switchAppInstall
  if (typeof fn !== 'function') throw new Error(t('sw.lcUnavailable'))

  const tracker = swProgress.trackLifecycle({
    appId,
    appName: meta?.appName || appId,
    glyph: meta?.glyph || '',
    action,
  })
  try {
    const res = await fn.call(api, appId)
    if (action === 'install') recordRecentInstalled(appId)
    await tracker.finish(res)
    return res
  } catch (err) {
    await tracker.fail(err)
    throw err
  }
}

function lifecycleToast(action, name) {
  if (action === 'install') return t('sw.drawerInstalledToast', { name })
  if (action === 'upgrade') return t('sw.cliUpgradedToast', { name })
  if (action === 'reinstall') return t('sw.lcReinstalledToast', { name })
  return t('sw.lcUninstalledToast', { name })
}

function assetCountLabel(total, managed, nativeCount) {
  if (nativeCount > 0 || total > managed) {
    return t('sw.drawerAssetCountSummary', { total, managed, native: nativeCount })
  }
  return t('sw.drawerAssetEnabledCount', { count: total })
}

export function openAppConfigDrawer({
  app,
  providers = [],
  updateInfo = null,
  onUpdateChecked = null,
  onSaved = () => {},
  onNavigate = null,
  initialTab = 'config',
}) {
  return new Promise(resolve => {
    closeActiveAppConfigDrawer()
    const binding = app.binding || {}
    const initialProviderId = binding.activeProviderId || ''
    const initialMode = binding.routeMode || (app.liveMode === 'router' ? 'router' : 'direct')
    const initDir = app.preference?.customConfigDir || ''
    const tierInitial = app.installed && !app.capabilities?.versionManage && app.capabilities?.provider
      ? 'provider'
      : 'other'
    const hasInstancesSpec = Boolean(app.instanceSpec?.kind)
    const resolvedInitialTab = (initialTab === 'instances' && hasInstancesSpec)
      ? 'instances'
      : (initialTab === 'details' || tierInitial !== 'provider' ? 'details' : 'config')
    const state = {
      app,
      activeTab: resolvedInitialTab, // config | instances | details
      routeMode: initialProviderId === 'clawpanel-official' && initialMode === 'direct' ? 'router' : initialMode,
      providerId: initialProviderId,
      modelId: binding.activeModelId || app.detectedModel || '',
      officialFallback: Boolean(binding.officialFallback),
      tierModels: { ...(binding.tierModels || {}) },
      customConfigDir: initDir,
      initialCustomConfigDir: initDir,
      dirDirty: false,
      snapshots: [],
      commonScope: 'app', // app | global
      commonDoc: { global: {}, apps: {}, snippet: {} },
      commonDraftText: '',
      initialCommonDraftText: '',
      commonDirty: false,
      commonLoaded: false,
      commonExpanded: false,
      commonSaving: false,
      compatBusy: false,
      compatResult: null,
      instances: [],
      instancesLoaded: false,
      instFormOpen: false,
      instBusy: false,
      instDeleteDir: false,
      instDraft: {
        id: '',
        name: '',
        providerId: initialProviderId,
        modelId: binding.activeModelId || '',
        routeMode: initialMode || 'direct',
        extraArgsText: '',
        extraEnvText: '',
        pinned: false,
      },
      updateInfo: updateInfo || null,
      checkingUpdate: false,
      actionBusy: false,
      uninstallWarning: '',
      uninstallRemainingPath: '',
      savingDir: false,
      busy: false,
    }
    let closed = false
    let modelPicker = null
    let offPlatform = null

    const backdrop = document.createElement('div')
    backdrop.className = 'sw-drawer-backdrop'
    backdrop.innerHTML = `<div class="sw-drawer" role="dialog" aria-modal="true"></div>`
    document.body.appendChild(backdrop)
    requestAnimationFrame(() => backdrop.classList.add('is-open'))

    const drawer = backdrop.querySelector('.sw-drawer')

    const close = result => {
      if (closed) return
      closed = true
      if (_activeDrawerClose === close) _activeDrawerClose = null
      offPlatform?.()
      offPlatform = null
      window.removeEventListener('clawpanel:lifecycle-progress', onLifecycleProgress)
      modelPicker?.destroy?.()
      modelPicker = null
      backdrop.classList.remove('is-open')
      setTimeout(() => backdrop.remove(), 200)
      document.removeEventListener('keydown', onKey)
      resolve(result)
    }
    _activeDrawerClose = close

    const renderInlineLifecycleProgress = task => {
      if (!task || (task.status !== 'running' && task.status !== 'error')) return ''
      const pct = Math.max(0, Math.min(100, Math.round(task.percent || 0)))
      const isErr = task.status === 'error'
      const step = isErr
        ? (task.error || t('sw.progressFailed'))
        : (task.stepLabel || t('sw.progressStepRunning'))
      return `
        <div class="sw-card-progress sw-drawer-inline-progress ${isErr ? 'is-error' : ''}">
          <div class="sw-card-progress-head">
            <span class="sw-card-progress-step" title="${esc(step)}">${esc(step)}</span>
            <div class="sw-card-progress-right">
              <span class="sw-card-progress-pct sw-mono">${pct}%</span>
              <span class="sw-card-progress-time sw-mono">${esc(formatElapsed(task.elapsedMs || 0))}</span>
              <button type="button" class="sw-card-progress-log-btn" data-dr-open-logs="${esc(task.appId)}">${esc(t('sw.progressCardViewDock'))}</button>
            </div>
          </div>
          <div class="sw-card-progress-track">
            <div class="sw-card-progress-fill ${isErr ? 'is-error' : ''}" style="width:${pct}%"></div>
          </div>
        </div>
      `
    }

    const patchDrawerProgressSlot = () => {
      if (closed) return
      const slot = drawer.querySelector(`[data-dr-progress-slot="${CSS.escape(state.app.id)}"]`)
      if (!slot) return
      const task = swProgress.getLifecycleTask(state.app.id)
      slot.innerHTML = renderInlineLifecycleProgress(task)
    }

    const onLifecycleProgress = () => {
      patchDrawerProgressSlot()
    }
    window.addEventListener('clawpanel:lifecycle-progress', onLifecycleProgress)

    // 仅当顶层不存在模态框（Diff/确认/导入弹窗）时才由抽屉响应 Escape，避免事件穿透丢失草稿
    const onKey = e => {
      if (e.key === 'Escape') {
        if (document.querySelector('.modal-overlay')) return
        close(null)
      }
    }
    document.addEventListener('keydown', onKey)

    const goRoute = async route => {
      if (!route) return
      if (typeof onNavigate === 'function') {
        await onNavigate(route, state.app)
        return
      }
      if (MANAGED_ENGINES.has(state.app.id) && route === state.app.deepRoute) {
        await switchEngine(state.app.id).catch(() => {})
      }
      navigate(route)
    }

    const copyText = async raw => {
      const val = String(raw || '').trim()
      if (!val) return
      try {
        await navigator.clipboard.writeText(val)
        toast(t('sw.drawerCopiedToast', { value: val }), 'success')
      } catch {
        toast(t('sw.drawerCopyFailedToast'), 'error')
      }
    }

    const refreshCurrentApp = async () => {
      const fresh = await api.switchAppsStatus().catch(() => null)
      const hit = fresh?.apps?.find(a => a.id === state.app.id)
      if (hit) {
        state.app = hit
        state.customConfigDir = hit.preference?.customConfigDir || ''
        state.initialCustomConfigDir = state.customConfigDir
        state.dirDirty = false
      }
    }

    const reloadInstances = async () => {
      if (!state.app.instanceSpec?.kind) return
      const res = await api.switchInstancesList(state.app.id).catch(() => null)
      if (res && !closed) {
        state.instances = Array.isArray(res.instances) ? res.instances : []
        state.instancesLoaded = true
      }
    }

    const parseInstArgsText = (raw) => String(raw || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)

    const parseInstEnvText = (raw) => {
      const env = {}
      for (const line of String(raw || '').split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eq = trimmed.indexOf('=')
        if (eq <= 0) continue
        const k = trimmed.slice(0, eq).trim()
        const v = trimmed.slice(eq + 1).trim()
        if (k) env[k] = v
      }
      return env
    }

    const formatInstEnvText = (envObj) => Object.entries(envObj || {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')

    const syncInstanceDraftFromDom = () => {
      if (!state.instFormOpen) return
      const nameEl = drawer.querySelector('#dr-inst-name')
      if (nameEl) state.instDraft.name = nameEl.value
      const provEl = drawer.querySelector('#dr-inst-prov')
      if (provEl) state.instDraft.providerId = provEl.value
      const modeEl = drawer.querySelector('#dr-inst-mode')
      if (modeEl) state.instDraft.routeMode = modeEl.value
      const modelEl = drawer.querySelector('#dr-inst-model')
      if (modelEl) state.instDraft.modelId = modelEl.value
      const argsEl = drawer.querySelector('#dr-inst-args')
      if (argsEl) state.instDraft.extraArgsText = argsEl.value
      const envEl = drawer.querySelector('#dr-inst-env')
      if (envEl) state.instDraft.extraEnvText = envEl.value
      const pinEl = drawer.querySelector('#dr-inst-pinned')
      if (pinEl) state.instDraft.pinned = Boolean(pinEl.checked)
    }

    const renderInstancesBody = (currentApp) => {
      const spec = currentApp.instanceSpec || {}
      const caps = currentApp.capabilities || {}
      const specHint = spec.kind === 'user-data-dir'
        ? t('sw.instModeUserDataHint', { flag: spec.flag || '--user-data-dir' })
        : t('sw.instModeEnvHint', { envVar: spec.envVar || '' })
      return `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div style="font-size:12px;color:var(--text-secondary)">${esc(specHint)}</div>
          <div style="display:flex;gap:6px;align-items:center">
            <button type="button" class="btn btn-secondary btn-sm" id="dr-inst-refresh" ${state.instBusy ? 'disabled' : ''}>${esc(t('sw.refreshBtn'))}</button>
            <button type="button" class="btn btn-primary btn-sm" id="dr-inst-new" ${state.instBusy ? 'disabled' : ''}>${esc(t('sw.instNewBtn'))}</button>
          </div>
        </div>

        ${state.instFormOpen ? `
          <div class="sw-inst-form">
            <div>
              <label class="sw-field-label">${esc(t('sw.instNameLabel'))}</label>
              <input class="sw-input" id="dr-inst-name" value="${esc(state.instDraft.name)}" placeholder="${esc(t('sw.instNamePlaceholder'))}">
            </div>
            ${caps.provider ? `
              <div class="sw-grid-2">
                <div>
                  <label class="sw-field-label">${esc(t('sw.instProviderLabel'))}</label>
                  <select class="sw-select" id="dr-inst-prov">
                    <option value="">${esc(t('sw.instProviderNone'))}</option>
                    <option value="clawpanel-official" ${state.instDraft.providerId === 'clawpanel-official' ? 'selected' : ''}>${esc(t('sw.providerOfficialName'))}</option>
                    ${providers.map(p => `<option value="${esc(p.id)}" ${state.instDraft.providerId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                  </select>
                </div>
                <div>
                  <label class="sw-field-label">${esc(t('sw.fieldMode'))}</label>
                  <select class="sw-select" id="dr-inst-mode">
                    <option value="direct" ${state.instDraft.routeMode === 'direct' ? 'selected' : ''}>${esc(t('sw.drawerModeDirect'))}</option>
                    <option value="router" ${state.instDraft.routeMode === 'router' ? 'selected' : ''}>${esc(t('sw.drawerModeRouter'))}</option>
                    <option value="aggregate" ${state.instDraft.routeMode === 'aggregate' ? 'selected' : ''}>${esc(t('sw.drawerModeAggregate'))}</option>
                  </select>
                </div>
              </div>
              <div>
                <label class="sw-field-label">${esc(t('sw.fieldModel'))}</label>
                <input class="sw-input sw-mono" id="dr-inst-model" value="${esc(state.instDraft.modelId)}" placeholder="${esc(t('sw.drawerModelPlaceholder'))}">
              </div>
            ` : ''}
            <div>
              <label class="sw-field-label">${esc(t('sw.instArgsLabel'))}</label>
              <input class="sw-input sw-mono" id="dr-inst-args" value="${esc(state.instDraft.extraArgsText)}" placeholder="--verbose --profile work">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.instEnvLabel'))}</label>
              <textarea class="sw-textarea sw-mono" id="dr-inst-env" rows="3" placeholder="HTTP_PROXY=http://127.0.0.1:7890">${esc(state.instDraft.extraEnvText)}</textarea>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
              <input type="checkbox" id="dr-inst-pinned" ${state.instDraft.pinned ? 'checked' : ''}>
              <span>${esc(t('sw.instPinTray'))}</span>
            </label>
            <div style="display:flex;justify-content:flex-end;gap:8px">
              <button type="button" class="btn btn-ghost btn-sm" id="dr-inst-cancel-form">${esc(t('common.cancel'))}</button>
              <button type="button" class="btn btn-primary btn-sm" id="dr-inst-save" ${state.instBusy ? 'disabled' : ''}>${esc(t('sw.instSaveBtn'))}</button>
            </div>
          </div>
        ` : ''}

        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--text-secondary);cursor:pointer">
            <input type="checkbox" id="dr-inst-del-dir" ${state.instDeleteDir ? 'checked' : ''}>
            <span>${esc(t('sw.instAlsoDeleteDir'))}</span>
          </label>
        </div>

        <div class="sw-inst-list">
          ${state.instances.length ? state.instances.map(inst => {
            const provName = inst.providerId === 'clawpanel-official'
              ? t('sw.providerOfficialName')
              : (providers.find(p => p.id === inst.providerId)?.name || inst.providerId)
            return `
              <div class="sw-inst-card ${inst.running ? 'is-running' : ''}">
                <div class="sw-inst-head">
                  <div style="min-width:0;flex:1">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                      <span class="sw-status-dot ${inst.running ? 'is-on' : ''}"></span>
                      <strong style="font-size:13px">${esc(inst.name)}</strong>
                      <span class="sw-pill ${inst.running ? 'is-running' : ''}">${esc(inst.running ? t('sw.instRunningPid', { pid: inst.lastPid }) : t('sw.instStandby'))}</span>
                      ${provName ? `<span class="sw-pill is-router">${esc(provName)}${inst.modelId ? ` · ${esc(inst.modelId)}` : ''}</span>` : ''}
                    </div>
                    <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(inst.profileDir)}">
                      ${esc(inst.profileDir)}
                    </div>
                  </div>
                  <button type="button" class="sw-pin-btn ${inst.pinned ? 'is-pinned' : ''}" data-inst-pin="${esc(inst.id)}" title="${esc(t('sw.instPinTray'))}">
                    ${inst.pinned ? STAR_FILLED_SVG : STAR_OUTLINE_SVG}
                  </button>
                </div>
                <div class="sw-inst-actions">
                  <button type="button" class="btn btn-primary btn-sm" data-inst-launch="${esc(inst.id)}" ${state.instBusy ? 'disabled' : ''}>${esc(t('sw.instLaunchBtn'))}</button>
                  ${inst.running ? `<button type="button" class="btn btn-danger btn-sm" data-inst-stop="${esc(inst.id)}" ${state.instBusy ? 'disabled' : ''}>${esc(t('sw.instStopBtn'))}</button>` : ''}
                  <button type="button" class="btn btn-secondary btn-sm" data-inst-edit="${esc(inst.id)}" ${state.instBusy ? 'disabled' : ''}>${esc(t('common.edit'))}</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-dr-copy="${esc(inst.profileDir)}">${esc(t('sw.drawerCopyBtn'))}</button>
                  <button type="button" class="btn btn-ghost btn-sm" data-inst-delete="${esc(inst.id)}" ${state.instBusy ? 'disabled' : ''}>${esc(t('common.delete'))}</button>
                </div>
              </div>
            `
          }).join('') : `
            <div class="sw-empty sw-empty-compact">${esc(state.instancesLoaded ? t('sw.instEmpty') : t('common.loading'))}</div>
          `}
        </div>
      `
    }

    const modeHintText = mode => {
      if (mode === 'aggregate') return t('sw.drawerHintAggregate')
      if (mode === 'direct') return t('sw.drawerHintDirect')
      return t('sw.drawerHintRouter')
    }

    const renderSnapshotsSection = () => {
      if (!state.snapshots.length) return ''
      return `
        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSnapshotsTitle'))}</label>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${state.snapshots.slice(0, 3).map(s => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:8px;background:var(--sw-surface-subtle);border:1px solid var(--sw-border)">
                <div style="min-width:0;flex:1">
                  <div class="sw-mono" style="font-size:11px;color:var(--text-primary)">${esc(String(s.createdAt || '').replace('T', ' ').slice(0, 19))}</div>
                  <div class="sw-mono" style="font-size:10.5px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.reason || s.filePath)}</div>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" data-dr-restore="${esc(s.id)}" style="height:26px;font-size:11px">${esc(t('sw.rollbackBtn'))}</button>
              </div>
            `).join('')}
          </div>
        </div>
      `
    }

    const renderDirOverrideSection = currentApp => {
      const isWin = isWindowsHost()
      const pref = currentApp.preference || {}
      return `
        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSectionDirOverride'))}</label>
          <div class="sw-info-card">
            ${Array.isArray(currentApp.editions) && currentApp.editions.length ? `
              <div>
                <div class="sw-info-label">${esc(t('sw.drawerEditionLabel'))}</div>
                <select class="sw-select" id="dr-edition">
                  ${currentApp.editions.map(ed => `<option value="${esc(ed.id)}" ${(pref.edition || currentApp.editions[0].id) === ed.id ? 'selected' : ''}>${esc(ed.label)}</option>`).join('')}
                </select>
              </div>
            ` : ''}
            <div>
              <div class="sw-info-label">${esc(t('sw.drawerLabelConfigDir'))}</div>
              <div class="sw-drawer-dir-row">
                <input class="sw-input sw-mono" id="dr-custom-dir" value="${esc(state.customConfigDir)}" placeholder="${esc(t('sw.customConfigDirPlaceholder'))}">
                ${isWin ? `<button type="button" class="btn btn-ghost btn-sm" id="dr-wsl-fill" title="\\\\wsl.localhost\\Ubuntu\\home\\...">${esc(t('sw.wslPickBtn'))}</button>` : ''}
                <button type="button" class="btn btn-secondary btn-sm" id="dr-save-custom-dir" ${state.savingDir ? 'disabled' : ''}>${esc(t('sw.drawerSavePathBtn'))}</button>
              </div>
            </div>
          </div>
        </div>
      `
    }

    /**
     * 「安装与维护」区块：同一函数覆盖 自动托管（npm/pip）/ 桌面独立安装 / 未安装 三种形态。
     * 所有可执行动作统一使用 `data-dr-lc`，由单一点击分支 + state.actionBusy 互斥锁处理。
     */
    const renderLifecycleSection = (currentApp, { showStatus = true } = {}) => {
      const lc = resolveAppLifecycle(currentApp)
      const installed = Boolean(currentApp.installed)
      const busy = state.actionBusy
      const upd = state.updateInfo
      const latestClean = upd?.latestVersion ? String(upd.latestVersion).replace(/^v/i, '') : ''
      const cleanVer = formatVersionBadge(currentApp.version)
      const sourceText = lc.pkg ? `${lc.method === 'pip' ? 'pip' : 'npm'}: ${lc.pkg}` : t('sw.lcSourceDesktop')
      const localizedSource = currentApp.installSource
        ? tr(`sw.installSource_${currentApp.installSource}`, currentApp.installSourceLabel || currentApp.installSource)
        : currentApp.installSourceLabel
      const sourcePill = installed && localizedSource
        ? `<span class="sw-pill">${esc(localizedSource)}</span>`
        : ''
      const statusPill = !installed
        ? `<span class="sw-pill">${esc(t('sw.drawerBadgeUninstalled'))}</span>`
        : (currentApp.running
          ? `<span class="sw-pill is-running"><span class="sw-status-dot is-on"></span>${esc(t('sw.drawerStatusRunning'))}</span>`
          : `<span class="sw-pill is-ok">${esc(t('sw.badgeSuiteInstalled'))}</span>`)
      const disabledAttr = busy ? 'disabled' : ''

      let actions = ''
      let note = ''
      if (installed && lc.auto) {
        actions = `
          <button type="button" class="btn btn-secondary btn-sm" data-dr-lc="check" ${state.checkingUpdate || busy ? 'disabled' : ''}>
            ${esc(state.checkingUpdate ? t('sw.checkingUpdateBtn') : (upd && !upd.hasUpdate ? t('sw.upToDateShort') : t('sw.btnCheckUpdate')))}
          </button>
          ${lc.canUpgrade ? `
            <button type="button" class="btn ${upd?.hasUpdate ? 'btn-primary' : 'btn-secondary'} btn-sm" data-dr-lc="upgrade" ${disabledAttr}>
              ${esc(upd?.hasUpdate && latestClean ? t('sw.lcUpgradeTo', { version: latestClean }) : t('sw.lcUpgradeLatest'))}
            </button>
          ` : ''}
          ${lc.canReinstall ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-lc="reinstall" ${disabledAttr}>${esc(t('sw.lcReinstall'))}</button>` : ''}
          ${lc.canUninstall ? `<button type="button" class="btn btn-sm sw-btn-danger-ghost" data-dr-lc="uninstall" ${disabledAttr}>${esc(t('sw.lcUninstall'))}</button>` : ''}
          ${currentApp.setupRoute ? `<button type="button" class="btn btn-ghost btn-sm" id="dr-setup-route">${esc(t('sw.lcAdvancedWizard'))} →</button>` : ''}
        `
        note = t('sw.lcSafeHint')
      } else if (installed) {
        actions = `
          ${currentApp.downloadUrl ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-download="${esc(currentApp.downloadUrl)}">${esc(t('sw.lcDownloadReinstall'))} ↗</button>` : ''}
          ${currentApp.setupRoute ? `<button type="button" class="btn btn-ghost btn-sm" id="dr-setup-route">${esc(t('sw.lcOpenManageWizard'))} →</button>` : ''}
        `
        note = t('sw.lcDesktopNote')
      } else {
        const hasPkgInstall = lc.auto && lc.canInstall
        actions = `
          ${hasPkgInstall ? `<button type="button" class="btn btn-primary btn-sm" data-dr-lc="install" ${disabledAttr}>${esc(t('sw.installBtn'))}</button>` : ''}
          ${currentApp.setupRoute ? `<button type="button" class="btn ${hasPkgInstall ? 'btn-ghost' : 'btn-primary'} btn-sm" id="dr-setup-route">${esc(currentApp.capabilities?.versionManage ? t('sw.btnLearnDownload') : t('sw.lcEnterWizard'))} →</button>` : ''}
          ${currentApp.downloadUrl ? `<button type="button" class="btn ${hasPkgInstall || currentApp.setupRoute ? 'btn-ghost' : 'btn-primary'} btn-sm" data-dr-download="${esc(currentApp.downloadUrl)}">${esc(t('sw.drawerOpenDownloadPage'))} ↗</button>` : ''}
        `
        note = hasPkgInstall
          ? t('sw.lcInstallHintPkg', { method: lc.method === 'pip' ? 'pip' : 'npm', pkg: lc.pkg })
          : t('sw.lcInstallHintManual')
      }

      return `
        <div>
          <label class="sw-field-label">${esc(t('sw.lcSectionTitle'))}</label>
          <div class="sw-info-card sw-lifecycle-card ${installed ? '' : 'is-uninstalled'}">
            ${showStatus ? `
              <div class="sw-lifecycle-meta">
                <div>
                  <div class="sw-info-label">${esc(t('sw.lcLabelStatus'))}</div>
                  <div style="margin-top:3px">${statusPill}</div>
                </div>
                ${installed ? `
                  <div>
                    <div class="sw-info-label">${esc(t('sw.drawerCurrentVersionLabel'))}</div>
                    <div class="sw-info-val sw-mono">${esc(cleanVer || t('sw.versionUnknown'))}${upd?.hasUpdate && latestClean ? ` <span class="sw-lifecycle-next">→ v${esc(latestClean)}</span>` : ''}</div>
                  </div>
                ` : ''}
                <div class="sw-lifecycle-source">
                  <div class="sw-info-label">${esc(t('sw.lcLabelSource'))}</div>
                  <div class="sw-lifecycle-source-row">
                    ${sourcePill}
                    <div class="sw-info-val ${lc.pkg ? 'sw-mono' : ''}" title="${esc(sourceText)}">${esc(sourceText)}</div>
                  </div>
                </div>
              </div>
            ` : ''}
            ${actions.trim() ? `<div class="sw-lifecycle-actions">${actions}</div>` : ''}
            <div class="sw-drawer-progress-slot" data-dr-progress-slot="${esc(currentApp.id)}">${renderInlineLifecycleProgress(swProgress.getLifecycleTask(currentApp.id))}</div>
            ${state.uninstallWarning ? `
              <div class="sw-lifecycle-warning" role="alert">
                <div class="sw-lifecycle-warning-title">${esc(t('sw.uninstallPartialTitle'))}</div>
                <div class="sw-lifecycle-warning-body">${esc(state.uninstallWarning)}</div>
                ${state.uninstallRemainingPath ? `
                  <div class="sw-drawer-path-line" style="margin-top:6px">
                    <span class="sw-drawer-path-text sw-mono">${esc(state.uninstallRemainingPath)}</span>
                    <button type="button" class="btn btn-secondary btn-sm sw-copy-btn" data-dr-copy="${esc(state.uninstallRemainingPath)}">${esc(t('sw.drawerCopyBtn'))}</button>
                  </div>
                ` : ''}
              </div>
            ` : ''}
            ${note ? `<div class="sw-lifecycle-note">${esc(note)}</div>` : ''}
          </div>
        </div>
      `
    }

    const renderDetailsAndAssetsBody = (currentApp, { showLiveSection, showSnapshots }) => {
      const caps = currentApp.capabilities || {}
      const primaryConfigPath = currentApp.primaryConfig || (!caps.provider ? currentApp.mcpFile : '') || ''
      const mcpTotal = currentApp.mcpTotalCount ?? currentApp.mcpEnabledCount ?? 0
      const mcpManaged = currentApp.mcpEnabledCount ?? 0
      const mcpNative = currentApp.nativeMcpCount ?? 0
      const skillsTotal = currentApp.skillsTotalCount ?? currentApp.skillsEnabledCount ?? 0
      const skillsManaged = currentApp.skillsEnabledCount ?? 0
      const skillsNative = currentApp.nativeSkillsCount ?? 0
      const activePromptName = String(currentApp.activePromptName || '').trim()
      const promptStatusText = activePromptName
        ? t('sw.pillGlobalRules', { name: activePromptName })
        : (currentApp.promptExists ? t('sw.pillGlobalRulesDetected') : t('sw.pillGlobalRulesEmpty'))
      const liveModeLabel = currentApp.liveMode === 'router'
        ? t('sw.liveRouter')
        : (currentApp.liveMode === 'direct' ? t('sw.liveDirect') : t('sw.badgeReadyDefault'))
      const resolvedModel = currentApp.detectedModel || currentApp.binding?.activeModelId || ''

      return `
        ${renderLifecycleSection(currentApp)}

        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSectionPaths'))}</label>
          <div class="sw-info-card">
            ${renderCopyInfoRow(t('sw.drawerLabelBinaryPath'), currentApp.binaryPath, { emptyText: t('sw.drawerNotDetected') })}
            ${renderCopyInfoRow(t('sw.drawerLabelConfigDir'), currentApp.configDir)}
            ${primaryConfigPath && primaryConfigPath !== currentApp.configDir
              ? renderCopyInfoRow(t('sw.drawerLabelPrimaryConfig'), primaryConfigPath)
              : ''}
          </div>
        </div>

        ${showLiveSection ? `
          <div>
            <label class="sw-field-label">${esc(t('sw.drawerSectionLive'))}</label>
            <div class="sw-info-card">
              <div class="sw-info-row">
                <div class="sw-info-main">
                  <div class="sw-info-label">${esc(t('sw.drawerLabelLiveMode'))}</div>
                  <div style="margin-top:2px">
                    <span class="sw-pill ${currentApp.liveMode === 'router' ? 'is-router' : (currentApp.liveMode === 'direct' ? 'is-ok' : '')}">${esc(liveModeLabel)}</span>
                  </div>
                </div>
              </div>
              ${renderCopyInfoRow(t('sw.drawerLabelLiveEndpoint'), currentApp.detectedBaseUrl, { emptyText: '—' })}
              <div class="sw-info-row">
                <div class="sw-info-main">
                  <div class="sw-info-label">${esc(t('sw.drawerLabelLiveModel'))}</div>
                  <div class="sw-info-val sw-mono" style="${resolvedModel ? '' : 'color:var(--text-tertiary)'}">${esc(resolvedModel || t('sw.modelUnspecified'))}</div>
                </div>
              </div>
            </div>
          </div>
        ` : ''}

        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSectionAssets'))}</label>
          <div class="sw-drawer-asset-list">
            <div class="sw-drawer-asset-card">
              <div class="sw-drawer-asset-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong style="font-size:12.5px">MCP</strong>
                  ${caps.mcp
                    ? `<span class="sw-pill is-ok">${esc(assetCountLabel(mcpTotal, mcpManaged, mcpNative))}</span>`
                    : `<span class="sw-pill">${esc(t('sw.drawerAssetNotSupported'))}</span>`}
                </div>
                ${caps.mcp ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-asset-tab="mcp">${esc(t('sw.drawerGoManageMcp'))} →</button>` : ''}
              </div>
              ${caps.mcp ? renderAssetPathLine(currentApp.mcpFile) : ''}
            </div>

            <div class="sw-drawer-asset-card">
              <div class="sw-drawer-asset-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong style="font-size:12.5px">${esc(t('sw.drawerAssetRulesTitle'))}</strong>
                  ${caps.prompt
                    ? `<span class="sw-pill ${currentApp.promptExists || activePromptName ? 'is-ok' : ''}">${esc(promptStatusText)}</span>`
                    : `<span class="sw-pill">${esc(t('sw.drawerAssetNotSupported'))}</span>`}
                </div>
                ${caps.prompt ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-asset-tab="prompts">${esc(t('sw.drawerGoEditRules'))} →</button>` : ''}
              </div>
              ${caps.prompt ? renderAssetPathLine(currentApp.promptFile) : ''}
            </div>

            <div class="sw-drawer-asset-card">
              <div class="sw-drawer-asset-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong style="font-size:12.5px">Skills</strong>
                  ${caps.skills
                    ? `<span class="sw-pill is-ok">${esc(assetCountLabel(skillsTotal, skillsManaged, skillsNative))}</span>`
                    : `<span class="sw-pill">${esc(t('sw.drawerAssetNotSupported'))}</span>`}
                </div>
                ${caps.skills ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-asset-tab="skills">${esc(t('sw.drawerGoManageSkills'))} →</button>` : ''}
              </div>
              ${caps.skills ? renderAssetPathLine(currentApp.skillsDir) : ''}
            </div>
          </div>
        </div>

        ${renderDirOverrideSection(currentApp)}
        ${showSnapshots ? renderSnapshotsSection() : ''}
      `
    }

    const renderSuiteBody = (currentApp, upd, latestClean) => {
      const cleanVer = formatVersionBadge(currentApp.version)
      return `
        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSuiteDetailsTitle'))}</label>
          <div class="sw-info-card">
            <div class="sw-info-row">
              <div class="sw-info-main">
                <div class="sw-info-label">${esc(t('sw.drawerLabelRunningStatus'))}</div>
                <div style="display:flex;align-items:center;gap:7px;margin-top:2px">
                  <span class="sw-status-dot ${currentApp.running ? 'is-on' : ''}"></span>
                  <strong style="font-size:12.5px">${esc(currentApp.running ? t('sw.drawerStatusRunning') : t('sw.drawerStatusStandby'))}</strong>
                </div>
              </div>
              <div style="text-align:right">
                <div class="sw-info-label">${esc(t('sw.drawerLabelClientVersion'))}</div>
                <div class="sw-info-val sw-mono">${esc(cleanVer || t('sw.versionUnknown'))}</div>
              </div>
            </div>
          </div>
        </div>

        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSectionPaths'))}</label>
          <div class="sw-info-card">
            ${renderCopyInfoRow(t('sw.drawerLabelLaunchPath'), currentApp.launchPath, { emptyText: t('sw.drawerNotDetected') })}
            ${renderCopyInfoRow(t('sw.drawerLabelBinaryPath'), currentApp.binaryPath, { emptyText: t('sw.drawerNotDetected') })}
            ${renderCopyInfoRow(t('sw.drawerLabelConfigDir'), currentApp.configDir)}
          </div>
        </div>

        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
            <label class="sw-field-label" style="margin:0">${esc(t('sw.drawerUpdateSectionTitle'))}</label>
            <button type="button" class="btn btn-secondary btn-sm" id="dr-check-update" ${state.checkingUpdate ? 'disabled' : ''}>
              ${esc(state.checkingUpdate ? t('sw.checkingUpdateBtn') : t('sw.btnCheckUpdate'))}
            </button>
          </div>
          <div class="sw-info-card">
            ${upd ? `
              <div class="sw-info-row">
                <div class="sw-info-main">
                  <div class="sw-info-label">${esc(t('sw.drawerCurrentVersionLabel'))} / ${esc(t('sw.drawerLatestVersionLabel'))}</div>
                  <div class="sw-info-val sw-mono">${esc(cleanVer || '—')} → ${esc(latestClean ? `v${latestClean}` : '—')}</div>
                </div>
                <span class="sw-pill ${upd.hasUpdate ? 'is-update' : 'is-ok'}">
                  ${esc(upd.hasUpdate ? t('sw.cliUpdateFoundBadge', { version: latestClean }) : t('sw.upToDateShort'))}
                </span>
              </div>
              ${(upd.hasUpdate && (upd.downloadUrl || currentApp.downloadUrl)) ? `
                <div style="display:flex;justify-content:flex-end">
                  <button type="button" class="btn btn-primary btn-sm" data-dr-download="${esc(upd.downloadUrl || currentApp.downloadUrl)}">
                    ${esc(t('sw.downloadUpdateBtn'))} →
                  </button>
                </div>
              ` : ''}
            ` : `
              <div style="font-size:12px;color:var(--text-secondary);line-height:1.5">
                ${esc(t('sw.drawerUpdateNotChecked'))}
              </div>
            `}
          </div>
        </div>

        ${renderLifecycleSection(currentApp, { showStatus: false })}
      `
    }

    const renderUninstalledBody = currentApp => {
      const caps = currentApp.capabilities || {}
      const primaryConfigPath = currentApp.primaryConfig || currentApp.mcpFile || ''
      return `
        ${renderLifecycleSection(currentApp)}

        <div>
          <label class="sw-field-label">${esc(t('sw.drawerInstallOverviewTitle'))}</label>
          <div class="sw-info-card">
            <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.55">
              ${esc(tr(`sw.catalogDesc_${currentApp.id}`, currentApp.description))}
            </div>
            <div style="font-size:12px;color:var(--text-tertiary);line-height:1.5">
              ${esc(t('sw.drawerUninstalledHint'))}
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span class="sw-pill">${esc(kindLabel(currentApp.kind))}</span>
              ${caps.provider ? `<span class="sw-pill">${esc(t('sw.drawerCapabilityModel'))}</span>` : ''}
              ${caps.versionManage ? `<span class="sw-pill">${esc(t('sw.drawerCapabilityVersion'))}</span>` : ''}
              ${caps.mcp ? '<span class="sw-pill">MCP</span>' : ''}
              ${caps.prompt ? `<span class="sw-pill">${esc(t('sw.drawerAssetRulesTitle'))}</span>` : ''}
              ${caps.skills ? '<span class="sw-pill">Skills</span>' : ''}
            </div>
          </div>
        </div>

        <div>
          <label class="sw-field-label">${esc(t('sw.drawerSectionPaths'))}</label>
          <div class="sw-info-card">
            ${renderCopyInfoRow(t('sw.drawerLabelConfigDir'), currentApp.configDir)}
            ${primaryConfigPath && primaryConfigPath !== currentApp.configDir
              ? renderCopyInfoRow(t('sw.drawerLabelPrimaryConfig'), primaryConfigPath)
              : ''}
            ${currentApp.installPkg ? renderCopyInfoRow(t('sw.drawerLabelInstallPkg'), currentApp.installPkg) : ''}
            ${currentApp.downloadUrl ? renderCopyInfoRow(t('sw.drawerLabelDownloadUrl'), currentApp.downloadUrl) : ''}
          </div>
        </div>

        ${renderDirOverrideSection(currentApp)}
      `
    }

    const renderAggregateSummary = currentApp => {
      if (state.routeMode !== 'aggregate') return ''
      const enabledPool = providers.filter(p => p.enabled !== false)
      const chainIds = Array.isArray(currentApp.binding?.failoverChain) ? currentApp.binding.failoverChain : []
      const chainNames = chainIds.map(pid => (
        pid === 'clawpanel-official'
          ? t('sw.providerOfficialName')
          : (providers.find(p => p.id === pid)?.name || pid)
      ))
      const tierCount = Object.values(state.tierModels || {}).filter(Boolean).length
      return `
        <div class="sw-compat-panel" style="display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span class="sw-pill is-router">${esc(t('sw.badgeAggregate'))}</span>
              <span class="sw-pill">${esc(t('sw.configuredProvidersCount', { count: enabledPool.length }))}</span>
              ${tierCount ? `<span class="sw-pill is-ok">${esc(t('sw.drawerTierTitle'))}: ${tierCount}</span>` : ''}
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="dr-go-routing-tab" style="height:24px;padding:0 10px;font-size:11px">
              ${esc(t('sw.tabRouting'))} →
            </button>
          </div>
          <div style="font-size:11.5px;color:var(--text-secondary);line-height:1.5">
            ${esc(t('sw.drawerHintAggregate'))}
          </div>
          ${chainNames.length ? `
            <div style="font-size:11.5px;color:var(--text-secondary)">
              <strong>${esc(t('sw.foChainVisualLabel'))}:</strong>
              <span class="sw-mono">${esc(chainNames.join(' → '))}</span>
            </div>
          ` : ''}
        </div>
      `
    }

    const renderProviderConfigBody = (currentApp, account, officialBound, officialModels, isOfficialSelected, selectedProv, modelSuggestions, compatMeta, isTomlCommonApp) => `
      <div>
        <label class="sw-field-label">${esc(t('sw.fieldMode'))}</label>
        <div class="sw-segmented">
          <button type="button" class="sw-seg-btn ${state.routeMode === 'direct' ? 'is-active' : ''}" data-dr-mode="direct">${esc(t('sw.drawerModeDirect'))}</button>
          <button type="button" class="sw-seg-btn ${state.routeMode === 'router' ? 'is-active' : ''}" data-dr-mode="router">${esc(t('sw.drawerModeRouter'))}</button>
          <button type="button" class="sw-seg-btn ${state.routeMode === 'aggregate' ? 'is-active' : ''}" data-dr-mode="aggregate">${esc(t('sw.drawerModeAggregate'))}</button>
        </div>
        <div class="sw-field-hint" style="margin-top:6px">
          ${esc(modeHintText(state.routeMode))}
        </div>
      </div>

      ${renderAggregateSummary(currentApp)}

      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
          <label class="sw-field-label" style="margin:0">${esc(t('sw.drawerSelectPrimary'))}</label>
          <button type="button" class="btn btn-ghost btn-sm" id="dr-add-third" data-dr-add-third style="height:24px;padding:0 8px;font-size:11.5px">${esc(t('sw.drawerQuickAddThird'))}</button>
        </div>

        <div class="sw-choice-list">
          <div class="sw-choice-card is-official ${isOfficialSelected ? 'is-selected' : ''}" data-dr-prov="clawpanel-official" role="button" tabindex="0">
            <div class="sw-choice-card-main">
              <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1">
                ${renderOfficialBrandIcon(28)}
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:12.5px">${esc(t('sw.providerOfficialName'))}</strong>
                    <span class="sw-pill is-router">${esc(t('sw.officialBuiltInBadge'))}</span>
                    ${officialBound ? `<span class="sw-pill is-ok">${esc(account.member?.email_masked || t('sw.officialBoundBadge'))}</span>` : ''}
                  </div>
                  <div style="font-size:11px;color:var(--text-secondary);margin-top:2px;line-height:1.45">
                    ${esc(isOfficialSelected
                      ? t('sw.officialDrawerSelectedDesc')
                      : (officialBound ? t('sw.officialDrawerReadyDesc') : t('sw.officialDrawerGuestDesc')))}
                  </div>
                </div>
              </div>
              <div class="sw-choice-card-side">
                ${!officialBound ? `<button type="button" class="btn btn-secondary btn-sm sw-choice-inline-btn" id="dr-go-account">${esc(t('sw.loginBindOfficialArrow'))}</button>` : ''}
                <span class="sw-choice-status ${isOfficialSelected ? 'is-selected' : ''}">
                  ${esc(isOfficialSelected ? t('sw.selectedCheck') : t('sw.selectAction'))}
                </span>
              </div>
            </div>
            ${officialBound && !isOfficialSelected ? `
              <label class="sw-choice-subcheck">
                <input type="checkbox" id="dr-official-fb" ${state.officialFallback ? 'checked' : ''}>
                <span>${esc(t('sw.officialFallbackToggle'))}</span>
              </label>
            ` : ''}
          </div>

          ${providers.length ? providers.map(p => {
            const selected = state.providerId === p.id
            const isDisabled = p.enabled === false
            return `
              <button type="button" class="sw-choice-card ${selected ? 'is-selected' : ''}" style="${isDisabled ? 'opacity:0.65' : ''}" data-dr-prov="${esc(p.id)}">
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:12.5px">${esc(p.name)}</strong>
                    <span class="sw-pill sw-mono">${esc(p.protocol)}</span>
                    ${isDisabled ? `<span class="sw-pill is-warn">${esc(t('sw.disabledLabel'))}</span>` : ''}
                    ${p.providerConfig?.balanceSnapshot?.summary ? `<span class="sw-pill is-ok sw-mono">${esc(p.providerConfig.balanceSnapshot.summary)}</span>` : ''}
                  </div>
                  <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.baseUrl)}</div>
                </div>
                <span style="font-size:12px;color:${selected ? 'var(--accent)' : 'var(--text-tertiary)'};font-weight:600;flex-shrink:0">
                  ${esc(selected ? t('sw.selectedCheck') : t('sw.selectAction'))}
                </span>
              </button>
            `
          }).join('') : `
            <div class="sw-empty sw-empty-compact">
              <div style="font-size:12px;color:var(--text-secondary)">${esc(t('sw.drawerEmptyProviders'))}</div>
              <div style="margin-top:10px;display:flex;justify-content:center">
                <button type="button" class="btn btn-primary btn-sm" data-dr-add-third>${esc(t('sw.drawerEmptyAddProviderBtn'))}</button>
              </div>
            </div>
          `}
        </div>
      </div>

      <div>
        <label class="sw-field-label">${esc(t('sw.fieldModel'))}</label>
        <div id="dr-model-host"></div>
        <div class="sw-field-hint">${esc(t('sw.drawerModelHint'))}</div>
      </div>

      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
          <label class="sw-field-label" style="margin:0">${esc(t('sw.compatTitle'))}</label>
          <button type="button" class="btn btn-secondary btn-sm" id="dr-compat-check" ${state.compatBusy ? 'disabled' : ''}>
            ${esc(state.compatBusy ? t('sw.compatCheckingBtn') : t('sw.compatCheckBtn'))}
          </button>
        </div>
        ${state.compatResult ? `
          <div class="sw-compat-panel">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
              <span class="sw-pill ${compatMeta.cls}">${esc(compatMeta.label)}</span>
              ${state.compatResult.modelId ? `<span class="sw-mono" style="font-size:11px;color:var(--text-tertiary)">${esc(state.compatResult.modelId)}</span>` : ''}
            </div>
            ${(state.compatResult.checks || []).map(chk => `
              <div class="sw-compat-row">
                <span class="sw-compat-dot ${compatDotClass(chk.status)}"></span>
                <div style="min-width:0;flex:1">
                  <div style="font-size:12px;font-weight:600;color:var(--text-primary)">${esc(tr(`sw.compatCheck_${chk.id}`, chk.label || chk.id))}</div>
                  ${chk.detail ? `<div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px;line-height:1.4">${esc(chk.detail)}</div>` : ''}
                </div>
                ${chk.fixAction === 'switch_to_router' ? (
                  state.routeMode !== 'router'
                    ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-fix-router style="height:24px;padding:0 8px;font-size:11px;flex-shrink:0">${esc(t('sw.compatSwitchToRouterBtn'))}</button>`
                    : `<span class="sw-pill is-ok" style="flex-shrink:0">${esc(t('sw.compatFixedBadge'))}</span>`
                ) : ''}
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>

      ${currentApp.id === 'claude-code' && state.routeMode !== 'direct' ? `
        <div>
          <label class="sw-field-label">${esc(t('sw.drawerTierTitle'))}</label>
          <div class="sw-grid-3">
            <div>
              <span style="font-size:11px;color:var(--text-tertiary)">Haiku</span>
              <input class="sw-input sw-mono" id="dr-tier-haiku" value="${esc(state.tierModels.haiku || '')}" placeholder="${esc(t('sw.tierFastPlaceholder'))}">
            </div>
            <div>
              <span style="font-size:11px;color:var(--text-tertiary)">Sonnet</span>
              <input class="sw-input sw-mono" id="dr-tier-sonnet" value="${esc(state.tierModels.sonnet || '')}" placeholder="${esc(t('sw.tierMainPlaceholder'))}">
            </div>
            <div>
              <span style="font-size:11px;color:var(--text-tertiary)">Opus</span>
              <input class="sw-input sw-mono" id="dr-tier-opus" value="${esc(state.tierModels.opus || '')}" placeholder="${esc(t('sw.tierFlagshipPlaceholder'))}">
            </div>
          </div>
        </div>
      ` : ''}

      <details id="dr-common-details" ${state.commonExpanded ? 'open' : ''}>
        <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--text-secondary);user-select:none">
          ${esc(t('sw.drawerCommonConfigTitle'))}
        </summary>
        <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:8px;border:1px solid var(--sw-border);background:var(--sw-surface-subtle)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <div class="sw-tabs">
              <button type="button" class="sw-tab ${state.commonScope === 'app' ? 'is-active' : ''}" data-dr-common-scope="app">${esc(t('sw.drawerCommonScopeApp', { app: currentApp.name }))}</button>
              <button type="button" class="sw-tab ${state.commonScope === 'global' ? 'is-active' : ''}" data-dr-common-scope="global">${esc(t('sw.drawerCommonScopeGlobal'))}</button>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="dr-common-save" ${state.commonSaving ? 'disabled' : ''}>${esc(t('sw.drawerCommonSaveBtn'))}</button>
          </div>
          <textarea class="sw-textarea sw-mono" id="dr-common-snippet" style="min-height:92px"
            placeholder="${esc(isTomlCommonApp ? '# TOML or JSON\n[features]\n...' : '{\n  "env": {}\n}')}">${esc(state.commonDraftText)}</textarea>
          <div style="font-size:11px;color:var(--text-tertiary)">
            ${esc(isTomlCommonApp ? t('sw.drawerCommonHintToml') : t('sw.drawerCommonHintJson'))}
          </div>
        </div>
      </details>

      ${renderSnapshotsSection()}
    `

    const renderDrawerFooter = (currentApp, tier) => {
      if (state.activeTab === 'instances') {
        return `<button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.close'))}</button>`
      }
      if (tier === 'provider' && state.activeTab === 'config') {
        return `
          <div style="display:flex;align-items:center;gap:6px">
            <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.cancel'))}</button>
            <button type="button" class="btn btn-ghost btn-sm" id="dr-preview-changes" ${state.busy ? 'disabled' : ''}>${esc(t('sw.drawerPreviewChanges'))}</button>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="dr-apply" ${state.busy ? 'disabled' : ''}>${esc(state.busy ? t('sw.drawerApplyingNow') : t('sw.drawerApplyNow'))}</button>
        `
      }
      if (tier === 'provider' && state.activeTab === 'details') {
        return `
          <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.close'))}</button>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-secondary btn-sm" id="dr-back-config">${esc(t('sw.drawerBackToConfigTab'))}</button>
            <button type="button" class="btn btn-primary btn-sm" data-dr-asset-tab="mcp">${esc(t('sw.drawerGoAssetsCenter'))}</button>
          </div>
        `
      }
      if (tier === 'asset') {
        return `
          <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.close'))}</button>
          <button type="button" class="btn btn-primary btn-sm" data-dr-asset-tab="mcp">${esc(t('sw.drawerGoAssetsCenter'))}</button>
        `
      }
      if (tier === 'suite') {
        const isRemoteNode = getActiveSwitchNode().id !== 'local'
        return `
          <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.close'))}</button>
          <div style="display:flex;gap:8px">
            ${currentApp.deepRoute ? `<button type="button" class="btn btn-secondary btn-sm" id="dr-deep-route">${esc(t('sw.drawerOpenProductPage'))}</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="dr-launch"
              ${isRemoteNode || state.actionBusy || currentApp.capabilities?.launchable === false ? 'disabled' : ''}
              title="${esc(isRemoteNode ? tr('sw.remoteSwitchDisabledLaunch', '远程节点不支持在本地拉起客户端') : '')}">
              ${esc(t('sw.btnLaunchClient'))}
            </button>
          </div>
        `
      }
      // uninstalled：主操作统一在顶部「安装与维护」区块中呈现
      return `
        <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.close'))}</button>
      `
    }

    const renderDrawer = () => {
      const currentApp = state.app
      const tier = getDrawerTier(currentApp)
      const isSuite = Boolean(currentApp.capabilities?.versionManage)
      const isRemoteNode = getActiveSwitchNode().id !== 'local'
      const upd = state.updateInfo
      const latestClean = upd?.latestVersion ? String(upd.latestVersion).replace(/^v/i, '') : ''
      const cleanVer = formatVersionBadge(currentApp.version)
      const hasBinaryPath = Boolean(String(currentApp.binaryPath || '').trim())
      const canOpenTerminal = Boolean(currentApp.installed && hasBinaryPath && !isSuite)
      const canCheckUpdate = Boolean(currentApp.installed && (isSuite || currentApp.installPkg))
      // 自动托管工具在「安装与维护」可见时，头部不再重复渲染检查更新 / 升级按钮
      const lifecycleVisible = tier !== 'provider' || state.activeTab === 'details'
      const headerUpdate = canCheckUpdate && !(lifecycleVisible && !isSuite)
      const showQuickActions = currentApp.installed && (isSuite || headerUpdate || canOpenTerminal || Boolean(currentApp.deepRoute))

      const account = getPlatformAccount()
      const officialBound = account?.phase === 'bound'
      const officialModels = getOfficialModels(account)
      const isOfficialSelected = state.providerId === 'clawpanel-official'
      const selectedProv = isOfficialSelected ? null : providers.find(p => p.id === state.providerId)
      const modelSuggestions = buildDrawerModelList(selectedProv, isOfficialSelected, officialModels, state.modelId)
      const compatMeta = state.compatResult ? compatOverallMeta(state.compatResult.overall) : null
      const isTomlCommonApp = state.commonScope === 'app' && ['codex', 'chatgpt', 'kimi-code'].includes(currentApp.id)

      modelPicker?.destroy?.()
      modelPicker = null

      let bodyHtml = ''
      if (tier === 'uninstalled') {
        bodyHtml = renderUninstalledBody(currentApp)
      } else if (tier === 'suite') {
        bodyHtml = renderSuiteBody(currentApp, upd, latestClean)
      } else if (state.activeTab === 'instances' && currentApp.instanceSpec?.kind) {
        bodyHtml = renderInstancesBody(currentApp)
      } else if (tier === 'asset') {
        bodyHtml = renderDetailsAndAssetsBody(currentApp, { showLiveSection: false, showSnapshots: true })
      } else if (state.activeTab === 'details') {
        bodyHtml = renderDetailsAndAssetsBody(currentApp, { showLiveSection: true, showSnapshots: false })
      } else {
        bodyHtml = renderProviderConfigBody(
          currentApp,
          account,
          officialBound,
          officialModels,
          isOfficialSelected,
          selectedProv,
          modelSuggestions,
          compatMeta,
          isTomlCommonApp
        )
      }

      drawer.innerHTML = `
        <div class="sw-drawer-head">
          <div class="sw-drawer-head-top">
            <div style="display:flex;align-items:center;gap:11px;min-width:0;flex:1">
              ${renderAppBrandBadge(currentApp, 36)}
              <div style="min-width:0;flex:1">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <span style="font-size:15px;font-weight:700;color:var(--text-primary)">${esc(currentApp.name)}</span>
                  ${cleanVer ? `<span class="sw-pill sw-mono">${esc(cleanVer)}</span>` : ''}
                  ${headerStatusBadgeHtml(currentApp, tier)}
                </div>
                <div style="font-size:11.5px;color:var(--text-tertiary);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(tr(`sw.catalogDesc_${currentApp.id}`, currentApp.description) || currentApp.configDir)}">
                  ${esc(tr(`sw.catalogDesc_${currentApp.id}`, currentApp.description) || currentApp.configDir)}
                </div>
              </div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
              <button type="button" class="btn btn-sm sw-drawer-pin-btn ${currentApp.preference?.pinned ? 'is-pinned' : ''}" id="dr-pin-toggle"
                title="${esc(currentApp.preference?.pinned ? t('sw.unpinBtnTitle') : t('sw.pinBtnTitle'))}"
                aria-pressed="${Boolean(currentApp.preference?.pinned)}">
                ${currentApp.preference?.pinned ? STAR_FILLED_SVG : STAR_OUTLINE_SVG}
                <span>${esc(currentApp.preference?.pinned ? t('sw.drawerPinnedBtn') : t('sw.drawerPinBtn'))}</span>
              </button>
              <button type="button" class="btn btn-ghost btn-sm" id="dr-close" aria-label="${esc(t('common.close'))}">✕</button>
            </div>
          </div>
          ${showQuickActions ? `
            <div class="sw-drawer-quick-actions">
              ${isSuite ? `
                <button type="button" class="btn btn-primary btn-sm" id="dr-launch"
                  ${isRemoteNode || state.actionBusy || currentApp.capabilities?.launchable === false ? 'disabled' : ''}
                  title="${esc(isRemoteNode ? tr('sw.remoteSwitchDisabledLaunch', '远程节点不支持在本地拉起客户端') : '')}">
                  ${esc(t('sw.btnLaunchClient'))}
                </button>
              ` : ''}
              ${headerUpdate ? (
                upd?.hasUpdate ? (
                  !isSuite && currentApp.installPkg
                    ? `<button type="button" class="btn btn-secondary btn-sm" data-dr-lc="upgrade" ${state.actionBusy ? 'disabled' : ''}>${esc(`v${latestClean} ${t('sw.oneClickUpgradeBtn')}`)}</button>`
                    : `<button type="button" class="btn btn-secondary btn-sm" data-dr-download="${esc(upd.downloadUrl || currentApp.downloadUrl)}">${esc(`v${latestClean} ${t('sw.downloadUpdateBtn')}`)}</button>`
                ) : `
                  <button type="button" class="btn btn-secondary btn-sm" id="dr-check-update" ${state.checkingUpdate ? 'disabled' : ''}>
                    ${esc(state.checkingUpdate ? t('sw.checkingUpdateBtn') : (upd ? t('sw.upToDateShort') : t('sw.btnCheckUpdate')))}
                  </button>
                `
              ) : ''}
              ${canOpenTerminal ? `
                <button type="button" class="btn btn-secondary btn-sm" id="dr-terminal"
                  ${isRemoteNode ? 'disabled' : ''}
                  title="${esc(isRemoteNode ? t('sw.remoteTerminalUnsupported') : t('sw.btnTerminalTitle', { bin: currentApp.binary || currentApp.binaryPath }))}"
                  style="display:inline-flex;align-items:center;gap:4px">
                  ${TERM_SVG}<span>${esc(t('sw.btnTerminal'))}</span>
                </button>
              ` : ''}
              ${currentApp.deepRoute ? `
                <button type="button" class="btn btn-ghost btn-sm" id="dr-deep-route">
                  ${esc(isSuite ? t('sw.drawerOpenProductPage') : t('sw.btnWorkbench'))}
                </button>
              ` : ''}
            </div>
          ` : ''}
        </div>

        ${(tier === 'provider' || (tier === 'asset' && currentApp.instanceSpec?.kind)) ? `
          <div class="sw-drawer-tabs-bar">
            <div class="sw-tabs">
              ${tier === 'provider' ? `
                <button type="button" class="sw-tab ${state.activeTab === 'config' ? 'is-active' : ''}" data-dr-tab="config">${esc(t('sw.drawerTabModelConfig'))}</button>
              ` : ''}
              ${currentApp.instanceSpec?.kind ? `
                <button type="button" class="sw-tab ${state.activeTab === 'instances' ? 'is-active' : ''}" data-dr-tab="instances">${esc(t('sw.instTabTitle'))}${state.instances.length ? ` (${state.instances.length})` : ''}</button>
              ` : ''}
              <button type="button" class="sw-tab ${state.activeTab === 'details' ? 'is-active' : ''}" data-dr-tab="details">${esc(t('sw.drawerTabDetailsLifecycle'))}</button>
            </div>
          </div>
        ` : ''}

        <div class="sw-drawer-body">${bodyHtml}</div>
        <div class="sw-drawer-foot">${renderDrawerFooter(currentApp, tier)}</div>
      `

      const modelHost = drawer.querySelector('#dr-model-host')
      if (modelHost) {
        modelPicker = mountModelPicker(modelHost, {
          id: 'dr-model',
          value: state.modelId,
          models: modelSuggestions,
          placeholder: selectedProv?.defaultModel || officialModels[0] || t('sw.drawerModelPlaceholder'),
          onChange: val => { state.modelId = String(val || '').trim() },
          onInput: val => { state.modelId = String(val || '').trim() },
        })
      }
      enhanceSwSelects(drawer)
    }

    const syncInputsFromDom = () => {
      const mEl = drawer.querySelector('#dr-model')
      if (mEl) state.modelId = mEl.value.trim()
      const fbEl = drawer.querySelector('#dr-official-fb')
      if (fbEl) state.officialFallback = Boolean(fbEl.checked)
      const commonDetails = drawer.querySelector('#dr-common-details')
      if (commonDetails) state.commonExpanded = commonDetails.open
      const commonTextEl = drawer.querySelector('#dr-common-snippet')
      if (commonTextEl) state.commonDraftText = commonTextEl.value
      const customDirEl = drawer.querySelector('#dr-custom-dir')
      if (customDirEl) state.customConfigDir = customDirEl.value
      if (state.app.id === 'claude-code' && drawer.querySelector('#dr-tier-haiku')) {
        const next = {}
        const h = drawer.querySelector('#dr-tier-haiku')?.value.trim()
        const s = drawer.querySelector('#dr-tier-sonnet')?.value.trim()
        const o = drawer.querySelector('#dr-tier-opus')?.value.trim()
        if (h) next.haiku = h
        if (s) next.sonnet = s
        if (o) next.opus = o
        state.tierModels = next
      }
      syncInstanceDraftFromDom()
    }

    backdrop.addEventListener('input', e => {
      if (e.target.id === 'dr-custom-dir') {
        state.customConfigDir = e.target.value
        state.dirDirty = e.target.value.trim() !== state.initialCustomConfigDir
      } else if (e.target.id === 'dr-common-snippet') {
        state.commonDraftText = e.target.value
        state.commonDirty = e.target.value !== state.initialCommonDraftText
      }
    })

    backdrop.addEventListener('change', async e => {
      if (e.target.id === 'dr-edition') {
        try {
          await api.switchAppPrefsSave({ appId: state.app.id, edition: e.target.value })
          toast(t('sw.editionSaved'), 'success')
          await refreshCurrentApp()
          await onSaved()
          renderDrawer()
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      } else if (e.target.id === 'dr-inst-del-dir') {
        state.instDeleteDir = Boolean(e.target.checked)
      }
    })

    backdrop.addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-dr-prov]')) {
        e.preventDefault()
        e.target.click()
      }
    })

    backdrop.addEventListener('click', async e => {
      if (e.target === backdrop || e.target.closest('#dr-close') || e.target.closest('#dr-cancel')) {
        close(null)
        return
      }

      const openLogsBtn = e.target.closest('[data-dr-open-logs]')
      if (openLogsBtn) {
        swProgress.openDock({ appId: openLogsBtn.dataset.drOpenLogs, expandLogs: true })
        return
      }

      const drPinBtn = e.target.closest('#dr-pin-toggle')
      if (drPinBtn) {
        const nextPinned = !Boolean(state.app.preference?.pinned)
        await withButtonLoading(drPinBtn, async () => {
          try {
            await api.switchAppPrefsSave({ appId: state.app.id, pinned: nextPinned })
            state.app = {
              ...state.app,
              preference: { ...(state.app.preference || {}), pinned: nextPinned },
            }
            toast(nextPinned
              ? t('sw.pinnedToast', { name: state.app.name })
              : t('sw.unpinnedToast', { name: state.app.name }), 'success')
            await onSaved()
            if (!closed) renderDrawer()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          }
        }, { compact: true })
        return
      }

      const copyBtn = e.target.closest('[data-dr-copy]')
      if (copyBtn) {
        await copyText(copyBtn.dataset.drCopy)
        return
      }

      const tabBtn = e.target.closest('[data-dr-tab]')
      if (tabBtn) {
        const nextTab = tabBtn.dataset.drTab
        if (nextTab && nextTab !== state.activeTab) {
          syncInputsFromDom()
          state.activeTab = nextTab
          renderDrawer()
        }
        return
      }

      if (e.target.closest('#dr-inst-refresh')) {
        await reloadInstances()
        if (!closed) renderDrawer()
        return
      }

      if (e.target.closest('#dr-inst-new')) {
        syncInputsFromDom()
        state.instFormOpen = true
        state.instDraft = {
          id: '',
          name: '',
          providerId: state.providerId || '',
          modelId: state.modelId || '',
          routeMode: state.routeMode || 'direct',
          extraArgsText: '',
          extraEnvText: '',
          pinned: false,
        }
        renderDrawer()
        return
      }

      if (e.target.closest('#dr-inst-cancel-form')) {
        state.instFormOpen = false
        renderDrawer()
        return
      }

      const instEditBtn = e.target.closest('[data-inst-edit]')
      if (instEditBtn) {
        const target = state.instances.find(i => i.id === instEditBtn.dataset.instEdit)
        if (!target) return
        state.instFormOpen = true
        state.instDraft = {
          id: target.id,
          name: target.name,
          providerId: target.providerId || '',
          modelId: target.modelId || '',
          routeMode: target.routeMode || 'direct',
          extraArgsText: (target.extraArgs || []).join(' '),
          extraEnvText: formatInstEnvText(target.extraEnv),
          pinned: Boolean(target.pinned),
        }
        renderDrawer()
        return
      }

      const instSaveBtn = e.target.closest('#dr-inst-save')
      if (instSaveBtn) {
        if (state.instBusy) return
        syncInstanceDraftFromDom()
        state.instBusy = true
        await withButtonLoading(instSaveBtn, async () => {
          try {
            const d = state.instDraft
            const res = await api.switchInstanceSave({
              id: d.id,
              appId: state.app.id,
              name: d.name,
              profileDir: '',
              providerId: d.providerId,
              modelId: d.modelId,
              routeMode: d.routeMode,
              extraArgs: parseInstArgsText(d.extraArgsText),
              extraEnv: parseInstEnvText(d.extraEnvText),
              launchMode: state.app.instanceSpec?.kind === 'user-data-dir' ? 'gui' : 'terminal',
              pinned: Boolean(d.pinned),
            })
            state.instFormOpen = false
            toast(t('sw.instSavedToast', { name: res?.instance?.name || d.name }), 'success')
            await reloadInstances()
            await onSaved()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.instBusy = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      const instLaunchBtn = e.target.closest('[data-inst-launch]')
      if (instLaunchBtn) {
        if (state.instBusy) return
        const id = instLaunchBtn.dataset.instLaunch
        const inst = state.instances.find(i => i.id === id)
        state.instBusy = true
        await withButtonLoading(instLaunchBtn, async () => {
          try {
            await api.switchInstanceLaunch(id)
            toast(t('sw.instLaunchedToast', { name: inst?.name || id }), 'success')
            await reloadInstances()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.instBusy = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      const instStopBtn = e.target.closest('[data-inst-stop]')
      if (instStopBtn) {
        if (state.instBusy) return
        const id = instStopBtn.dataset.instStop
        const inst = state.instances.find(i => i.id === id)
        state.instBusy = true
        await withButtonLoading(instStopBtn, async () => {
          try {
            await api.switchInstanceStop(id)
            toast(t('sw.instStoppedToast', { name: inst?.name || id }), 'success')
            await reloadInstances()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.instBusy = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      const instPinBtn = e.target.closest('[data-inst-pin]')
      if (instPinBtn) {
        const id = instPinBtn.dataset.instPin
        const inst = state.instances.find(i => i.id === id)
        if (!inst) return
        await withButtonLoading(instPinBtn, async () => {
          try {
            await api.switchInstanceSave({
              id: inst.id,
              appId: inst.appId,
              name: inst.name,
              profileDir: inst.profileDir,
              providerId: inst.providerId,
              modelId: inst.modelId,
              routeMode: inst.routeMode,
              extraArgs: inst.extraArgs || [],
              extraEnv: inst.extraEnv || {},
              launchMode: inst.launchMode || 'terminal',
              pinned: !Boolean(inst.pinned),
            })
            await reloadInstances()
            await onSaved()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            if (!closed) renderDrawer()
          }
        }, { compact: true })
        return
      }

      const instDelBtn = e.target.closest('[data-inst-delete]')
      if (instDelBtn) {
        if (state.instBusy) return
        const id = instDelBtn.dataset.instDelete
        const inst = state.instances.find(i => i.id === id)
        if (!await showConfirm(t('sw.instDeleteDirConfirm', { name: inst?.name || id }))) return
        state.instBusy = true
        await withButtonLoading(instDelBtn, async () => {
          try {
            await api.switchInstanceDelete({ id, deleteProfileDir: state.instDeleteDir })
            toast(t('sw.instDeletedToast', { name: inst?.name || id }), 'success')
            await reloadInstances()
            await onSaved()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.instBusy = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      if (e.target.closest('#dr-back-config')) {
        syncInputsFromDom()
        state.activeTab = 'config'
        renderDrawer()
        return
      }

      const assetTabBtn = e.target.closest('[data-dr-asset-tab]')
      if (assetTabBtn) {
        sessionStorage.setItem('clawpanel_assets_tab', assetTabBtn.dataset.drAssetTab)
        close(null)
        await goRoute('/assets')
        return
      }

      if (e.target.closest('#dr-deep-route')) {
        const target = state.app.deepRoute
        if (target) {
          close(null)
          await goRoute(target)
        }
        return
      }

      if (e.target.closest('#dr-setup-route')) {
        const target = state.app.setupRoute
        if (target) {
          close(null)
          await goRoute(target)
        }
        return
      }

      const dlBtn = e.target.closest('[data-dr-download]')
      if (dlBtn) {
        const url = dlBtn.dataset.drDownload
        if (url) openExternalUrl(url).catch(err => toast(err?.message || String(err), 'error'))
        return
      }

      if (e.target.closest('#dr-wsl-fill')) {
        const inp = drawer.querySelector('#dr-custom-dir')
        if (inp) {
          const sub = wslSubdirForApp(state.app).replace(/\//g, '\\')
          const tpl = sub
            ? `\\\\wsl.localhost\\Ubuntu\\home\\<user>\\${sub}`
            : '\\\\wsl.localhost\\Ubuntu\\home\\<user>'
          inp.value = tpl
          state.customConfigDir = tpl
          state.dirDirty = tpl !== state.initialCustomConfigDir
          inp.focus()
          const startIdx = tpl.indexOf('<user>')
          if (startIdx >= 0) inp.setSelectionRange(startIdx, startIdx + 6)
          toast(t('sw.wslPromptHint'), 'info')
        }
        return
      }

      const saveCustomDirBtn = e.target.closest('#dr-save-custom-dir')
      if (saveCustomDirBtn) {
        if (state.savingDir) return
        syncInputsFromDom()
        state.savingDir = true
        await withButtonLoading(saveCustomDirBtn, async () => {
          try {
            const cleanDir = state.customConfigDir.trim()
            await api.switchAppPrefsSave({
              appId: state.app.id,
              customConfigDir: cleanDir,
            })
            state.initialCustomConfigDir = cleanDir
            state.dirDirty = false
            toast(t('sw.customDirSaved'), 'success')
            await refreshCurrentApp()
            await onSaved()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.savingDir = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      const checkUpdBtn = e.target.closest('#dr-check-update, [data-dr-lc="check"]')
      if (checkUpdBtn) {
        if (state.checkingUpdate) return
        state.checkingUpdate = true
        await withButtonLoading(checkUpdBtn, async () => {
          try {
            const res = await api.switchAppCheckUpdate({ appId: state.app.id })
            if (res) {
              state.updateInfo = res
              onUpdateChecked?.(state.app.id, res)
            }
            const latestVer = String(res?.latestVersion || res?.currentVersion || '').replace(/^v/i, '')
            if (!res?.hasUpdate) {
              toast(t('sw.upToDateToast', {
                name: state.app.name,
                version: latestVer ? `v${latestVer}` : (state.app.version || '—'),
              }), 'info')
            }
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.checkingUpdate = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      const launchBtn = e.target.closest('#dr-launch')
      if (launchBtn) {
        if (state.actionBusy) return
        state.actionBusy = true
        await withButtonLoading(launchBtn, async () => {
          try {
            await api.switchAppLaunch({ appId: state.app.id })
            toast(t('sw.suiteLaunched', { name: state.app.name }), 'success')
            await refreshCurrentApp()
            await onSaved()
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.actionBusy = false
            if (!closed) renderDrawer()
          }
        })
        return
      }

      const lcBtn = e.target.closest('[data-dr-lc]')
      if (lcBtn) {
        if (state.actionBusy) return
        const action = lcBtn.dataset.drLc
        const { id: appId, name } = state.app
        if (action === 'reinstall' && !await showConfirm(t('sw.reinstallConfirm', { name }))) return
        if (action === 'uninstall' && !await showConfirm(t('sw.uninstallConfirm', { name }))) return
        if (closed || state.actionBusy) return
        state.actionBusy = true
        state.uninstallWarning = ''
        state.uninstallRemainingPath = ''
        let shouldClose = false
        await withButtonLoading(lcBtn, async () => {
          try {
            const res = await runAppLifecycle(action, appId, { appName: name, glyph: state.app.glyph })
            state.updateInfo = null
            onUpdateChecked?.(appId, null)
            if (action === 'uninstall' && (res?.fullyRemoved === false || res?.remainingBinaryPath)) {
              const remPath = String(res.remainingBinaryPath || '').trim()
              const hint = res.remainingHint || t('sw.uninstallPartialToast', { name, path: remPath })
              state.uninstallWarning = hint
              state.uninstallRemainingPath = remPath
              toast(hint, 'warning')
              await refreshCurrentApp()
              await onSaved({ action, appId, partial: true })
            } else {
              shouldClose = action === 'install' || action === 'uninstall'
              toast(lifecycleToast(action, name), 'success')
              if (!shouldClose) await refreshCurrentApp()
              await onSaved({ action, appId })
            }
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.actionBusy = false
          }
        }, { skipDock: true })
        // 安装 / 彻底卸载改变了工具所属分组：关闭抽屉，让用户直接看到工具台上的最新卡片
        if (shouldClose) close({ lifecycle: action, appId })
        else if (!closed) renderDrawer()
        return
      }

      const termBtn = e.target.closest('#dr-terminal')
      if (termBtn) {
        if (state.app.capabilities?.versionManage || !String(state.app.binaryPath || '').trim()) return
        const cwd = String(state.app.configDir || '').trim()
        await withButtonLoading(termBtn, async () => {
          try {
            const binCmd = state.app.binary || state.app.binaryPath
            const res = await api.switchOpenTerminal({ command: binCmd, cwd })
            toast(t('sw.terminalLaunched', { terminal: res?.terminal || 'default', bin: binCmd }), 'success')
          } catch (err) {
            toast(err?.message || String(err), 'error')
          }
        })
        return
      }

      if (e.target.closest('#dr-go-account')) {
        close(null)
        await goRoute('/account')
        return
      }
      if (e.target.closest('#dr-go-routing-tab')) {
        sessionStorage.setItem('clawpanel_router_tab', 'routing')
        close(null)
        await goRoute('/router')
        return
      }
      if (e.target.closest('#dr-add-third') || e.target.closest('[data-dr-add-third]')) {
        close(null)
        sessionStorage.setItem('clawpanel_router_open_add', '1')
        sessionStorage.setItem('clawpanel_router_focus_paste', '1')
        await goRoute('/router')
        return
      }
      const commonScopeBtn = e.target.closest('[data-dr-common-scope]')
      if (commonScopeBtn) {
        syncInputsFromDom()
        state.commonScope = commonScopeBtn.dataset.drCommonScope
        state.commonExpanded = true
        const raw = state.commonScope === 'global'
          ? state.commonDoc.global
          : (state.commonDoc.apps?.[state.app.id] ?? {})
        state.commonDraftText = formatSnippetText(raw)
        state.initialCommonDraftText = state.commonDraftText
        state.commonDirty = false
        renderDrawer()
        return
      }
      const commonSaveBtn = e.target.closest('#dr-common-save')
      if (commonSaveBtn) {
        if (state.commonSaving) return
        syncInputsFromDom()
        state.commonSaving = true
        state.commonExpanded = true
        await withButtonLoading(commonSaveBtn, async () => {
          try {
            const scopeAppId = state.commonScope === 'global' ? '' : state.app.id
            const res = await api.switchSaveCommonConfig({
              appId: scopeAppId,
              snippet: state.commonDraftText,
            })
            state.commonDoc = res || state.commonDoc
            const savedVal = state.commonScope === 'global' ? res?.global : res?.apps?.[state.app.id]
            state.commonDraftText = formatSnippetText(savedVal)
            state.initialCommonDraftText = state.commonDraftText
            state.commonDirty = false
            toast(t('sw.drawerCommonSaved'), 'success')
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.commonSaving = false
            if (!closed) renderDrawer()
          }
        })
        return
      }
      const compatBtn = e.target.closest('#dr-compat-check')
      if (compatBtn) {
        if (state.compatBusy) return
        syncInputsFromDom()
        state.compatBusy = true
        await withButtonLoading(compatBtn, async () => {
          try {
            state.compatResult = await api.switchAppCompatCheck({
              appId: state.app.id,
              providerId: state.providerId,
              modelId: state.modelId,
              routeMode: state.routeMode,
            })
          } catch (err) {
            toast(err?.message || String(err), 'error')
          } finally {
            state.compatBusy = false
            if (!closed) renderDrawer()
          }
        })
        return
      }
      if (e.target.closest('[data-dr-fix-router]')) {
        syncInputsFromDom()
        state.routeMode = 'router'
        toast(t('sw.compatSwitchedToRouter'), 'success')
        renderDrawer()
        return
      }
      const modeBtn = e.target.closest('[data-dr-mode]')
      if (modeBtn) {
        syncInputsFromDom()
        state.routeMode = modeBtn.dataset.drMode
        renderDrawer()
        return
      }
      const provBtn = !e.target.closest('a, input, label.sw-choice-subcheck') ? e.target.closest('[data-dr-prov]') : null
      if (provBtn) {
        syncInputsFromDom()
        const prevPid = state.providerId
        const pid = provBtn.dataset.drProv
        state.providerId = pid
        if (pid !== prevPid) state.compatResult = null
        if (pid === 'clawpanel-official' && state.routeMode === 'direct') {
          state.routeMode = 'router'
        }
        if (pid !== prevPid) {
          if (pid === 'clawpanel-official') {
            const account = getPlatformAccount()
            const officialModels = getOfficialModels(account)
            if (!state.modelId || !officialModels.includes(state.modelId)) {
              state.modelId = officialModels[0] || ''
            }
          } else {
            const nextProv = providers.find(x => x.id === pid)
            const nextModels = (nextProv?.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean)
            if (!state.modelId || !nextModels.includes(state.modelId)) {
              state.modelId = nextProv?.defaultModel || nextModels[0] || ''
            }
          }
        }
        renderDrawer()
        return
      }
      const restoreBtn = e.target.closest('[data-dr-restore]')
      if (restoreBtn) {
        const sid = restoreBtn.dataset.drRestore
        if (!await showConfirm(t('sw.rollbackConfirm'))) return
        await withButtonLoading(restoreBtn, async () => {
          try {
            await api.switchSnapshotRestore(sid)
            toast(t('sw.rollbackSuccess'), 'success')
            await onSaved()
            close({ restored: sid })
          } catch (err) {
            toast(err?.message || String(err), 'error')
          }
        })
        return
      }
      const buildApplyPayload = () => ({
        appId: state.app.id,
        routeMode: state.routeMode,
        providerId: state.providerId,
        modelId: state.modelId,
        tierModels: state.tierModels,
        officialFallback: state.officialFallback,
      })

      // 底部主按钮提交前自动落库未单独点击保存的「自定义目录」与「通用配置片段」
      const flushPendingSideEdits = async () => {
        const cleanDir = String(state.customConfigDir || '').trim()
        if (state.dirDirty || cleanDir !== state.initialCustomConfigDir) {
          await api.switchAppPrefsSave({ appId: state.app.id, customConfigDir: cleanDir })
          state.initialCustomConfigDir = cleanDir
          state.dirDirty = false
        }
        if (state.commonLoaded && (state.commonDirty || state.commonDraftText !== state.initialCommonDraftText)) {
          const scopeAppId = state.commonScope === 'global' ? '' : state.app.id
          const res = await api.switchSaveCommonConfig({ appId: scopeAppId, snippet: state.commonDraftText })
          state.commonDoc = res || state.commonDoc
          const savedVal = state.commonScope === 'global' ? res?.global : res?.apps?.[state.app.id]
          state.commonDraftText = formatSnippetText(savedVal)
          state.initialCommonDraftText = state.commonDraftText
          state.commonDirty = false
        }
      }

      const guardOfficialAccount = async () => {
        const needsOfficial = state.providerId === 'clawpanel-official' || state.officialFallback
        if (!needsOfficial || getPlatformAccount()?.phase === 'bound') return true
        const goLogin = await showConfirm(
          tr('sw.officialLoginRequiredHint', 'ClawPanel 官方通道需要先登录并绑定官方账号，是否立即前往账户页登录？'),
          { variant: 'primary' }
        )
        if (goLogin) {
          close(null)
          await goRoute('/account')
        }
        return false
      }

      const executeApply = async payload => {
        await api.switchAppApply(payload)
        toast(t('sw.drawerAppliedBackedUp'), 'success')
        if (state.app.id === 'openclaw') {
          const wantReload = await showConfirm(t('sw.openclawReloadConfirm'))
          if (wantReload) {
            await api.reloadGateway().then(() => {
              toast(t('sw.openclawReloaded'), 'success')
            }).catch(err => {
              toast(err?.message || String(err), 'warning')
            })
          }
        }
        await onSaved()
        close({ applied: true })
      }

      const previewBtn = e.target.closest('#dr-preview-changes')
      if (previewBtn) {
        if (state.busy) return
        syncInputsFromDom()
        if (state.routeMode === 'direct' && !state.providerId) {
          toast(t('sw.directNeedsProvider'), 'warning')
          return
        }
        if (!await guardOfficialAccount()) return
        state.busy = true
        try {
          await flushPendingSideEdits()
          const payload = buildApplyPayload()
          const plan = await withButtonLoading(previewBtn, () => api.switchAppPlanApply(payload))
          const ok = await showConfigDiffModal(plan)
          if (!ok) {
            state.busy = false
            return
          }
          const applyTarget = drawer.querySelector('#dr-apply') || previewBtn
          await withButtonLoading(applyTarget, () => executeApply(payload))
        } catch (err) {
          toast(err?.message || String(err), 'error')
          state.busy = false
          if (!closed) renderDrawer()
        }
        return
      }

      const applyBtn = e.target.closest('#dr-apply')
      if (applyBtn) {
        if (state.busy) return
        syncInputsFromDom()
        if (state.routeMode === 'direct' && !state.providerId) {
          toast(t('sw.directNeedsProvider'), 'warning')
          return
        }
        if (!await guardOfficialAccount()) return
        state.busy = true
        await withButtonLoading(applyBtn, async () => {
          try {
            await flushPendingSideEdits()
            await executeApply(buildApplyPayload())
          } catch (err) {
            toast(err?.message || String(err), 'error')
            state.busy = false
            if (!closed) renderDrawer()
          }
        })
      }
    })

    renderDrawer()
    offPlatform = onPlatformAccountChange(() => {
      if (closed) return
      syncInputsFromDom()
      renderDrawer()
    })
    void restorePlatformAccount().catch(() => {})
    Promise.all([
      api.switchSnapshotsList(app.id, 6).catch(() => null),
      app.capabilities?.provider ? api.switchGetCommonConfig(app.id).catch(() => null) : Promise.resolve(null),
      app.instanceSpec?.kind ? api.switchInstancesList(app.id).catch(() => null) : Promise.resolve(null),
    ]).then(([snapRes, commonRes, instRes]) => {
      if (closed) return
      if (snapRes) state.snapshots = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : []
      if (commonRes) {
        state.commonDoc = commonRes
        const raw = state.commonScope === 'global' ? commonRes.global : (commonRes.apps?.[app.id] ?? commonRes.snippet)
        state.commonDraftText = formatSnippetText(raw)
        state.initialCommonDraftText = state.commonDraftText
        state.commonDirty = false
        state.commonLoaded = true
      }
      if (instRes) {
        state.instances = Array.isArray(instRes?.instances) ? instRes.instances : []
        state.instancesLoaded = true
      }
      renderDrawer()
    })
  })
}
