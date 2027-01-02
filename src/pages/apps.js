/**
 * Switch-First 默认首页：AI 工具台（#/apps）v2 精炼升级版
 *
 * 设计亮点：
 * - 单行融合指挥条：本地路由实时状态、今日遥测与高频动作一屏呈现；
 * - 双轴筛选：安装状态（已安装 / 未安装 / 全部）× 应用类型，未安装工具一等化且每张卡片都有明确主操作；
 * - 卡片彻底去表单化：专属本地品牌矢量 SVG/PNG 图标 + 紧凑当前线路/模型摘要 + 一键打开右侧配置抽屉；
 * - ClawPanel 官方通道一等化：快捷切换胶囊与配置抽屉均支持直选 `clawpanel-official`；
 * - 中文输入法（IME）安全搜索：仅局部刷新网格区，绝不重建搜索框打断拼音组合；
 * - 远程节点离线逃生舱：无论加载成功或失败，始终保留「切回本机」按钮。
 */
import { api, getActiveSwitchNode, openExternalUrl, setActiveSwitchNode } from '../lib/tauri-api.js'
import { getPlatformAccount, onPlatformAccountChange, restorePlatformAccount } from '../lib/platform-account.js'
import { renderAppBrandBadge } from '../lib/switch-app-icons.js'
import { navigate } from '../router.js'
import { switchEngine } from '../lib/engine-manager.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { enhanceSwSelects } from '../components/sw-select.js'
import { appSourceLabel, closeActiveAppConfigDrawer, formatVersionBadge, getRecentInstalledMap, isWindowsHost, openAppConfigDrawer, recordRecentInstalled, resolveAppLifecycle, runAppLifecycle, wslSubdirForApp } from '../components/app-config-drawer.js'
import { showDeeplinkImportModal } from '../components/deeplink-import-modal.js'
import { swProgress } from '../components/sw-progress-tray.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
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

const SEARCH_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>'
const TERM_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>'
const STAR_OUTLINE_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
const STAR_FILLED_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
const GRIP_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>'
const SORT_ICON_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M7 12h10M11 18h6"/></svg>'

let disposeAccountSub = null
let disposeProgressSub = null
let disposeSwitchUpdatedSub = null
let freshTimer = null

const INSTALL_FILTER_KEY = 'clawpanel_apps_install_filter'
const INSTALL_FILTERS = ['installed', 'uninstalled', 'all']
const SORT_MODE_KEY = 'clawpanel_apps_sort_mode'
const SORT_MODES = ['smart', 'recent', 'custom', 'name']

// 目录默认顺序锚点（供「恢复默认顺序」确定性还原）
const CATALOG_DEFAULT_ORDER = [
  'claude-code', 'claude-desktop', 'codex', 'chatgpt', 'gemini-cli', 'antigravity',
  'cursor', 'windsurf', 'kimi-code', 'qwen-code', 'minimax-code', 'copilot-cli',
  'qoder-cli', 'openclaw', 'hermes', 'opencode', 'deepseek-harness', 'pi', 'oh-my-pi',
  'cline', 'roo-code', 'kiro', 'codebuddy', 'factory-droid', 'aider', 'grok-build',
  'zcode', 'step-code', 'xintian-claw',
]
const CATALOG_RANK = new Map(CATALOG_DEFAULT_ORDER.map((id, idx) => [id, idx]))

function readInstallFilter() {
  try {
    const v = sessionStorage.getItem(INSTALL_FILTER_KEY)
    return INSTALL_FILTERS.includes(v) ? v : 'installed'
  } catch {
    return 'installed'
  }
}

function writeInstallFilter(v) {
  try { sessionStorage.setItem(INSTALL_FILTER_KEY, v) } catch { /* 隐私模式下忽略 */ }
}

function readSortMode() {
  try {
    const v = localStorage.getItem(SORT_MODE_KEY)
    return SORT_MODES.includes(v) ? v : 'smart'
  } catch {
    return 'smart'
  }
}

function writeSortMode(v) {
  try { localStorage.setItem(SORT_MODE_KEY, v) } catch { /* 隐私模式下忽略 */ }
}

export function cleanup() {
  disposeAccountSub?.()
  disposeAccountSub = null
  disposeProgressSub?.()
  disposeProgressSub = null
  disposeSwitchUpdatedSub?.()
  disposeSwitchUpdatedSub = null
  clearTimeout(freshTimer)
  freshTimer = null
  closeActiveAppConfigDrawer()
}

export async function render() {
  cleanup()
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    apps: [],
    providers: [],
    router: null,
    loadSeq: 0,
    busyApp: '',
    checkingUpdateApp: '',
    updateMap: new Map(),
    routerBusy: false,
    showCatalog: false,
    catalogKind: 'all',
    installFilter: readInstallFilter(), // installed | uninstalled | all
    viewFilter: 'all', // all | cli | ide | managed
    sortMode: readSortMode(), // smart | recent | custom | name
    reorderMode: false,
    draggingAppId: '',
    freshAppId: '', // 刚完成安装的工具，卡片短暂高亮以便用户定位
    searchQuery: '',
    isComposing: false,
    envConflicts: [],
    showEnvConflicts: false,
    instancesByApp: new Map(),
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.appsTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.appsHubDesc'))}</p>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-deeplink">${esc(t('sw.deeplinkImport'))}</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-catalog">${esc(t('sw.catalogBtn'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-sw-quick-add">${esc(t('sw.quickAddProvider'))}</button>
      </div>
    </div>
    <div id="sw-apps-root">
      <div class="stat-card loading-placeholder" style="height:54px"></div>
      <div class="sw-app-grid" style="margin-top:14px">
        <div class="stat-card loading-placeholder" style="height:164px"></div>
        <div class="stat-card loading-placeholder" style="height:164px"></div>
        <div class="stat-card loading-placeholder" style="height:164px"></div>
      </div>
    </div>
  `

  disposeAccountSub?.()
  disposeAccountSub = onPlatformAccountChange(() => {
    if (page.isConnected) renderBody(page, state)
  })
  disposeProgressSub?.()
  const onLifecycleProgress = evt => {
    if (!page.isConnected) return
    patchCardProgressSlots(page, evt?.detail || swProgress.getLifecycleSnapshot())
  }
  window.addEventListener('clawpanel:lifecycle-progress', onLifecycleProgress)
  disposeProgressSub = () => window.removeEventListener('clawpanel:lifecycle-progress', onLifecycleProgress)
  const onSwitchUpdated = () => {
    if (page.isConnected) loadData(page, state)
  }
  window.addEventListener('clawpanel:switch-updated', onSwitchUpdated)
  disposeSwitchUpdatedSub = () => window.removeEventListener('clawpanel:switch-updated', onSwitchUpdated)
  void restorePlatformAccount().catch(() => {})
  bindEvents(page, state)
  loadData(page, state)
  return page
}

function normalizeUrlHost(url) {
  return String(url || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '').toLowerCase()
}

function shortHost(url) {
  if (!url) return ''
  try {
    const u = new URL(url)
    return u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '')
  } catch {
    return url
  }
}

function matchProvider(app, providers) {
  if (app.liveMode && app.liveMode !== 'router') {
    const norm = normalizeUrlHost(app.detectedBaseUrl)
    if (!norm) return null
    return providers.find(p => normalizeUrlHost(p.baseUrl) === norm) || null
  }
  if (app.binding?.activeProviderId === 'clawpanel-official') {
    return {
      id: 'clawpanel-official',
      name: t('sw.providerOfficialName'),
      baseUrl: 'https://claw.qt.cool',
      isOfficial: true,
    }
  }
  if (app.binding?.activeProviderId) {
    const hit = providers.find(p => p.id === app.binding.activeProviderId)
    if (hit) return hit
  }
  const norm = normalizeUrlHost(app.detectedBaseUrl)
  if (!norm) return null
  return providers.find(p => normalizeUrlHost(p.baseUrl) === norm) || null
}

function renderRemoteNodeBar(activeNode) {
  if (!activeNode || activeNode.id === 'local') return ''
  return `
    <div class="sw-dirty-bar" id="sw-remote-node-bar">
      <span>${esc(t('sw.remoteNodeControlling', { name: activeNode.name, url: activeNode.url }))}</span>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button>
    </div>
  `
}

async function loadData(page, state) {
  const reqSeq = ++state.loadSeq
  try {
    const [appsRes, provRes, envRes, instRes] = await Promise.all([
      api.switchAppsStatus(),
      api.switchProvidersList(),
      api.switchEnvScan().catch(() => ({ conflicts: [] })),
      api.switchInstancesList().catch(() => ({ instances: [] })),
    ])
    if (reqSeq !== state.loadSeq || !page.isConnected) return
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.router = appsRes?.router || null
    state.providers = Array.isArray(provRes?.providers) ? provRes.providers : []
    state.envConflicts = Array.isArray(envRes?.conflicts) ? envRes.conflicts : []
    const byApp = new Map()
    for (const inst of (instRes?.instances || [])) {
      const k = inst?.appId || ''
      if (!k) continue
      if (!byApp.has(k)) byApp.set(k, [])
      byApp.get(k).push(inst)
    }
    state.instancesByApp = byApp
    renderBody(page, state)
  } catch (err) {
    if (reqSeq !== state.loadSeq || !page.isConnected) return
    const root = page.querySelector('#sw-apps-root')
    const activeNode = getActiveSwitchNode()
    if (root) {
      root.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          ${renderRemoteNodeBar(activeNode)}
          <div class="sw-empty">
            <div>${esc(activeNode.id !== 'local'
              ? t('sw.remoteNodeLoadFailed', { error: err?.message || String(err) })
              : (err?.message || String(err)))}</div>
            <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap">
              ${activeNode.id !== 'local' ? `<button type="button" class="btn btn-primary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-refresh">${esc(t('sw.refreshBtn'))}</button>
            </div>
          </div>
        </div>
      `
    }
  }
}

function liveBadge(app, router) {
  if (app.capabilities?.versionManage) {
    return app.running
      ? `<span class="sw-pill is-running"><span class="sw-status-dot is-on"></span>${esc(t('sw.badgeSuiteRunning'))}</span>`
      : `<span class="sw-pill is-ok">${esc(t('sw.badgeSuiteInstalled'))}</span>`
  }
  if (!app.capabilities?.provider) {
    return `<span class="sw-pill">${esc(t('sw.badgeAssetSync'))}</span>`
  }
  if (app.liveMode === 'router') {
    if (router && router.running === false) {
      return `<span class="sw-pill is-err">${esc(tr('sw.proxyStoppedCardBadge', '代理已停止 · 工具不可用'))}</span>`
    }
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

function renderCommandBar(state) {
  const r = state.router || {}
  const running = Boolean(r.running)
  const today = r.today || {}
  const cost = `$${Number(today.estimatedCostUsd || 0).toFixed(4)}`
  return `
    <div class="sw-command-bar">
      <div class="sw-command-left">
        <span class="sw-status-dot ${running ? 'is-on' : ''}"></span>
        <strong style="font-size:13px">${esc(running ? t('sw.localRouterRunning') : t('sw.localRouterStopped'))}</strong>
        <span class="sw-pill sw-mono">${esc(r.baseUrl || 'http://127.0.0.1:18799')}</span>
        <span class="sw-pill sw-mono">${esc(t('sw.todayTelemetry', { requests: today.requests || 0, cost }))}</span>
        <span class="sw-pill">${esc(t('sw.configuredProvidersCount', { count: state.providers.length }))}</span>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-router-action="${running ? 'stop' : 'start'}" ${state.routerBusy ? 'disabled' : ''}>
          ${esc(running ? t('sw.routerStop') : t('sw.routerStart'))}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-refresh">${esc(t('sw.refreshBtn'))}</button>
        <button type="button" class="btn btn-ghost btn-sm" data-go-route="/router">${esc(t('sw.allProvidersLink'))}</button>
      </div>
    </div>
  `
}

function envSourceLabel(source) {
  if (source === 'process-env') return t('sw.envSourceProcess')
  if (source === 'win-registry-user') return t('sw.envSourceWinUser')
  if (source === 'win-registry-system') return t('sw.envSourceWinSystem')
  return t('sw.envSourceShell')
}

function renderEnvConflictBanner(state) {
  if (!state.envConflicts.length) return ''
  return `
    <div class="sw-dirty-bar" style="flex-direction:column;align-items:stretch;gap:8px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span>${esc(t('sw.envWarningTitle', { count: state.envConflicts.length }))}</span>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-env-toggle">${esc(state.showEnvConflicts ? t('sw.envHideDetails') : t('sw.envViewAndFix'))}</button>
      </div>
      ${state.showEnvConflicts ? `
        <div class="sw-catalog-list">
          ${state.envConflicts.map((c, idx) => `
            <div class="sw-catalog-row" style="padding:8px 10px">
              <div style="min-width:0;flex:1">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong class="sw-mono" style="font-size:12px">${esc(c.varName)}</strong>
                  <span class="sw-pill">${esc(envSourceLabel(c.source))}</span>
                  ${c.maskedValue ? `<span class="sw-pill sw-mono">${esc(c.maskedValue)}</span>` : ''}
                </div>
                <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px;word-break:break-all">
                  ${c.filePath && c.lineNumber
                    ? `${esc(c.filePath)}:${c.lineNumber}`
                    : esc(c.suggestion || c.filePath || t('sw.envParentShellHint'))}
                </div>
              </div>
              ${c.canAutoComment ? `<button type="button" class="btn btn-primary btn-sm" data-env-fix-idx="${idx}">${esc(t('sw.envAutoComment'))}</button>` : ''}
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `
}

function renderCatalogDrawer(state) {
  if (!state.showCatalog) return ''
  const isWin = isWindowsHost()
  const kinds = [
    { id: 'all', label: t('sw.kindAll', { count: state.apps.length }) },
    { id: 'cli', label: t('sw.kindCli', { count: state.apps.filter(a => a.kind === 'cli').length }) },
    { id: 'ide', label: t('sw.kindIde', { count: state.apps.filter(a => a.kind === 'ide').length }) },
    { id: 'managed', label: t('sw.kindManaged', { count: state.apps.filter(a => a.kind === 'managed').length }) },
  ]
  const list = state.catalogKind === 'all'
    ? state.apps
    : state.apps.filter(a => a.kind === state.catalogKind)

  return `
    <div class="sw-panel">
      <div class="sw-panel-head">
        <div>
          <span class="sw-panel-title">${esc(t('sw.catalogTotalTitle', { count: state.apps.length }))}</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            ${esc(t('sw.catalogSubDesc'))}
          </div>
        </div>
        <div class="sw-head-actions">
          <div class="sw-tabs">
            ${kinds.map(k => `
              <button type="button" class="sw-tab ${state.catalogKind === k.id ? 'is-active' : ''}" data-cat-kind="${k.id}">${esc(k.label)}</button>
            `).join('')}
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-catalog-close">${esc(t('sw.collapseBtn'))}</button>
        </div>
      </div>

      <div class="sw-catalog-list">
        ${list.map(app => {
          const pref = app.preference || { visible: true, pinned: false, customConfigDir: '', edition: '' }
          const caps = app.capabilities || {}
          return `
            <div class="sw-catalog-row">
              <div style="display:flex;align-items:center;gap:10px;min-width:220px;flex:1">
                ${renderAppBrandBadge(app, 30)}
                <div style="min-width:0">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:13px">${esc(app.name)}</strong>
                    <span class="sw-pill">${esc(kindLabel(app.kind))}</span>
                    ${app.installed ? `<span class="sw-pill is-ok">${esc(t('sw.readyBadge'))}</span>` : ''}
                    ${caps.provider ? `<span class="sw-pill">${esc(t('sw.capModelSwitch'))}</span>` : ''}
                    ${caps.mcp ? '<span class="sw-pill">MCP</span>' : ''}
                    ${caps.skills ? '<span class="sw-pill">Skills</span>' : ''}
                  </div>
                  <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px;word-break:break-all">
                    ${esc(app.configDir || tr(`sw.catalogDesc_${app.id}`, app.description))}
                  </div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                ${Array.isArray(app.editions) && app.editions.length ? `
                  <select class="sw-select" style="width:155px;height:28px;font-size:11.5px" data-pref-edition="${esc(app.id)}">
                    ${app.editions.map(ed => `<option value="${esc(ed.id)}" ${(pref.edition || app.editions[0].id) === ed.id ? 'selected' : ''}>${esc(ed.label)}</option>`).join('')}
                  </select>
                ` : ''}
                <input class="sw-input sw-mono" style="width:190px;height:28px;font-size:11.5px"
                  data-pref-dir="${esc(app.id)}" value="${esc(pref.customConfigDir || '')}"
                  placeholder="${esc(t('sw.customConfigDirPlaceholder'))}">
                ${isWin ? `<button type="button" class="btn btn-ghost btn-sm" data-pref-wsl="${esc(app.id)}" style="height:28px;padding:0 8px;font-size:11px" title="\\\\wsl.localhost\\Ubuntu\\home\\...">${esc(t('sw.wslPickBtn'))}</button>` : ''}
                <button type="button" class="btn btn-secondary btn-sm" data-pref-pin="${esc(app.id)}">
                  ${esc(pref.pinned ? t('sw.pinnedLabel') : t('sw.pinBtn'))}
                </button>
                <button type="button" class="btn ${pref.visible !== false ? 'btn-primary' : 'btn-ghost'} btn-sm" data-pref-vis="${esc(app.id)}">
                  ${esc(pref.visible !== false ? t('sw.visibleLabel') : t('sw.hiddenLabel'))}
                </button>
              </div>
            </div>
          `
        }).join('')}
      </div>
    </div>
  `
}

function hasAppBinaryPath(app) {
  return Boolean(String(app?.binaryPath || '').trim())
}

function getAppSortOrder(app, fallbackIndex = 0) {
  const raw = app?.preference?.sortOrder
  if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) {
    return Number(raw)
  }
  return (getCatalogRank(app, fallbackIndex) + 1) * 10
}

function getCatalogRank(app, fallbackIndex = 0) {
  if (Number.isFinite(Number(app?.catalogIndex))) return Number(app.catalogIndex)
  if (CATALOG_RANK.has(app?.id)) return CATALOG_RANK.get(app.id)
  return 1000 + fallbackIndex
}

function getInstalledEpochMs(app, recentMap) {
  const boost = Number(recentMap?.[app?.id] || 0)
  const iso = app?.installedAt || app?.preference?.installedAt || ''
  const parsed = iso ? Date.parse(iso) : NaN
  const fromBackend = Number.isFinite(parsed) ? parsed : 0
  return Math.max(boost, fromBackend)
}

/**
 * 按当前选定的排序策略对工具列表排序：
 * - smart: 刚刚安装(10分钟内, 倒序) → 用户置顶(sortOrder 升序) → 自定义顺序(sortOrder 升序) → 目录默认顺序
 * - recent: 用户置顶(sortOrder 升序) → installedAt 倒序 → 目录默认顺序
 * - custom: 用户置顶(sortOrder 升序) → sortOrder 升序 → 目录默认顺序
 * - name: 用户置顶(sortOrder 升序) → 名称 A-Z
 */
function sortAppsList(list, sortMode, recentMap) {
  const mode = SORT_MODES.includes(sortMode) ? sortMode : 'smart'
  const indexed = list.map((app, idx) => ({ app, idx }))
  indexed.sort((A, B) => {
    const a = A.app
    const b = B.app
    const aPinned = Boolean(a.preference?.pinned)
    const bPinned = Boolean(b.preference?.pinned)
    const aOrder = getAppSortOrder(a, A.idx)
    const bOrder = getAppSortOrder(b, B.idx)
    const aCat = getCatalogRank(a, A.idx)
    const bCat = getCatalogRank(b, B.idx)

    if (mode === 'smart') {
      const aRecent = Number(recentMap?.[a.id] || 0)
      const bRecent = Number(recentMap?.[b.id] || 0)
      if ((aRecent > 0) !== (bRecent > 0)) return aRecent > 0 ? -1 : 1
      if (aRecent > 0 && bRecent > 0 && aRecent !== bRecent) return bRecent - aRecent
      if (aPinned !== bPinned) return aPinned ? -1 : 1
      if (aOrder !== bOrder) return aOrder - bOrder
      return aCat - bCat
    }

    if (mode === 'recent') {
      if (aPinned !== bPinned) return aPinned ? -1 : 1
      const aTs = getInstalledEpochMs(a, recentMap)
      const bTs = getInstalledEpochMs(b, recentMap)
      if (aTs !== bTs) return bTs - aTs
      return aCat - bCat
    }

    if (mode === 'name') {
      if (aPinned !== bPinned) return aPinned ? -1 : 1
      const cmp = String(a.name || a.id).localeCompare(String(b.name || b.id), undefined, { sensitivity: 'base' })
      if (cmp !== 0) return cmp
      return aCat - bCat
    }

    // custom
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    if (aOrder !== bOrder) return aOrder - bOrder
    return aCat - bCat
  })
  return indexed.map(item => item.app)
}

function renderCardProgressHtml(task) {
  if (!task || (task.status !== 'running' && task.status !== 'error')) return ''
  const pct = Math.max(0, Math.min(100, Math.round(task.percent || 0)))
  const isErr = task.status === 'error'
  const step = isErr
    ? (task.error || t('sw.progressFailed'))
    : (task.stepLabel || t('sw.progressStepRunning'))
  return `
    <div class="sw-card-progress ${isErr ? 'is-error' : ''}" data-no-card-open>
      <div class="sw-card-progress-head">
        <span class="sw-card-progress-step" title="${esc(step)}">${esc(step)}</span>
        <div class="sw-card-progress-right">
          <span class="sw-card-progress-pct sw-mono">${pct}%</span>
          <button type="button" class="sw-card-progress-log-btn" data-app-open-logs="${esc(task.appId)}">${esc(t('sw.progressCardViewDock'))}</button>
        </div>
      </div>
      <div class="sw-card-progress-track">
        <div class="sw-card-progress-fill ${isErr ? 'is-error' : ''}" style="width:${pct}%"></div>
      </div>
    </div>
  `
}

function patchCardProgressSlots(page, snapshot) {
  const byApp = snapshot?.byApp || {}
  for (const slot of page.querySelectorAll('[data-app-progress-slot]')) {
    const appId = slot.dataset.appProgressSlot
    const task = byApp[appId] || null
    const nextHtml = renderCardProgressHtml(task)
    if (!nextHtml) {
      if (slot.innerHTML) slot.innerHTML = ''
      continue
    }
    slot.innerHTML = nextHtml
  }
}

function renderAppCard(app, state, installed, isRemoteNode, { index = 0, total = 1, recentTs = 0, progressTask = null } = {}) {
  const busy = state.busyApp === app.id
  const lc = resolveAppLifecycle(app)
  const checkingUpdate = state.checkingUpdateApp === app.id
  const upd = state.updateMap.get(app.id) || null
  const latestClean = upd?.latestVersion ? String(upd.latestVersion).replace(/^v/i, '') : ''
  const isSuite = Boolean(app.capabilities?.versionManage)
  const cleanVer = formatVersionBadge(app.version)
  const supportsProvider = Boolean(app.capabilities?.provider)
  const matched = supportsProvider ? matchProvider(app, state.providers) : null
  const modelLabel = app.liveMode === 'router'
    ? (app.binding?.activeModelId || app.detectedModel || matched?.defaultModel || '')
    : (app.detectedModel || matched?.defaultModel || app.binding?.activeModelId || '')
  const mcpCount = app.mcpTotalCount ?? app.mcpEnabledCount ?? 0
  const skillsCount = app.skillsTotalCount ?? app.skillsEnabledCount ?? 0
  const managedMcpCount = app.mcpEnabledCount ?? 0
  const nativeMcpCount = app.nativeMcpCount ?? 0
  const managedSkillsCount = app.skillsEnabledCount ?? 0
  const nativeSkillsCount = app.nativeSkillsCount ?? 0
  const activePromptName = String(app.activePromptName || '').trim()
  const promptLabel = activePromptName
    ? t('sw.pillGlobalRules', { name: activePromptName })
    : (app.promptExists ? t('sw.pillGlobalRulesDetected') : t('sw.pillGlobalRulesEmpty'))
  const hasBinaryPath = hasAppBinaryPath(app)
  // 仅当真实 CLI 可执行文件存在且非桌面套件（如心甜Claw）时显示「开终端」
  const canOpenTerminal = Boolean(installed && hasBinaryPath && !isSuite)
  const terminalTitle = isRemoteNode
    ? t('sw.remoteTerminalUnsupported')
    : t('sw.btnTerminalTitle', { bin: app.binary || app.binaryPath })
  const showInlineUpdate = Boolean(installed && (isSuite || lc.auto))
  const mcpTooltip = (nativeMcpCount > 0 || mcpCount > managedMcpCount)
    ? t('sw.assetMcpTooltip', { total: mcpCount, managed: managedMcpCount, native: nativeMcpCount })
    : (app.mcpFile || '')
  const skillsTooltip = (nativeSkillsCount > 0 || skillsCount > managedSkillsCount)
    ? t('sw.assetSkillsTooltip', { total: skillsCount, managed: managedSkillsCount, native: nativeSkillsCount })
    : (app.skillsDir || '')
  const hasNativeAssets = nativeMcpCount > 0 || nativeSkillsCount > 0 || mcpCount > managedMcpCount || skillsCount > managedSkillsCount
  const footerTitle = supportsProvider && hasNativeAssets
    ? `${t('sw.footerAssetsTooltip', {
        mcpTotal: mcpCount,
        mcpManaged: managedMcpCount,
        mcpNative: nativeMcpCount,
        skillsTotal: skillsCount,
        skillsManaged: managedSkillsCount,
        skillsNative: nativeSkillsCount,
      })}${app.mcpFile || app.configDir ? ` · ${app.mcpFile || app.configDir}` : ''}`
    : (app.mcpFile || app.configDir || '')
  const appDesc = tr(`sw.catalogDesc_${app.id}`, app.description)
  const subTitle = app.version ? `${app.version} · ${appDesc}` : appDesc
  const sourceLabel = appSourceLabel(app)
  const capChips = [
    supportsProvider ? t('sw.drawerCapabilityModel') : '',
    app.capabilities?.mcp ? 'MCP' : '',
    app.capabilities?.prompt ? t('sw.drawerAssetRulesTitle') : '',
    app.capabilities?.skills ? 'Skills' : '',
    isSuite ? t('sw.drawerCapabilityVersion') : '',
  ].filter(Boolean)
  const pinned = Boolean(app.preference?.pinned)
  const justInstalled = Boolean(installed && recentTs > 0)
  const canReorderCard = Boolean(installed && state.reorderMode)
  const providerTitle = matched
    ? matched.name
    : (app.liveMode === 'router'
      ? (app.binding?.routeMode === 'aggregate' ? t('sw.providerAggregateName') : t('sw.providerLocalRouterName'))
      : (app.detectedBaseUrl ? t('sw.providerExternalName') : t('sw.providerUnboundName')))
  const hostLine = matched?.baseUrl || app.detectedBaseUrl || ''
  const enabledProviders = state.providers.filter(p => p.enabled !== false)
  const canQuickHotSwitch = installed && supportsProvider && app.liveMode === 'router'
  const quickChoices = [
    { id: 'clawpanel-official', name: t('sw.providerOfficialName'), isOfficial: true },
    ...enabledProviders.slice(0, 2),
  ]

  return `
    <div class="sw-app-card ${installed ? '' : 'is-uninstalled'} ${pinned ? 'is-pinned' : ''} ${justInstalled ? 'is-just-installed' : ''} ${state.freshAppId === app.id ? 'is-fresh' : ''} ${canReorderCard ? 'is-reorderable' : ''}"
      data-app-card="${esc(app.id)}" ${canReorderCard ? 'draggable="true"' : ''}>
      <div class="sw-app-card-head">
        <div class="sw-app-identity">
          ${canReorderCard ? `
            <span class="sw-drag-handle" title="${esc(t('sw.reorderDragHandleTitle'))}" data-no-card-open>${GRIP_SVG}</span>
          ` : ''}
          ${renderAppBrandBadge(app, 38)}
          <div style="min-width:0;flex:1">
            <div class="sw-app-title">${esc(app.name)}</div>
            <div class="sw-app-sub-row">
              ${installed
                ? `<span class="sw-app-sub" title="${esc(subTitle)}">${esc(app.version || appDesc)}</span>`
                : `<span class="sw-app-sub ${lc.pkg ? 'sw-mono' : ''}" title="${esc(sourceLabel || appDesc)}">${esc(sourceLabel || kindLabel(app.kind))}</span>`}
              ${showInlineUpdate ? `
                <span class="sw-sub-sep" aria-hidden="true">·</span>
                ${upd?.hasUpdate ? (
                  !isSuite && lc.canUpgrade
                    ? `<button type="button" class="sw-inline-pill is-update" data-app-upgrade="${esc(app.id)}" ${busy ? 'disabled' : ''}>${esc(busy ? t('sw.upgradingBtn') : `v${latestClean} ${t('sw.oneClickUpgradeBtn')}`)}</button>`
                    : `<button type="button" class="sw-inline-pill is-update" data-app-download="${esc(upd.downloadUrl || app.downloadUrl)}">${esc(`v${latestClean} ${t('sw.downloadUpdateBtn')}`)}</button>`
                ) : `
                  <button type="button" class="sw-inline-pill ${upd ? 'is-ok' : ''}" data-app-check-update="${esc(app.id)}" ${checkingUpdate ? 'disabled' : ''}>
                    ${esc(checkingUpdate ? t('sw.checkingUpdateBtn') : (upd ? t('sw.upToDateShort') : t('sw.btnCheckUpdate')))}
                  </button>
                `}
                ${lc.auto ? `
                  <button type="button" class="sw-inline-pill is-manage" data-app-manage="${esc(app.id)}" title="${esc(t('sw.btnManageTitle'))}">${esc(t('sw.btnManage'))}</button>
                ` : ''}
              ` : ''}
            </div>
          </div>
        </div>
        <div class="sw-app-head-right">
          ${installed && app.instanceSpec?.kind ? (() => {
            const list = state.instancesByApp.get(app.id) || []
            const runningCount = list.filter(x => x.running).length
            return `<button type="button" class="sw-inst-badge" data-app-instances="${esc(app.id)}" title="${esc(t('sw.instTabTitle'))}">${runningCount ? `<span class="sw-status-dot is-on"></span>` : ''}${esc(list.length ? t('sw.instCountBadge', { count: list.length }) : t('sw.instTabTitle'))}</button>`
          })() : ''}
          ${justInstalled ? `<span class="sw-pill is-just-installed">${esc(t('sw.justInstalledBadge'))}</span>` : ''}
          ${installed ? liveBadge(app, state.router) : `<span class="sw-pill is-absent">${esc(t('sw.drawerBadgeUninstalled'))}</span>`}
          ${installed ? `
            <button type="button" class="sw-pin-btn ${pinned ? 'is-pinned' : ''}" data-app-pin-toggle="${esc(app.id)}"
              title="${esc(pinned ? t('sw.unpinBtnTitle') : t('sw.pinBtnTitle'))}"
              aria-label="${esc(pinned ? t('sw.unpinBtnTitle') : t('sw.pinBtnTitle'))}"
              aria-pressed="${pinned}">
              ${pinned ? STAR_FILLED_SVG : STAR_OUTLINE_SVG}
            </button>
          ` : ''}
          ${canReorderCard ? `
            <div class="sw-move-btns" data-no-card-open>
              <button type="button" class="sw-move-btn" data-app-move-up="${esc(app.id)}" ${index <= 0 ? 'disabled' : ''} title="${esc(t('sw.reorderMoveUpTitle'))}" aria-label="${esc(t('sw.reorderMoveUpTitle'))}">↑</button>
              <button type="button" class="sw-move-btn" data-app-move-down="${esc(app.id)}" ${index >= total - 1 ? 'disabled' : ''} title="${esc(t('sw.reorderMoveDownTitle'))}" aria-label="${esc(t('sw.reorderMoveDownTitle'))}">↓</button>
            </div>
          ` : ''}
        </div>
      </div>

      <div class="sw-card-progress-slot" data-app-progress-slot="${esc(app.id)}">${renderCardProgressHtml(progressTask)}</div>

      ${!installed ? `
        <div class="sw-app-preview">
          ${appDesc ? `<div class="sw-app-desc" title="${esc(appDesc)}">${esc(appDesc)}</div>` : ''}
          ${capChips.length ? `
            <div class="sw-cap-strip">
              ${capChips.map(c => `<span class="sw-cap-chip">${esc(c)}</span>`).join('')}
            </div>
          ` : ''}
        </div>
      ` : ''}

      ${installed && isSuite ? `
        <div class="sw-card-state">
          <div class="sw-card-state-row">
            <span class="sw-card-provider">${esc(app.running ? t('sw.suiteRunningDesc') : t('sw.suiteStandbyDesc'))}</span>
            ${cleanVer
              ? `<span class="sw-card-model sw-mono" title="${esc(app.version)}">${esc(cleanVer)}</span>`
              : `<span class="sw-card-host">${esc(t('sw.versionUnknown'))}</span>`}
          </div>
          ${upd?.hasUpdate ? `
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span class="sw-pill is-update">${esc(t('sw.cliUpdateFoundBadge', { version: latestClean }))}</span>
            </div>
          ` : ''}
        </div>
      ` : (installed && supportsProvider ? `
        <div class="sw-card-state">
          <div class="sw-card-state-row">
            <span class="sw-card-provider" title="${esc(providerTitle)}">${esc(providerTitle)}</span>
            ${modelLabel ? `<span class="sw-card-model" title="${esc(modelLabel)}">${esc(modelLabel)}</span>` : `<span class="sw-card-host">${esc(t('sw.modelUnspecified'))}</span>`}
          </div>
          ${hostLine ? `<div class="sw-card-host" title="${esc(hostLine)}">${esc(shortHost(hostLine))}</div>` : ''}
          ${canQuickHotSwitch ? `
            <div class="sw-quick-row" style="margin-top:2px">
              ${quickChoices.map(p => `
                <button type="button" class="sw-quick-pill ${matched?.id === p.id ? 'is-active' : ''}"
                  data-quick-switch-app="${esc(app.id)}" data-quick-switch-prov="${esc(p.id)}" ${busy ? 'disabled' : ''}>
                  ${esc(p.name)}
                </button>
              `).join('')}
            </div>
          ` : ''}
          ${app.liveMode === 'router' && state.router && state.router.running === false ? `
            <div style="margin-top:4px">
              <button type="button" class="btn btn-danger btn-sm" data-app-recover-proxy="${esc(app.id)}" ${state.routerBusy ? 'disabled' : ''}>
                ${esc(tr('sw.proxyStoppedRecoverBtn', '点击一键恢复代理'))}
              </button>
            </div>
          ` : ''}
        </div>
      ` : (installed ? `
        <div class="sw-asset-pills">
          ${app.capabilities?.mcp ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="mcp" title="${esc(mcpTooltip)}">MCP · ${mcpCount}</button>` : ''}
          ${app.capabilities?.prompt ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="prompts" title="${esc(app.promptFile || '')}">${esc(promptLabel)}</button>` : ''}
          ${app.capabilities?.skills ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="skills" title="${esc(skillsTooltip)}">Skills · ${skillsCount}</button>` : ''}
        </div>
      ` : ''))}

      <div class="sw-app-footer">
        <span class="sw-mono ${!isSuite && supportsProvider ? 'sw-footer-meta' : 'sw-footer-path'}" style="font-size:11px;color:var(--text-tertiary)" title="${esc(installed ? footerTitle : (app.configDir || ''))}">
          ${!installed
            ? esc(kindLabel(app.kind))
            : (isSuite
              ? esc(app.configDir || app.description || kindLabel(app.kind))
              : (supportsProvider
                ? `MCP ${mcpCount} · Skills ${skillsCount}`
                : esc(app.mcpFile || app.configDir || kindLabel(app.kind))))}
        </span>
        <div class="sw-app-footer-actions">
          ${installed && isSuite ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-launch="${esc(app.id)}"
              ${isRemoteNode || busy || app.capabilities?.launchable === false ? 'disabled' : ''}
              title="${esc(isRemoteNode ? tr('sw.remoteSwitchDisabledLaunch', '远程节点不支持在本地拉起客户端') : '')}">
              ${esc(t('sw.btnLaunchClient'))}
            </button>
            ${app.deepRoute ? `
              <button type="button" class="btn btn-ghost btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.deepRoute)}">
                ${esc(t('sw.btnLearnDownload'))}
              </button>
            ` : ''}
          ` : (installed && supportsProvider ? `
            <button type="button" class="btn ${app.liveMode === 'unmanaged' ? 'btn-secondary' : 'btn-primary'} btn-sm" data-app-config="${esc(app.id)}" ${busy ? 'disabled' : ''}>${esc(t('sw.btnConfigSwitch'))}</button>
          ` : (installed ? `
            <button type="button" class="btn btn-secondary btn-sm" data-go-asset-tab="mcp">${esc(t('sw.btnSyncAssets'))}</button>
          ` : (lc.auto && lc.canInstall ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-install="${esc(app.id)}" ${busy ? 'disabled' : ''}>
              ${esc(busy ? t('sw.installing') : t('sw.installBtn'))}
            </button>
          ` : (app.setupRoute ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.setupRoute)}">
              ${esc(isSuite ? t('sw.btnLearnDownload') : t('sw.installWizard'))} →
            </button>
          ` : (app.downloadUrl ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-download="${esc(app.downloadUrl)}">
              ${esc(t('sw.drawerOpenDownloadPage'))} ↗
            </button>
          ` : `
            <button type="button" class="btn btn-secondary btn-sm" data-app-config="${esc(app.id)}">${esc(t('sw.btnViewDetails'))}</button>
          `)))))}
          ${canOpenTerminal ? `
            <button type="button" class="btn btn-secondary btn-sm" data-app-terminal="${esc(app.id)}"
              ${isRemoteNode ? 'disabled' : ''}
              title="${esc(terminalTitle)}"
              style="display:inline-flex;align-items:center;gap:4px">
              ${TERM_SVG}<span>${esc(t('sw.btnTerminal'))}</span>
            </button>
          ` : ''}
          ${app.deepRoute && installed && !isSuite ? `
            <button type="button" class="btn btn-ghost btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.deepRoute)}">
              ${esc(t('sw.btnWorkbench'))}
            </button>
          ` : ''}
        </div>
      </div>
    </div>
  `
}

function appMatchesQuery(app, q) {
  return !q || `${app.name} ${app.id} ${app.description} ${app.binary || ''} ${app.installPkg || ''}`.toLowerCase().includes(q)
}

/** 双轴筛选栏：安装状态（主轴）× 应用类型（次轴，计数跟随主轴）。独立容器局部重绘，不触碰搜索框 */
function renderFilterTabs(page, state) {
  const host = page.querySelector('#sw-apps-filter-tabs')
  if (!host) return
  const visibleApps = state.apps.filter(a => a.preference?.visible !== false)
  const installedCount = visibleApps.filter(a => Boolean(a.installed)).length
  const scope = state.installFilter === 'all'
    ? visibleApps
    : visibleApps.filter(a => Boolean(a.installed) === (state.installFilter === 'installed'))
  const installTabs = [
    { id: 'installed', label: t('sw.installFilterInstalled', { count: installedCount }) },
    { id: 'uninstalled', label: t('sw.installFilterUninstalled', { count: visibleApps.length - installedCount }) },
    { id: 'all', label: t('sw.installFilterAll', { count: visibleApps.length }) },
  ]
  const kindTabs = [
    { id: 'all', label: t('sw.kindFilterAll', { count: scope.length }) },
    { id: 'cli', label: t('sw.kindCli', { count: scope.filter(a => a.kind === 'cli').length }) },
    { id: 'ide', label: t('sw.kindIde', { count: scope.filter(a => a.kind === 'ide').length }) },
    { id: 'managed', label: t('sw.kindManaged', { count: scope.filter(a => a.kind === 'managed').length }) },
  ]
  const tabGroup = (tabs, attr, current, aria, extraCls = '') => `
    <div class="sw-tabs ${extraCls}" role="tablist" aria-label="${esc(aria)}">
      ${tabs.map(tab => `
        <button type="button" role="tab" aria-selected="${current === tab.id}" class="sw-tab ${current === tab.id ? 'is-active' : ''}" ${attr}="${tab.id}">${esc(tab.label)}</button>
      `).join('')}
    </div>
  `
  host.innerHTML = `
    ${tabGroup(installTabs, 'data-install-filter', state.installFilter, t('sw.installFilterAria'), 'sw-tabs-primary')}
    ${tabGroup(kindTabs, 'data-view-filter', state.viewFilter, t('sw.kindFilterAria'), 'sw-tabs-secondary')}
  `
}

function renderAppsGridArea(page, state) {
  const gridArea = page.querySelector('#sw-apps-grid-area')
  if (!gridArea) return

  const activeNode = getActiveSwitchNode()
  const isRemoteNode = activeNode.id !== 'local'
  const visibleApps = state.apps.filter(a => a.preference?.visible !== false)
  const q = state.searchQuery.trim().toLowerCase()
  const matchesKind = a => state.viewFilter === 'all' || a.kind === state.viewFilter
  const pool = visibleApps.filter(a => matchesKind(a) && appMatchesQuery(a, q))
  const recentMap = getRecentInstalledMap()
  const progressSnap = swProgress.getLifecycleSnapshot()
  const byAppProgress = progressSnap?.byApp || {}
  const inst = sortAppsList(pool.filter(a => Boolean(a.installed)), state.sortMode, recentMap)
  const uninst = sortAppsList(pool.filter(a => !a.installed), state.sortMode === 'name' ? 'name' : 'custom', recentMap)
  const f = state.installFilter

  const reorderToggleBtn = page.querySelector('#btn-sw-reorder-toggle')
  if (reorderToggleBtn) {
    reorderToggleBtn.classList.toggle('is-active', Boolean(state.reorderMode))
    reorderToggleBtn.style.display = f === 'uninstalled' ? 'none' : ''
  }

  const reorderBar = state.reorderMode && f !== 'uninstalled' && inst.length > 0 ? `
    <div class="sw-reorder-bar">
      <div class="sw-reorder-bar-text">
        ${GRIP_SVG}
        <span>${esc(t('sw.reorderModeHint'))}</span>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-reorder-reset">${esc(t('sw.reorderResetBtn'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-sw-reorder-done">${esc(t('sw.reorderDoneBtn'))}</button>
      </div>
    </div>
  ` : ''

  const grid = (list, installed) => `
    <div class="sw-app-grid ${installed && state.reorderMode ? 'is-reorder-grid' : ''}" data-grid-kind="${installed ? 'installed' : 'uninstalled'}">
      ${list.map((a, idx) => renderAppCard(a, state, installed, isRemoteNode, {
        index: idx,
        total: list.length,
        recentTs: installed ? Number(recentMap[a.id] || 0) : 0,
        progressTask: byAppProgress[a.id] || null,
      })).join('')}
    </div>
  `
  const switchBtn = (target, label) => `
    <button type="button" class="btn btn-primary btn-sm" data-install-filter="${target}">${esc(label)}</button>
  `
  const empty = (message, actions) => `
    <div class="sw-empty">
      <div>${esc(message)}</div>
      <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap">${actions}</div>
    </div>
  `
  const catalogBtn = `<button type="button" class="btn btn-secondary btn-sm" id="btn-sw-open-catalog-empty">${esc(t('sw.catalogBtn'))}</button>`

  let html = ''
  if (f === 'installed') {
    html = inst.length ? `${reorderBar}${grid(inst, true)}` : empty(
      q ? t('sw.noMatchingReadyApps', { query: state.searchQuery }) : t('sw.noReadyAppsInFilter', { count: state.apps.length }),
      `${uninst.length ? switchBtn('uninstalled', q
        ? t('sw.searchFoundInUninstalled', { count: uninst.length })
        : t('sw.moreUninstalledAvailable', { count: uninst.length })) : ''}${catalogBtn}`
    )
  } else if (f === 'uninstalled') {
    html = uninst.length ? grid(uninst, false) : empty(
      q ? t('sw.noMatchingUninstalledApps', { query: state.searchQuery }) : t('sw.allInstalledInFilter'),
      inst.length && q ? switchBtn('installed', t('sw.searchFoundInInstalled', { count: inst.length })) : catalogBtn
    )
  } else if (!pool.length) {
    html = empty(
      q ? t('sw.noMatchingApps', { query: state.searchQuery }) : t('sw.noReadyAppsInFilter', { count: state.apps.length }),
      catalogBtn
    )
  } else {
    html = `
      ${inst.length ? `${reorderBar}${grid(inst, true)}` : ''}
      ${uninst.length ? `
        <div class="sw-section-bar" style="margin-top:${inst.length ? '6px' : '0'}">
          <span class="sw-section-title">${esc(t('sw.uninstalledGroupTitle', { count: uninst.length }))}</span>
        </div>
        ${grid(uninst, false)}
      ` : ''}
    `
  }

  gridArea.innerHTML = `<div style="display:flex;flex-direction:column;gap:14px">${html}</div>`
}

function renderBody(page, state) {
  const root = page.querySelector('#sw-apps-root')
  if (!root) return

  const activeNode = getActiveSwitchNode()
  const visibleApps = state.apps.filter(a => a.preference?.visible !== false)
  const hiddenCount = state.apps.length - visibleApps.length

  const catBtn = page.querySelector('#btn-sw-catalog')
  if (catBtn) catBtn.textContent = t('sw.catalogBtnCount', { count: state.apps.length })

  const account = getPlatformAccount()
  const officialBound = account?.phase === 'bound'
  const showZeroProviderCta = state.providers.length === 0

  root.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:14px">
      ${renderRemoteNodeBar(activeNode)}
      ${renderCommandBar(state)}
      ${renderEnvConflictBanner(state)}
      ${!officialBound ? `
        <div class="sw-official-hero" id="sw-apps-official-cta" style="padding:14px 16px">
          <div style="font-size:12.5px;color:var(--text-secondary)">${esc(t(showZeroProviderCta ? 'sw.noProviderBannerTitle' : 'sw.appsOfficialBannerTitle'))}</div>
          <div class="sw-head-actions">
            ${showZeroProviderCta ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-apps-zero-paste">${esc(t('sw.ctaSmartPaste'))}</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="btn-apps-official-login">${esc(t('sw.loginBindOfficialArrow'))}</button>
          </div>
        </div>
      ` : (showZeroProviderCta ? `
        <div class="sw-official-hero" style="padding:14px 16px">
          <div style="font-size:12.5px;color:var(--text-secondary)">${esc(t('sw.noProviderBannerTitle'))}</div>
          <div class="sw-head-actions">
            <button type="button" class="btn btn-primary btn-sm" id="btn-apps-zero-paste">${esc(t('sw.ctaSmartPaste'))}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-apps-zero-official">${esc(t('sw.ctaUseOfficial'))}</button>
          </div>
        </div>
      ` : '')}
      ${renderCatalogDrawer(state)}

      <div class="sw-filter-bar">
        <div class="sw-filter-axes" id="sw-apps-filter-tabs"></div>
        <div class="sw-filter-tools">
          ${hiddenCount ? `<span class="sw-pill">${esc(t('sw.hiddenAppsCount', { count: hiddenCount }))}</span>` : ''}
          <select class="sw-select sw-sort-select" id="sw-apps-sort" aria-label="${esc(t('sw.sortAria'))}" style="width:134px;height:32px;font-size:12px">
            <option value="smart" ${state.sortMode === 'smart' ? 'selected' : ''}>${esc(t('sw.sortSmart'))}</option>
            <option value="recent" ${state.sortMode === 'recent' ? 'selected' : ''}>${esc(t('sw.sortRecent'))}</option>
            <option value="custom" ${state.sortMode === 'custom' ? 'selected' : ''}>${esc(t('sw.sortCustom'))}</option>
            <option value="name" ${state.sortMode === 'name' ? 'selected' : ''}>${esc(t('sw.sortName'))}</option>
          </select>
          <button type="button" class="sw-reorder-toggle-btn ${state.reorderMode ? 'is-active' : ''}" id="btn-sw-reorder-toggle"
            style="${state.installFilter === 'uninstalled' ? 'display:none' : ''}">
            ${SORT_ICON_SVG}<span>${esc(t('sw.reorderToggleBtn'))}</span>
          </button>
          <div class="sw-search-wrap">
            <span class="sw-search-icon">${SEARCH_SVG}</span>
            <input class="sw-input" id="sw-apps-search" value="${esc(state.searchQuery)}" placeholder="${esc(t('sw.searchAppsPlaceholder'))}">
          </div>
        </div>
      </div>

      <div id="sw-apps-grid-area"></div>
    </div>
  `

  renderFilterTabs(page, state)
  renderAppsGridArea(page, state)
  enhanceSwSelects(page)
}

function bindEvents(page, state) {
  // 安装成功后：记录 10 分钟「刚刚安装」置顶加权，切到「已安装」视图，平滑滚到顶部并高亮新卡片
  const revealInstalled = appId => {
    recordRecentInstalled(appId)
    state.installFilter = 'installed'
    writeInstallFilter('installed')
    state.freshAppId = appId
    clearTimeout(freshTimer)
    freshTimer = setTimeout(() => {
      freshTimer = null
      state.freshAppId = ''
      if (page.isConnected) page.querySelector('.sw-app-card.is-fresh')?.classList.remove('is-fresh')
    }, 3200)
    requestAnimationFrame(() => {
      const scrollHost = document.getElementById('content')
      if (scrollHost && typeof scrollHost.scrollTo === 'function') {
        scrollHost.scrollTo({ top: 0, behavior: 'smooth' })
      } else {
        page.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      }
    })
  }

  // 持久化自定义排序（优先调用 switchAppsReorder，兼容旧后端降级到 switchAppPrefsSave）
  const persistOrderedIds = async (orderedIds, toastKey = 'sw.reorderSavedToast') => {
    const orderMap = new Map(orderedIds.map((id, idx) => [id, (idx + 1) * 10]))
    state.apps = state.apps.map(a => (
      orderMap.has(a.id)
        ? { ...a, preference: { ...(a.preference || {}), sortOrder: orderMap.get(a.id) } }
        : a
    ))
    renderAppsGridArea(page, state)

    try {
      if (typeof api.switchAppsReorder === 'function') {
        await api.switchAppsReorder(orderedIds)
      } else {
        await Promise.all(orderedIds.map((appId, idx) =>
          api.switchAppPrefsSave({ appId, sortOrder: (idx + 1) * 10 })
        ))
      }
      if (toastKey) toast(t(toastKey), 'success')
    } catch (err) {
      toast(err?.message || String(err), 'error')
      await loadData(page, state)
    }
  }

  // 按当前已安装列表顺序执行单步上移/下移或拖拽插入，并自动保存
  const commitInstalledReorder = async (sourceId, targetId, insertAfter = false) => {
    if (!sourceId || !targetId || sourceId === targetId) return
    const recentMap = getRecentInstalledMap()
    const visibleInstalled = sortAppsList(
      state.apps.filter(a => a.preference?.visible !== false && Boolean(a.installed)),
      state.sortMode,
      recentMap
    )
    const ids = visibleInstalled.map(a => a.id)
    const fromIdx = ids.indexOf(sourceId)
    const toIdx = ids.indexOf(targetId)
    if (fromIdx < 0 || toIdx < 0) return

    const [moved] = ids.splice(fromIdx, 1)
    let destIdx = ids.indexOf(targetId)
    if (insertAfter) destIdx += 1
    ids.splice(destIdx, 0, moved)

    // 同步追加其余未安装/隐藏应用以保持全量 sortOrder 连续
    const idSet = new Set(ids)
    const rest = state.apps
      .filter(a => !idSet.has(a.id))
      .map(a => a.id)

    if (state.sortMode === 'recent' || state.sortMode === 'name') {
      state.sortMode = 'custom'
      writeSortMode('custom')
      const sel = page.querySelector('#sw-apps-sort')
      if (sel) {
        sel.value = 'custom'
        sel._swSyncSelect?.()
      }
    }
    await persistOrderedIds([...ids, ...rest])
  }

  const moveInstalledByOffset = async (appId, delta) => {
    const recentMap = getRecentInstalledMap()
    const q = state.searchQuery.trim().toLowerCase()
    const matchesKind = a => state.viewFilter === 'all' || a.kind === state.viewFilter
    const shownInstalled = sortAppsList(
      state.apps.filter(a => a.preference?.visible !== false && Boolean(a.installed) && matchesKind(a) && appMatchesQuery(a, q)),
      state.sortMode,
      recentMap
    )
    const curIdx = shownInstalled.findIndex(a => a.id === appId)
    const nextIdx = curIdx + delta
    if (curIdx < 0 || nextIdx < 0 || nextIdx >= shownInstalled.length) return
    const targetApp = shownInstalled[nextIdx]
    await commitInstalledReorder(appId, targetApp.id, delta > 0)
  }

  const clearDragIndicators = () => {
    for (const el of page.querySelectorAll('.sw-app-card.is-dragging, .sw-app-card.is-drop-before, .sw-app-card.is-drop-after')) {
      el.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after')
    }
  }

  page.addEventListener('dragstart', e => {
    if (!state.reorderMode) return
    const card = e.target.closest('.sw-app-card.is-reorderable[data-app-card]')
    if (!card) return
    state.draggingAppId = card.dataset.appCard
    card.classList.add('is-dragging')
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      try { e.dataTransfer.setData('text/plain', state.draggingAppId) } catch { /* ignore */ }
    }
  })

  page.addEventListener('dragover', e => {
    if (!state.reorderMode || !state.draggingAppId) return
    const card = e.target.closest('.sw-app-card.is-reorderable[data-app-card]')
    if (!card || card.dataset.appCard === state.draggingAppId) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    const rect = card.getBoundingClientRect()
    const isAfter = (e.clientX - rect.left) > rect.width * 0.5 || (e.clientY - rect.top) > rect.height * 0.65
    for (const other of page.querySelectorAll('.sw-app-card.is-drop-before, .sw-app-card.is-drop-after')) {
      if (other !== card) other.classList.remove('is-drop-before', 'is-drop-after')
    }
    card.classList.toggle('is-drop-after', isAfter)
    card.classList.toggle('is-drop-before', !isAfter)
  })

  page.addEventListener('dragleave', e => {
    const card = e.target.closest('.sw-app-card.is-reorderable[data-app-card]')
    if (!card) return
    if (!card.contains(e.relatedTarget)) {
      card.classList.remove('is-drop-before', 'is-drop-after')
    }
  })

  page.addEventListener('drop', async e => {
    if (!state.reorderMode) return
    const card = e.target.closest('.sw-app-card.is-reorderable[data-app-card]')
    const sourceId = state.draggingAppId || e.dataTransfer?.getData('text/plain') || ''
    if (!card || !sourceId || card.dataset.appCard === sourceId) {
      clearDragIndicators()
      state.draggingAppId = ''
      return
    }
    e.preventDefault()
    const insertAfter = card.classList.contains('is-drop-after')
    const targetId = card.dataset.appCard
    clearDragIndicators()
    state.draggingAppId = ''
    await commitInstalledReorder(sourceId, targetId, insertAfter)
  })

  page.addEventListener('dragend', () => {
    clearDragIndicators()
    state.draggingAppId = ''
  })

  const openCardDrawer = async (targetApp, overrideApp = null, initialTab = 'config') => {
    const appPayload = overrideApp || targetApp
    await openAppConfigDrawer({
      app: appPayload,
      providers: state.providers,
      updateInfo: state.updateMap.get(targetApp.id) || null,
      initialTab,
      onUpdateChecked: (appId, upd) => {
        if (upd) state.updateMap.set(appId, upd)
        else state.updateMap.delete(appId)
        renderAppsGridArea(page, state)
      },
      onSaved: evt => {
        if (evt?.action === 'install') revealInstalled(evt.appId)
        return loadData(page, state)
      },
      onNavigate: async route => {
        if (['openclaw', 'hermes', 'opencode', 'deepseek-harness', 'pi'].includes(targetApp.id) && route === targetApp.deepRoute) {
          await switchEngine(targetApp.id).catch(() => {})
        }
        navigate(route)
      },
    })
  }

  page.addEventListener('compositionstart', e => {
    if (e.target.id === 'sw-apps-search') state.isComposing = true
  })

  page.addEventListener('compositionend', e => {
    if (e.target.id === 'sw-apps-search') {
      state.isComposing = false
      state.searchQuery = e.target.value
      renderAppsGridArea(page, state)
    }
  })

  page.addEventListener('input', e => {
    if (e.target.id === 'sw-apps-search') {
      state.searchQuery = e.target.value
      if (!state.isComposing) renderAppsGridArea(page, state)
    }
  })

  page.addEventListener('change', async e => {
    if (e.target.id === 'sw-apps-sort') {
      const next = e.target.value
      if (SORT_MODES.includes(next)) {
        state.sortMode = next
        writeSortMode(next)
        if (next === 'custom' && state.installFilter !== 'uninstalled') {
          state.reorderMode = true
        } else if (next !== 'custom') {
          state.reorderMode = false
        }
        renderAppsGridArea(page, state)
      }
      return
    }
    const editionSel = e.target.closest('[data-pref-edition]')
    if (editionSel) {
      try {
        await api.switchAppPrefsSave({ appId: editionSel.dataset.prefEdition, edition: editionSel.value })
        toast(t('sw.editionSaved'), 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const dirInput = e.target.closest('[data-pref-dir]')
    if (dirInput) {
      try {
        await api.switchAppPrefsSave({ appId: dirInput.dataset.prefDir, customConfigDir: dirInput.value.trim() })
        toast(t('sw.customDirSaved'), 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })

  page.addEventListener('click', async e => {
    const openLogsBtn = e.target.closest('[data-app-open-logs]')
    if (openLogsBtn) {
      swProgress.openDock({ appId: openLogsBtn.dataset.appOpenLogs, expandLogs: true })
      return
    }
    if (e.target.closest('#btn-sw-reorder-toggle')) {
      state.reorderMode = !state.reorderMode
      if (state.reorderMode && (state.sortMode === 'recent' || state.sortMode === 'name')) {
        state.sortMode = 'custom'
        writeSortMode('custom')
        const sel = page.querySelector('#sw-apps-sort')
        if (sel) {
          sel.value = 'custom'
          sel._swSyncSelect?.()
        }
      }
      renderAppsGridArea(page, state)
      return
    }
    if (e.target.closest('#btn-sw-reorder-done')) {
      state.reorderMode = false
      renderAppsGridArea(page, state)
      return
    }
    const resetReorderBtn = e.target.closest('#btn-sw-reorder-reset')
    if (resetReorderBtn) {
      await withButtonLoading(resetReorderBtn, async () => {
        const defaultOrdered = [...state.apps]
          .map((app, idx) => ({ app, rank: getCatalogRank(app, idx) }))
          .sort((a, b) => a.rank - b.rank)
          .map(x => x.app.id)
        await persistOrderedIds(defaultOrdered, 'sw.reorderResetToast')
      })
      return
    }
    const moveUpBtn = e.target.closest('[data-app-move-up]')
    if (moveUpBtn) {
      await moveInstalledByOffset(moveUpBtn.dataset.appMoveUp, -1)
      return
    }
    const moveDownBtn = e.target.closest('[data-app-move-down]')
    if (moveDownBtn) {
      await moveInstalledByOffset(moveDownBtn.dataset.appMoveDown, 1)
      return
    }
    const cardPinBtn = e.target.closest('[data-app-pin-toggle]')
    if (cardPinBtn) {
      const appId = cardPinBtn.dataset.appPinToggle
      const app = state.apps.find(a => a.id === appId)
      if (!app) return
      const nextPinned = !Boolean(app.preference?.pinned)
      await withButtonLoading(cardPinBtn, async () => {
        try {
          await api.switchAppPrefsSave({ appId: app.id, pinned: nextPinned })
          app.preference = { ...(app.preference || {}), pinned: nextPinned }
          toast(nextPinned
            ? t('sw.pinnedToast', { name: app.name })
            : t('sw.unpinnedToast', { name: app.name }), 'success')
          renderAppsGridArea(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      }, { compact: true })
      return
    }
    const backLocalBtn = e.target.closest('#btn-node-back-local')
    if (backLocalBtn) {
      await withButtonLoading(backLocalBtn, async () => {
        setActiveSwitchNode('local')
        toast(t('sw.switchedBackLocal'), 'success')
        await loadData(page, state)
      })
      return
    }
    if (e.target.closest('#btn-sw-deeplink')) {
      const res = await showDeeplinkImportModal()
      if (res) await loadData(page, state)
      return
    }
    if (e.target.closest('#btn-sw-quick-add') || e.target.closest('#btn-apps-zero-paste')) {
      sessionStorage.setItem('clawpanel_router_open_add', '1')
      if (e.target.closest('#btn-apps-zero-paste')) {
        sessionStorage.setItem('clawpanel_router_focus_paste', '1')
      }
      navigate('/router')
      return
    }
    if (e.target.closest('#btn-apps-official-login')) {
      navigate('/account')
      return
    }
    if (e.target.closest('#btn-apps-zero-official')) {
      if (getPlatformAccount()?.phase !== 'bound') {
        navigate('/account')
        return
      }
      const firstProviderApp = state.apps.find(a => Boolean(a.installed) && a.capabilities?.provider)
      if (firstProviderApp) {
        await openCardDrawer(firstProviderApp, {
          ...firstProviderApp,
          binding: { ...(firstProviderApp.binding || {}), activeProviderId: 'clawpanel-official' },
        })
      } else {
        navigate('/router')
      }
      return
    }
    if (e.target.closest('#btn-env-toggle')) {
      state.showEnvConflicts = !state.showEnvConflicts
      renderBody(page, state)
      return
    }
    const envFixBtn = e.target.closest('[data-env-fix-idx]')
    if (envFixBtn) {
      const c = state.envConflicts[Number(envFixBtn.dataset.envFixIdx)]
      if (!c?.filePath) return
      await withButtonLoading(envFixBtn, async () => {
        try {
          await api.switchEnvCommentLine({ filePath: c.filePath, lineNumber: c.lineNumber, varName: c.varName })
          toast(t('sw.envAutoCommented', { varName: c.varName }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const refreshBtn = e.target.closest('#btn-sw-refresh')
    if (refreshBtn) {
      await withButtonLoading(refreshBtn, () => loadData(page, state))
      return
    }
    if (e.target.closest('#btn-sw-catalog') || e.target.closest('#btn-sw-catalog-close') || e.target.closest('#btn-sw-open-catalog-empty')) {
      state.showCatalog = !state.showCatalog
      renderBody(page, state)
      return
    }
    const installFilterBtn = e.target.closest('[data-install-filter]')
    if (installFilterBtn) {
      state.installFilter = installFilterBtn.dataset.installFilter
      writeInstallFilter(state.installFilter)
      if (state.installFilter === 'uninstalled') state.reorderMode = false
      renderFilterTabs(page, state)
      renderAppsGridArea(page, state)
      return
    }
    const vfBtn = e.target.closest('[data-view-filter]')
    if (vfBtn) {
      state.viewFilter = vfBtn.dataset.viewFilter
      renderFilterTabs(page, state)
      renderAppsGridArea(page, state)
      return
    }
    const catKindBtn = e.target.closest('[data-cat-kind]')
    if (catKindBtn) {
      state.catalogKind = catKindBtn.dataset.catKind
      renderBody(page, state)
      return
    }
    const wslBtn = e.target.closest('[data-pref-wsl]')
    if (wslBtn) {
      const appId = wslBtn.dataset.prefWsl
      const app = state.apps.find(a => a.id === appId)
      const inp = page.querySelector(`[data-pref-dir="${CSS.escape(appId)}"]`)
      if (app && inp) {
        const sub = wslSubdirForApp(app).replace(/\//g, '\\')
        const tpl = sub
          ? `\\\\wsl.localhost\\Ubuntu\\home\\<user>\\${sub}`
          : '\\\\wsl.localhost\\Ubuntu\\home\\<user>'
        inp.value = tpl
        inp.focus()
        const startIdx = tpl.indexOf('<user>')
        if (startIdx >= 0) inp.setSelectionRange(startIdx, startIdx + 6)
        // 点击即落库，避免无保存按钮导致用户以为已保存却未写入
        api.switchAppPrefsSave({ appId, customConfigDir: tpl }).then(() => {
          app.preference = { ...(app.preference || {}), customConfigDir: tpl }
        }).catch(err => toast(err?.message || String(err), 'error'))
        toast(t('sw.wslPromptHint'), 'info')
      }
      return
    }
    const pinBtn = e.target.closest('[data-pref-pin]')
    if (pinBtn) {
      const app = state.apps.find(a => a.id === pinBtn.dataset.prefPin)
      if (!app) return
      await withButtonLoading(pinBtn, async () => {
        try {
          await api.switchAppPrefsSave({ appId: app.id, pinned: !app.preference?.pinned })
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const visBtn = e.target.closest('[data-pref-vis]')
    if (visBtn) {
      const app = state.apps.find(a => a.id === visBtn.dataset.prefVis)
      if (!app) return
      await withButtonLoading(visBtn, async () => {
        try {
          await api.switchAppPrefsSave({ appId: app.id, visible: app.preference?.visible === false })
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const goAssetTab = e.target.closest('[data-go-asset-tab]')
    if (goAssetTab) {
      sessionStorage.setItem('clawpanel_assets_tab', goAssetTab.dataset.goAssetTab)
      navigate('/assets')
      return
    }
    const goRoute = e.target.closest('[data-go-route]')
    if (goRoute) {
      navigate(goRoute.dataset.goRoute)
      return
    }
    const recoverBtn = e.target.closest('[data-app-recover-proxy]')
    if (recoverBtn && !state.routerBusy) {
      state.routerBusy = true
      await withButtonLoading(recoverBtn, async () => {
        try {
          state.router = await api.switchRouterControl({ action: 'start' })
          toast(t('sw.routerRunning'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.routerBusy = false
          if (page.isConnected) renderAppsGridArea(page, state)
        }
      })
      return
    }
    const routerBtn = e.target.closest('[data-router-action]')
    if (routerBtn && !state.routerBusy) {
      const action = routerBtn.dataset.routerAction
      if (action === 'stop') {
        const routedApps = state.apps.filter(a => a.liveMode === 'router')
        if (routedApps.length > 0) {
          const ok = await showConfirm({
            title: tr('sw.proxyStopConfirmTitle', '确认停止本地代理？'),
            message: tr('sw.proxyStopConfirmMsg', '当前有 {count} 款工具正在依赖本地代理：{apps}。\n停止后这些工具将无法继续请求模型，直到重新启动代理。', {
              count: routedApps.length,
              apps: routedApps.map(a => a.name || a.id).join(', '),
            }),
            impact: routedApps.map(a => a.name || a.id),
          })
          if (!ok) return
        }
      }
      state.routerBusy = true
      await withButtonLoading(routerBtn, async () => {
        try {
          state.router = await api.switchRouterControl({ action })
          toast(state.router?.running ? t('sw.routerRunning') : t('sw.routerStopped'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.routerBusy = false
          if (page.isConnected) renderBody(page, state)
        }
      })
      return
    }

    const cfgBtn = e.target.closest('[data-app-config]')
    if (cfgBtn) {
      if (state.busyApp === cfgBtn.dataset.appConfig) return
      const app = state.apps.find(a => a.id === cfgBtn.dataset.appConfig)
      if (!app) return
      await openCardDrawer(app)
      return
    }

    const manageBtn = e.target.closest('[data-app-manage]')
    if (manageBtn) {
      const app = state.apps.find(a => a.id === manageBtn.dataset.appManage)
      if (!app || state.busyApp === app.id) return
      await openCardDrawer(app, null, 'details')
      return
    }

    const instBtn = e.target.closest('[data-app-instances]')
    if (instBtn) {
      const app = state.apps.find(a => a.id === instBtn.dataset.appInstances)
      if (!app || state.busyApp === app.id) return
      await openCardDrawer(app, null, 'instances')
      return
    }

    const qBtn = e.target.closest('[data-quick-switch-app]')
    if (qBtn) {
      const appId = qBtn.dataset.quickSwitchApp
      if (state.busyApp === appId) return
      const providerId = qBtn.dataset.quickSwitchProv
      const appObj = state.apps.find(a => a.id === appId)
      let provName = t('sw.providerOfficialName')
      let modelId = ''
      if (providerId === 'clawpanel-official') {
        const account = getPlatformAccount()
        if (account?.phase !== 'bound') {
          const goLogin = await showConfirm(
            tr('sw.officialLoginRequiredHint', 'ClawPanel 官方通道需要先登录并绑定官方账号，是否立即前往账户页登录？'),
            { variant: 'primary' }
          )
          if (goLogin) navigate('/account')
          return
        }
        modelId = account?.member?.eligible_model_ids?.[0] || ''
      } else {
        const prov = state.providers.find(p => p.id === providerId)
        provName = prov?.name || providerId
        modelId = prov?.defaultModel || ''
      }
      state.busyApp = appId
      await withButtonLoading(qBtn, async () => {
        try {
          // 走 switchAppApply 保证写入配置并在本地代理停止时自动拉起代理
          await api.switchAppApply({
            appId,
            routeMode: appObj?.binding?.routeMode === 'aggregate' ? 'aggregate' : 'router',
            providerId,
            modelId,
            tierModels: appObj?.binding?.tierModels || {},
            officialFallback: Boolean(appObj?.binding?.officialFallback),
          })
          toast(t('sw.hotSwitchedTo', { name: provName }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.busyApp = ''
          if (page.isConnected) renderAppsGridArea(page, state)
        }
      }, { compact: true })
      return
    }

    const launchBtn = e.target.closest('[data-app-launch]')
    if (launchBtn) {
      const appId = launchBtn.dataset.appLaunch
      if (state.busyApp === appId) return
      const appObj = state.apps.find(a => a.id === appId)
      state.busyApp = appId
      await withButtonLoading(launchBtn, async () => {
        try {
          await api.switchAppLaunch({ appId })
          toast(t('sw.suiteLaunched', { name: appObj?.name || appId }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.busyApp = ''
          renderAppsGridArea(page, state)
        }
      })
      return
    }

    const checkUpdBtn = e.target.closest('[data-app-check-update]')
    if (checkUpdBtn) {
      const appId = checkUpdBtn.dataset.appCheckUpdate
      if (state.checkingUpdateApp === appId) return
      const appObj = state.apps.find(a => a.id === appId)
      state.checkingUpdateApp = appId
      let res = null
      await withButtonLoading(checkUpdBtn, async () => {
        try {
          res = await api.switchAppCheckUpdate({ appId })
          if (res) state.updateMap.set(appId, res)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.checkingUpdateApp = ''
          renderAppsGridArea(page, state)
        }
      }, { compact: checkUpdBtn.classList.contains('sw-inline-pill') })
      if (res) {
        const latestVer = String(res?.latestVersion || res?.currentVersion || '').replace(/^v/i, '')
        if (res?.hasUpdate) {
          const dlUrl = res.downloadUrl || appObj?.downloadUrl || ''
          if (!res.canAutoUpgrade && dlUrl) {
            const wantOpen = await showConfirm(t('sw.suiteUpdateOpenConfirm', { name: appObj?.name || appId, version: latestVer }))
            if (wantOpen) {
              await openExternalUrl(dlUrl).catch(err => toast(err?.message || String(err), 'error'))
            }
          }
        } else {
          toast(t('sw.upToDateToast', { name: appObj?.name || appId, version: latestVer ? `v${latestVer}` : (appObj?.version || '—') }), 'info')
        }
      }
      return
    }

    const dlBtn = e.target.closest('[data-app-download]')
    if (dlBtn) {
      const url = dlBtn.dataset.appDownload
      if (url) {
        openExternalUrl(url).catch(err => toast(err?.message || String(err), 'error'))
      }
      return
    }

    const lcBtn = e.target.closest('[data-app-install], [data-app-upgrade]')
    if (lcBtn) {
      const action = lcBtn.dataset.appUpgrade ? 'upgrade' : 'install'
      const appId = lcBtn.dataset.appUpgrade || lcBtn.dataset.appInstall
      if (state.busyApp === appId) return
      const appObj = state.apps.find(a => a.id === appId)
      const name = appObj?.name || appId
      state.busyApp = appId
      await withButtonLoading(lcBtn, async () => {
        try {
          await runAppLifecycle(action, appId, { appName: name, glyph: appObj?.glyph })
          state.updateMap.delete(appId)
          toast(action === 'upgrade' ? t('sw.cliUpgradedToast', { name }) : t('sw.drawerInstalledToast', { name }), 'success')
          if (action === 'install') revealInstalled(appId)
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.busyApp = ''
          renderAppsGridArea(page, state)
        }
      }, { compact: lcBtn.classList.contains('sw-inline-pill'), skipDock: true })
      return
    }

    const termBtn = e.target.closest('[data-app-terminal]')
    if (termBtn) {
      const appObj = state.apps.find(a => a.id === termBtn.dataset.appTerminal)
      if (!appObj || appObj.capabilities?.versionManage) return
      const hasBinaryPath = hasAppBinaryPath(appObj)
      if (!hasBinaryPath) return
      const cwd = String(appObj.configDir || '').trim()
      await withButtonLoading(termBtn, async () => {
        try {
          const binCmd = appObj.binary || appObj.binaryPath
          const res = await api.switchOpenTerminal({ command: binCmd, cwd })
          toast(t('sw.terminalLaunched', { terminal: res?.terminal || 'default', bin: binCmd }), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const deepBtn = e.target.closest('[data-app-deep]')
    if (deepBtn) {
      const appId = deepBtn.dataset.appDeep
      const targetRoute = deepBtn.dataset.deepRoute
      if (['openclaw', 'hermes', 'opencode', 'deepseek-harness', 'pi'].includes(appId)) {
        await switchEngine(appId).catch(() => {})
      }
      navigate(targetRoute)
      return
    }

    const cardEl = e.target.closest('.sw-app-card[data-app-card]')
    if (cardEl && !state.reorderMode && !e.target.closest('button, a, input, select, textarea, .sw-cselect, [data-no-card-open]')) {
      const app = state.apps.find(a => a.id === cardEl.dataset.appCard)
      if (app && state.busyApp !== app.id) await openCardDrawer(app)
    }
  })
}
