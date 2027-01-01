/**
 * Switch-First 默认首页：AI 工具台（#/apps）v2 精炼升级版
 *
 * 设计亮点：
 * - 单行融合指挥条：本地路由实时状态、今日遥测与高频动作一屏呈现；
 * - 卡片彻底去表单化：专属品牌矢量 SVG 图标 + 紧凑当前线路/模型摘要 + 一键打开右侧配置抽屉；
 * - 分类筛选与即时搜索：在 28 款支持应用中 1 秒定位目标 CLI / IDE / 受管引擎；
 * - IDE 资产协同卡片去除冗余说明，改用可点击 MCP / 规则 / Skills 胶囊直达对应资产页。
 */
import { api, getActiveSwitchNode, setActiveSwitchNode } from '../lib/tauri-api.js'
import { renderAppBrandBadge } from '../lib/switch-app-icons.js'
import { navigate } from '../router.js'
import { switchEngine } from '../lib/engine-manager.js'
import { toast } from '../components/toast.js'
import { openAppConfigDrawer } from '../components/app-config-drawer.js'
import { showDeeplinkImportModal } from '../components/deeplink-import-modal.js'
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

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    apps: [],
    providers: [],
    router: null,
    busyApp: '',
    routerBusy: false,
    showCatalog: false,
    showUninstalled: false,
    catalogKind: 'all',
    viewFilter: 'all', // all | cli | ide | engine
    searchQuery: '',
    envConflicts: [],
    showEnvConflicts: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.appsTitle'))}</h1>
        <p class="page-desc">统一调度本机 AI CLI、IDE 与受管引擎的模型线路、MCP 资产与会话诊断。</p>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-deeplink">深链接导入</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-catalog">应用目录</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-sw-quick-add">+ 对接第三方接口</button>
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
  if (app.binding?.activeProviderId) {
    const hit = providers.find(p => p.id === app.binding.activeProviderId)
    if (hit) return hit
  }
  const norm = normalizeUrlHost(app.detectedBaseUrl)
  if (!norm) return null
  return providers.find(p => normalizeUrlHost(p.baseUrl) === norm) || null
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
    if (root) root.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
  }
}

function liveBadge(app) {
  if (!app.capabilities?.provider) {
    return `<span class="sw-pill">资产协同</span>`
  }
  if (app.liveMode === 'router') {
    if (app.binding?.routeMode === 'aggregate') {
      return `<span class="sw-pill is-router">聚合模式</span>`
    }
    return `<span class="sw-pill is-router">路由接管</span>`
  }
  if (app.liveMode === 'direct') return `<span class="sw-pill is-ok">直连模式</span>`
  return `<span class="sw-pill">未托管</span>`
}

function kindLabel(kind) {
  if (kind === 'cli') return 'CLI'
  if (kind === 'ide') return 'IDE / 桌面'
  return '受管引擎'
}

function renderCommandBar(state) {
  const r = state.router || {}
  const running = Boolean(r.running)
  const today = r.today || {}
  const cost = Number(today.estimatedCostUsd || 0).toFixed(4)
  return `
    <div class="sw-command-bar">
      <div class="sw-command-left">
        <span class="sw-status-dot ${running ? 'is-on' : ''}"></span>
        <strong style="font-size:13px">${esc(running ? '本地智能路由运行中' : '本地智能路由已停止')}</strong>
        <span class="sw-pill sw-mono">${esc(r.baseUrl || 'http://127.0.0.1:18799')}</span>
        <span class="sw-pill sw-mono">今日 ${today.requests || 0} 次 · $${cost}</span>
        <span class="sw-pill">已配置 ${state.providers.length} 条自定义线路</span>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-router-action="${running ? 'stop' : 'start'}" ${state.routerBusy ? 'disabled' : ''}>
          ${running ? '停止路由' : '启动路由'}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-refresh">刷新</button>
        <button type="button" class="btn btn-ghost btn-sm" data-go-route="/router">全部线路 →</button>
      </div>
    </div>
  `
}

function renderEnvConflictBanner(state) {
  if (!state.envConflicts.length) return ''
  return `
    <div class="sw-dirty-bar" style="flex-direction:column;align-items:stretch;gap:8px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span><strong>Needs attention</strong>：检测到 <strong>${state.envConflicts.length}</strong> 项环境变量可能覆盖 CLI 配置文件（如 ANTHROPIC_BASE_URL / OPENAI_API_KEY）。</span>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-env-toggle">${state.showEnvConflicts ? '收起详情' : '查看并安全注释'}</button>
      </div>
      ${state.showEnvConflicts ? `
        <div class="sw-catalog-list">
          ${state.envConflicts.map((c, idx) => `
            <div class="sw-catalog-row" style="padding:8px 10px">
              <div style="min-width:0;flex:1">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong class="sw-mono" style="font-size:12px">${esc(c.varName)}</strong>
                  <span class="sw-pill">${esc(c.source === 'process' ? '当前进程环境' : 'Shell 启动文件')}</span>
                  <span class="sw-pill sw-mono">${esc(c.valueMasked)}</span>
                </div>
                <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px">
                  ${c.filePath ? `${esc(c.filePath)}:${c.lineNumber}` : '由父终端继承，请重新打开终端或取消导出'}
                </div>
              </div>
              ${c.canAutoFix ? `<button type="button" class="btn btn-primary btn-sm" data-env-fix-idx="${idx}">备份并注释该行</button>` : ''}
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `
}

function renderCatalogDrawer(state) {
  if (!state.showCatalog) return ''
  const kinds = [
    { id: 'all', label: `全部 (${state.apps.length})` },
    { id: 'cli', label: `CLI (${state.apps.filter(a => a.kind === 'cli').length})` },
    { id: 'ide', label: `IDE / 桌面 (${state.apps.filter(a => a.kind === 'ide').length})` },
    { id: 'managed', label: `受管引擎 (${state.apps.filter(a => a.kind === 'managed').length})` },
  ]
  const list = state.catalogKind === 'all'
    ? state.apps
    : state.apps.filter(a => a.kind === state.catalogKind)

  return `
    <div class="sw-panel">
      <div class="sw-panel-head">
        <div>
          <span class="sw-panel-title">应用目录与显隐（${state.apps.length} 款支持应用）</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            自由控制工作台卡片显隐、置顶、自定义配置目录与工具版本。
          </div>
        </div>
        <div class="sw-head-actions">
          <div class="sw-tabs">
            ${kinds.map(k => `
              <button type="button" class="sw-tab ${state.catalogKind === k.id ? 'is-active' : ''}" data-cat-kind="${k.id}">${esc(k.label)}</button>
            `).join('')}
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-catalog-close">收起</button>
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
                    ${app.installed || app.configExists ? '<span class="sw-pill is-ok">本机已就绪</span>' : ''}
                    ${caps.provider ? '<span class="sw-pill">模型热切</span>' : ''}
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
                  placeholder="自定义配置目录">
                <button type="button" class="btn btn-secondary btn-sm" data-pref-pin="${esc(app.id)}">
                  ${pref.pinned ? '★ 已置顶' : '☆ 置顶'}
                </button>
                <button type="button" class="btn ${pref.visible !== false ? 'btn-primary' : 'btn-ghost'} btn-sm" data-pref-vis="${esc(app.id)}">
                  ${pref.visible !== false ? '显示中' : '已隐藏'}
                </button>
              </div>
            </div>
          `
        }).join('')}
      </div>
    </div>
  `
}

function renderAppCard(app, state, installed) {
  const busy = state.busyApp === app.id
  const supportsProvider = Boolean(app.capabilities?.provider)
  const matched = supportsProvider ? matchProvider(app, state.providers) : null
  const modelLabel = app.binding?.activeModelId || app.detectedModel || matched?.defaultModel || ''
  const pinned = Boolean(app.preference?.pinned)
  const providerTitle = matched
    ? matched.name
    : (app.liveMode === 'router'
      ? (app.binding?.routeMode === 'aggregate' ? '全池聚合路由' : '本地智能路由')
      : (app.detectedBaseUrl ? '外部独立配置' : '未绑定线路'))
  const hostLine = matched?.baseUrl || app.detectedBaseUrl || ''
  const canQuickHotSwitch = installed && supportsProvider && app.liveMode === 'router' && state.providers.length > 0

  return `
    <div class="sw-app-card ${installed ? '' : 'is-uninstalled'} ${pinned ? 'is-pinned' : ''}" data-app-card="${esc(app.id)}">
      <div class="sw-app-card-head">
        <div class="sw-app-identity">
          ${renderAppBrandBadge(app, 38)}
          <div style="min-width:0">
            <div class="sw-app-title">${pinned ? '<span style="color:var(--accent)">★</span>' : ''}${esc(app.name)}</div>
            <div class="sw-app-sub" title="${esc(app.version || app.description)}">
              ${esc(app.version || app.description)}
            </div>
          </div>
        </div>
        ${installed ? liveBadge(app) : `<span class="sw-pill">${esc(kindLabel(app.kind))}</span>`}
      </div>

      ${installed && supportsProvider ? `
        <div class="sw-card-state">
          <div class="sw-card-state-row">
            <span class="sw-card-provider" title="${esc(providerTitle)}">${esc(providerTitle)}</span>
            ${modelLabel ? `<span class="sw-card-model" title="${esc(modelLabel)}">${esc(modelLabel)}</span>` : '<span class="sw-card-host">未指定模型</span>'}
          </div>
          ${hostLine ? `<div class="sw-card-host" title="${esc(hostLine)}">${esc(shortHost(hostLine))}</div>` : ''}
          ${canQuickHotSwitch ? `
            <div class="sw-quick-row" style="margin-top:2px">
              ${state.providers.slice(0, 3).map(p => `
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
          ${app.capabilities?.mcp ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="mcp">MCP · ${app.mcpEnabledCount || 0}</button>` : ''}
          ${app.capabilities?.prompt ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="prompts">全局规则</button>` : ''}
          ${app.capabilities?.skills ? `<button type="button" class="sw-asset-pill-btn" data-go-asset-tab="skills">Skills · ${app.skillsEnabledCount || 0}</button>` : ''}
        </div>
      ` : '')}

      <div class="sw-app-footer">
        <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(app.mcpFile || app.configDir)}">
          ${supportsProvider
            ? `MCP ${app.mcpEnabledCount || 0} · Skills ${app.skillsEnabledCount || 0}`
            : esc(app.mcpFile || app.configDir || kindLabel(app.kind))}
        </span>
        <div class="sw-app-footer-actions">
          ${installed && supportsProvider ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-config="${esc(app.id)}" ${busy ? 'disabled' : ''}>配置 / 切换</button>
          ` : (installed ? `
            <button type="button" class="btn btn-secondary btn-sm" data-go-asset-tab="mcp">同步资产</button>
          ` : (app.installPkg ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-install="${esc(app.id)}" ${busy ? 'disabled' : ''}>
              ${esc(busy ? t('sw.installing') : t('sw.installBtn'))}
            </button>
          ` : (app.setupRoute ? `
            <button type="button" class="btn btn-secondary btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.setupRoute)}">
              ${esc(t('sw.installWizard'))} →
            </button>
          ` : '')))}
          ${installed && app.binary ? `
            <button type="button" class="btn btn-secondary btn-sm" data-app-terminal="${esc(app.id)}" title="在系统终端中启动 ${esc(app.binary)}" style="display:inline-flex;align-items:center;gap:4px">
              ${TERM_SVG}<span>终端</span>
            </button>
          ` : ''}
          ${app.deepRoute && installed ? `
            <button type="button" class="btn btn-ghost btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.deepRoute)}">
              工作台 →
            </button>
          ` : ''}
        </div>
      </div>
    </div>
  `
}

function renderBody(page, state) {
  const root = page.querySelector('#sw-apps-root')
  if (!root) return

  const activeNode = getActiveSwitchNode()
  const visibleApps = state.apps.filter(a => a.preference?.visible !== false)
  const hiddenCount = state.apps.length - visibleApps.length
  const q = state.searchQuery.trim().toLowerCase()

  const matchesSearch = a => !q || `${a.name} ${a.id} ${a.description} ${a.binary || ''}`.toLowerCase().includes(q)
  const matchesFilter = a => state.viewFilter === 'all' || a.kind === state.viewFilter

  const readyApps = visibleApps.filter(a => (a.installed || a.configExists) && matchesSearch(a) && matchesFilter(a))
  const allReadyVisible = visibleApps.filter(a => a.installed || a.configExists)
  const uninstalledApps = visibleApps.filter(a => !(a.installed || a.configExists) && matchesSearch(a) && matchesFilter(a))

  const filterTabs = [
    { id: 'all', label: `全部就绪 (${allReadyVisible.length})` },
    { id: 'cli', label: `CLI (${allReadyVisible.filter(a => a.kind === 'cli').length})` },
    { id: 'ide', label: `IDE / 桌面 (${allReadyVisible.filter(a => a.kind === 'ide').length})` },
    { id: 'managed', label: `受管引擎 (${allReadyVisible.filter(a => a.kind === 'managed').length})` },
  ]

  const catBtn = page.querySelector('#btn-sw-catalog')
  if (catBtn) catBtn.textContent = `应用目录 (${state.apps.length})`

  root.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:14px">
      ${activeNode.id !== 'local' ? `
        <div class="sw-dirty-bar">
          <span>正在远程操控 Headless 节点：<strong>${esc(activeNode.name)}</strong>（<span class="sw-mono">${esc(activeNode.url)}</span>）</span>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-node-back-local">切回本机</button>
        </div>
      ` : ''}

      ${renderCommandBar(state)}
      ${renderEnvConflictBanner(state)}
      ${renderCatalogDrawer(state)}

      <div class="sw-filter-bar">
        <div class="sw-tabs">
          ${filterTabs.map(tab => `
            <button type="button" class="sw-tab ${state.viewFilter === tab.id ? 'is-active' : ''}" data-view-filter="${tab.id}">${esc(tab.label)}</button>
          `).join('')}
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          ${hiddenCount ? `<span class="sw-pill">已隐藏 ${hiddenCount} 款</span>` : ''}
          <div class="sw-search-wrap">
            <span class="sw-search-icon">${SEARCH_SVG}</span>
            <input class="sw-input" id="sw-apps-search" value="${esc(state.searchQuery)}" placeholder="搜索工具…">
          </div>
        </div>
      </div>

      ${readyApps.length ? `
        <div class="sw-app-grid">
          ${readyApps.map(a => renderAppCard(a, state, true)).join('')}
        </div>
      ` : `
        <div class="sw-empty">
          ${q ? `未找到匹配「${esc(state.searchQuery)}」的已就绪工具` : '当前分类暂无已就绪工具，可展开下方「可接入应用」或打开「应用目录」查看全部 28 款支持工具。'}
        </div>
      `}

      ${uninstalledApps.length ? `
        <div class="sw-section-bar" style="margin-top:6px">
          <span class="sw-section-title">可接入 / 未安装应用 (${uninstalledApps.length})</span>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-sw-toggle-uninstalled">
            ${state.showUninstalled ? '收起未安装' : `展开其余 ${uninstalledApps.length} 款`}
          </button>
        </div>
        ${state.showUninstalled ? `
          <div class="sw-app-grid">
            ${uninstalledApps.map(a => renderAppCard(a, state, false)).join('')}
          </div>
        ` : ''}
      ` : ''}
    </div>
  `
}

function bindEvents(page, state) {
  page.addEventListener('input', e => {
    if (e.target.id === 'sw-apps-search') {
      state.searchQuery = e.target.value
      renderBody(page, state)
      const inp = page.querySelector('#sw-apps-search')
      if (inp) {
        inp.focus()
        inp.setSelectionRange(inp.value.length, inp.value.length)
      }
    }
  })

  page.addEventListener('change', async e => {
    const editionSel = e.target.closest('[data-pref-edition]')
    if (editionSel) {
      try {
        await api.switchAppPrefsSave({ appId: editionSel.dataset.prefEdition, edition: editionSel.value })
        toast('已切换应用版本并刷新路径', 'success')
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
        toast('自定义配置目录已保存', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })

  page.addEventListener('click', async e => {
    if (e.target.closest('#btn-node-back-local')) {
      setActiveSwitchNode('local')
      toast('已切回本机环境', 'success')
      await loadData(page, state)
      return
    }
    if (e.target.closest('#btn-sw-deeplink')) {
      const res = await showDeeplinkImportModal()
      if (res) await loadData(page, state)
      return
    }
    if (e.target.closest('#btn-sw-quick-add')) {
      sessionStorage.setItem('clawpanel_router_open_add', '1')
      navigate('/router')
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
      try {
        await api.switchEnvCommentLine({ filePath: c.filePath, lineNumber: c.lineNumber, varName: c.varName })
        toast(`已自动备份快照并注释 ${c.varName}`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-sw-refresh')) {
      loadData(page, state)
      return
    }
    if (e.target.closest('#btn-sw-catalog') || e.target.closest('#btn-sw-catalog-close')) {
      state.showCatalog = !state.showCatalog
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-sw-toggle-uninstalled')) {
      state.showUninstalled = !state.showUninstalled
      renderBody(page, state)
      return
    }
    const vfBtn = e.target.closest('[data-view-filter]')
    if (vfBtn) {
      state.viewFilter = vfBtn.dataset.viewFilter
      renderBody(page, state)
      return
    }
    const catKindBtn = e.target.closest('[data-cat-kind]')
    if (catKindBtn) {
      state.catalogKind = catKindBtn.dataset.catKind
      renderBody(page, state)
      return
    }
    const pinBtn = e.target.closest('[data-pref-pin]')
    if (pinBtn) {
      const app = state.apps.find(a => a.id === pinBtn.dataset.prefPin)
      if (!app) return
      try {
        await api.switchAppPrefsSave({ appId: app.id, pinned: !app.preference?.pinned })
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const visBtn = e.target.closest('[data-pref-vis]')
    if (visBtn) {
      const app = state.apps.find(a => a.id === visBtn.dataset.prefVis)
      if (!app) return
      try {
        await api.switchAppPrefsSave({ appId: app.id, visible: app.preference?.visible === false })
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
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
      renderBody(page, state)
      try {
        state.router = await api.switchRouterControl({ action: routerBtn.dataset.routerAction })
        toast(state.router?.running ? t('sw.routerRunning') : t('sw.routerStopped'), 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.routerBusy = false
        renderBody(page, state)
      }
      return
    }

    const cfgBtn = e.target.closest('[data-app-config]')
    if (cfgBtn) {
      const app = state.apps.find(a => a.id === cfgBtn.dataset.appConfig)
      if (!app) return
      await openAppConfigDrawer({
        app,
        providers: state.providers,
        onSaved: () => loadData(page, state),
      })
      return
    }

    const qBtn = e.target.closest('[data-quick-switch-app]')
    if (qBtn) {
      const appId = qBtn.dataset.quickSwitchApp
      const providerId = qBtn.dataset.quickSwitchProv
      const prov = state.providers.find(p => p.id === providerId)
      state.busyApp = appId
      renderBody(page, state)
      try {
        await api.switchAppUpdateRouting({
          appId,
          activeProviderId: providerId,
          activeModelId: prov?.defaultModel || '',
        })
        toast(`已无感热切至「${prov?.name || providerId}」`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.busyApp = ''
        renderBody(page, state)
      }
      return
    }

    const installBtn = e.target.closest('[data-app-install]')
    if (installBtn) {
      const appId = installBtn.dataset.appInstall
      state.busyApp = appId
      renderBody(page, state)
      try {
        await api.switchAppInstall(appId)
        toast(`${appId} ${t('common.success')}`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.busyApp = ''
        renderBody(page, state)
      }
      return
    }

    const termBtn = e.target.closest('[data-app-terminal]')
    if (termBtn) {
      const appObj = state.apps.find(a => a.id === termBtn.dataset.appTerminal)
      if (!appObj?.binary) return
      try {
        const res = await api.switchOpenTerminal({ command: appObj.binary })
        toast(`已在终端 (${res?.terminal || '默认'}) 启动 ${appObj.binary}`, 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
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
    }
  })
}
