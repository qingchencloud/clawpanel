/**
 * Switch-First 默认首页：AI 工具台（#/apps）v2 精炼升级版
 *
 * 设计亮点：
 * - 单行融合指挥条：本地路由实时状态、今日遥测与高频动作一屏呈现；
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
import { isWindowsHost, openAppConfigDrawer, wslSubdirForApp } from '../components/app-config-drawer.js'
import { showDeeplinkImportModal } from '../components/deeplink-import-modal.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const SEARCH_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/></svg>'
const TERM_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>'

let disposeAccountSub = null

export function cleanup() {
  disposeAccountSub?.()
  disposeAccountSub = null
}

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    apps: [],
    providers: [],
    router: null,
    busyApp: '',
    checkingUpdateApp: '',
    updateMap: new Map(),
    routerBusy: false,
    showCatalog: false,
    showUninstalled: false,
    catalogKind: 'all',
    viewFilter: 'all', // all | cli | ide | managed
    searchQuery: '',
    isComposing: false,
    envConflicts: [],
    showEnvConflicts: false,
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
  try {
    const [appsRes, provRes, envRes] = await Promise.all([
      api.switchAppsStatus(),
      api.switchProvidersList(),
      api.switchEnvScan().catch(() => ({ conflicts: [] })),
    ])
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.router = appsRes?.router || null
    state.providers = Array.isArray(provRes?.providers) ? provRes.providers : []
    state.envConflicts = Array.isArray(envRes?.conflicts) ? envRes.conflicts : []
    renderBody(page, state)
  } catch (err) {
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

function liveBadge(app) {
  if (app.capabilities?.versionManage) {
    return app.running
      ? `<span class="sw-pill is-running"><span class="sw-status-dot is-on"></span>${esc(t('sw.badgeSuiteRunning'))}</span>`
      : `<span class="sw-pill is-ok">${esc(t('sw.badgeSuiteInstalled'))}</span>`
  }
  if (!app.capabilities?.provider) {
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
                    ${esc(app.configDir || app.description)}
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

function renderAppCard(app, state, installed, isRemoteNode) {
  const busy = state.busyApp === app.id
  const checkingUpdate = state.checkingUpdateApp === app.id
  const upd = state.updateMap.get(app.id) || null
  const latestClean = upd?.latestVersion ? String(upd.latestVersion).replace(/^v/i, '') : ''
  const isSuite = Boolean(app.capabilities?.versionManage)
  const cleanVer = app.version ? `v${String(app.version).replace(/^v/i, '')}` : ''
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
  const showInlineUpdate = Boolean(installed && (isSuite || app.installPkg))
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
  const subTitle = app.version ? `${app.version} · ${app.description}` : app.description
  const pinned = Boolean(app.preference?.pinned)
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
    <div class="sw-app-card ${installed ? '' : 'is-uninstalled'} ${pinned ? 'is-pinned' : ''}" data-app-card="${esc(app.id)}">
      <div class="sw-app-card-head">
        <div class="sw-app-identity">
          ${renderAppBrandBadge(app, 38)}
          <div style="min-width:0;flex:1">
            <div class="sw-app-title">${pinned ? '<span style="color:var(--accent)">★</span>' : ''}${esc(app.name)}</div>
            <div class="sw-app-sub-row">
              <span class="sw-app-sub" title="${esc(subTitle)}">${esc(app.version || app.description)}</span>
              ${showInlineUpdate ? `
                <span class="sw-sub-sep" aria-hidden="true">·</span>
                ${upd?.hasUpdate ? (
                  !isSuite && app.installPkg
                    ? `<button type="button" class="sw-inline-pill is-update" data-app-install="${esc(app.id)}" ${busy ? 'disabled' : ''}>${esc(busy ? t('sw.upgradingBtn') : `v${latestClean} ${t('sw.oneClickUpgradeBtn')}`)}</button>`
                    : `<button type="button" class="sw-inline-pill is-update" data-app-download="${esc(upd.downloadUrl || app.downloadUrl)}">${esc(`v${latestClean} ${t('sw.downloadUpdateBtn')}`)}</button>`
                ) : `
                  <button type="button" class="sw-inline-pill ${upd ? 'is-ok' : ''}" data-app-check-update="${esc(app.id)}" ${checkingUpdate ? 'disabled' : ''}>
                    ${esc(checkingUpdate ? t('sw.checkingUpdateBtn') : (upd ? t('sw.upToDateShort') : t('sw.btnCheckUpdate')))}
                  </button>
                `}
              ` : ''}
            </div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;justify-content:flex-end;flex-shrink:0">
          ${installed ? liveBadge(app) : `<span class="sw-pill">${esc(kindLabel(app.kind))}</span>`}
        </div>
      </div>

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
        </div>
      ` : (installed ? `
        <div class="sw-asset-pills">
          ${app.capabilities?.mcp ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="mcp" title="${esc(mcpTooltip)}">MCP · ${mcpCount}</button>` : ''}
          ${app.capabilities?.prompt ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="prompts" title="${esc(app.promptFile || '')}">${esc(promptLabel)}</button>` : ''}
          ${app.capabilities?.skills ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="skills" title="${esc(skillsTooltip)}">Skills · ${skillsCount}</button>` : ''}
        </div>
      ` : ''))}

      <div class="sw-app-footer">
        <span class="sw-mono ${!isSuite && supportsProvider ? 'sw-footer-meta' : 'sw-footer-path'}" style="font-size:11px;color:var(--text-tertiary)" title="${esc(footerTitle)}">
          ${isSuite
            ? esc(app.configDir || app.description || kindLabel(app.kind))
            : (supportsProvider
              ? `MCP ${mcpCount} · Skills ${skillsCount}`
              : esc(app.mcpFile || app.configDir || kindLabel(app.kind)))}
        </span>
        <div class="sw-app-footer-actions">
          ${installed && isSuite ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-launch="${esc(app.id)}"
              ${isRemoteNode || busy || app.capabilities?.launchable === false ? 'disabled' : ''}
              title="${esc(isRemoteNode ? t('sw.remoteTerminalUnsupported') : '')}">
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
          ` : (app.installPkg ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-install="${esc(app.id)}" ${busy ? 'disabled' : ''}>
              ${esc(busy ? t('sw.installing') : t('sw.installBtn'))}
            </button>
          ` : (app.setupRoute ? `
            <button type="button" class="btn btn-secondary btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.setupRoute)}">
              ${esc(isSuite ? t('sw.btnLearnDownload') : t('sw.installWizard'))} →
            </button>
          ` : ''))))}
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

function renderAppsGridArea(page, state) {
  const gridArea = page.querySelector('#sw-apps-grid-area')
  if (!gridArea) return

  const activeNode = getActiveSwitchNode()
  const isRemoteNode = activeNode.id !== 'local'
  const visibleApps = state.apps.filter(a => a.preference?.visible !== false)
  const q = state.searchQuery.trim().toLowerCase()

  const matchesSearch = a => !q || `${a.name} ${a.id} ${a.description} ${a.binary || ''}`.toLowerCase().includes(q)
  const matchesFilter = a => state.viewFilter === 'all' || a.kind === state.viewFilter

  const readyApps = visibleApps.filter(a => Boolean(a.installed) && matchesSearch(a) && matchesFilter(a))
  const uninstalledApps = visibleApps.filter(a => !a.installed && matchesSearch(a) && matchesFilter(a))

  gridArea.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:14px">
      ${readyApps.length ? `
        <div class="sw-app-grid">
          ${readyApps.map(a => renderAppCard(a, state, true, isRemoteNode)).join('')}
        </div>
      ` : `
        <div class="sw-empty">
          <div>${q
            ? esc(t('sw.noMatchingReadyApps', { query: state.searchQuery }))
            : esc(t('sw.noReadyAppsInFilter', { count: state.apps.length }))}</div>
          <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap">
            ${uninstalledApps.length && !state.showUninstalled ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-sw-expand-uninstalled-empty">${esc(t('sw.expandAvailableApps', { count: uninstalledApps.length }))}</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="btn-sw-open-catalog-empty">${esc(t('sw.catalogBtn'))}</button>
          </div>
        </div>
      `}

      ${uninstalledApps.length ? `
        <div class="sw-section-bar" style="margin-top:6px">
          <span class="sw-section-title">${esc(t('sw.uninstalledSection', { count: uninstalledApps.length }))}</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-toggle-uninstalled">
            ${esc(state.showUninstalled ? t('sw.collapseUninstalled') : t('sw.expandAvailableApps', { count: uninstalledApps.length }))}
          </button>
        </div>
        ${state.showUninstalled ? `
          <div class="sw-app-grid">
            ${uninstalledApps.map(a => renderAppCard(a, state, false, isRemoteNode)).join('')}
          </div>
        ` : ''}
      ` : ''}
    </div>
  `
}

function renderBody(page, state) {
  const root = page.querySelector('#sw-apps-root')
  if (!root) return

  const activeNode = getActiveSwitchNode()
  const visibleApps = state.apps.filter(a => a.preference?.visible !== false)
  const hiddenCount = state.apps.length - visibleApps.length
  const allReadyVisible = visibleApps.filter(a => Boolean(a.installed))

  const filterTabs = [
    { id: 'all', label: t('sw.kindAllReady', { count: allReadyVisible.length }) },
    { id: 'cli', label: t('sw.kindCli', { count: allReadyVisible.filter(a => a.kind === 'cli').length }) },
    { id: 'ide', label: t('sw.kindIde', { count: allReadyVisible.filter(a => a.kind === 'ide').length }) },
    { id: 'managed', label: t('sw.kindManaged', { count: allReadyVisible.filter(a => a.kind === 'managed').length }) },
  ]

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
        <div class="sw-tabs">
          ${filterTabs.map(tab => `
            <button type="button" class="sw-tab ${state.viewFilter === tab.id ? 'is-active' : ''}" data-view-filter="${tab.id}">${esc(tab.label)}</button>
          `).join('')}
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          ${hiddenCount ? `<span class="sw-pill">${esc(t('sw.hiddenAppsCount', { count: hiddenCount }))}</span>` : ''}
          <div class="sw-search-wrap">
            <span class="sw-search-icon">${SEARCH_SVG}</span>
            <input class="sw-input" id="sw-apps-search" value="${esc(state.searchQuery)}" placeholder="${esc(t('sw.searchAppsPlaceholder'))}">
          </div>
        </div>
      </div>

      <div id="sw-apps-grid-area"></div>
    </div>
  `

  renderAppsGridArea(page, state)
  enhanceSwSelects(page)
}

function bindEvents(page, state) {
  const openCardDrawer = async (targetApp, overrideApp = null) => {
    const appPayload = overrideApp || targetApp
    await openAppConfigDrawer({
      app: appPayload,
      providers: state.providers,
      updateInfo: state.updateMap.get(targetApp.id) || null,
      onUpdateChecked: (appId, upd) => {
        if (upd) state.updateMap.set(appId, upd)
        else state.updateMap.delete(appId)
        renderAppsGridArea(page, state)
      },
      onSaved: () => loadData(page, state),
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
    if (e.target.closest('#btn-sw-toggle-uninstalled') || e.target.closest('#btn-sw-expand-uninstalled-empty')) {
      state.showUninstalled = !state.showUninstalled
      renderAppsGridArea(page, state)
      return
    }
    const vfBtn = e.target.closest('[data-view-filter]')
    if (vfBtn) {
      state.viewFilter = vfBtn.dataset.viewFilter
      page.querySelectorAll('[data-view-filter]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.viewFilter === state.viewFilter)
      })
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
        const tpl = `\\\\wsl.localhost\\Ubuntu\\home\\<user>\\${sub}`
        inp.value = tpl
        inp.focus()
        const startIdx = tpl.indexOf('<user>')
        if (startIdx >= 0) inp.setSelectionRange(startIdx, startIdx + 6)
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
    const routerBtn = e.target.closest('[data-router-action]')
    if (routerBtn && !state.routerBusy) {
      state.routerBusy = true
      await withButtonLoading(routerBtn, async () => {
        try {
          state.router = await api.switchRouterControl({ action: routerBtn.dataset.routerAction })
          toast(state.router?.running ? t('sw.routerRunning') : t('sw.routerStopped'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.routerBusy = false
          renderBody(page, state)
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

    const qBtn = e.target.closest('[data-quick-switch-app]')
    if (qBtn) {
      const appId = qBtn.dataset.quickSwitchApp
      if (state.busyApp === appId) return
      const providerId = qBtn.dataset.quickSwitchProv
      let provName = t('sw.providerOfficialName')
      let modelId = ''
      if (providerId === 'clawpanel-official') {
        const account = getPlatformAccount()
        modelId = account?.member?.eligible_model_ids?.[0] || ''
      } else {
        const prov = state.providers.find(p => p.id === providerId)
        provName = prov?.name || providerId
        modelId = prov?.defaultModel || ''
      }
      state.busyApp = appId
      await withButtonLoading(qBtn, async () => {
        try {
          await api.switchAppUpdateRouting({
            appId,
            activeProviderId: providerId,
            activeModelId: modelId,
          })
          toast(t('sw.hotSwitchedTo', { name: provName }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.busyApp = ''
          renderAppsGridArea(page, state)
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
              await openExternalUrl(dlUrl).catch(() => window.open(dlUrl, '_blank', 'noopener,noreferrer'))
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
        openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener,noreferrer'))
      }
      return
    }

    const installBtn = e.target.closest('[data-app-install]')
    if (installBtn) {
      const appId = installBtn.dataset.appInstall
      if (state.busyApp === appId) return
      const appObj = state.apps.find(a => a.id === appId)
      const wasInstalled = Boolean(appObj?.installed)
      state.busyApp = appId
      await withButtonLoading(installBtn, async () => {
        try {
          await api.switchAppInstall(appId)
          state.updateMap.delete(appId)
          toast(wasInstalled ? t('sw.cliUpgradedToast', { name: appObj?.name || appId }) : `${appId} ${t('common.success')}`, 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.busyApp = ''
          renderAppsGridArea(page, state)
        }
      }, { compact: installBtn.classList.contains('sw-inline-pill') })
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
    if (cardEl && !e.target.closest('button, a, input, select, textarea, .sw-cselect, [data-no-card-open]')) {
      const app = state.apps.find(a => a.id === cardEl.dataset.appCard)
      if (app && state.busyApp !== app.id) await openCardDrawer(app)
    }
  })
}
