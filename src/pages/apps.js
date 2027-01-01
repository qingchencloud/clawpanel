/**
 * Switch-First 默认首页：AI 工具台（#/apps）
 *
 * 立即返回骨架 DOM，后台异步加载本机 17 大 AI CLI / IDE / 受管引擎状态：
 * - 装了才亮：主工作台默认只展示「本机已检测到且未隐藏」的应用（置顶优先），避免空卡片堆积；
 * - 能力解耦：支持 Provider 切换的显示模型/模式热切控件；仅资产协同的 IDE/桌面端显示 MCP/Skills 快捷入口；
 * - 应用目录与显隐面板：支持按分类查看全部应用、一键显隐/置顶、自定义配置目录与切换国内/国际版。
 */
import { api, getActiveSwitchNode, setActiveSwitchNode } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { switchEngine } from '../lib/engine-manager.js'
import { toast } from '../components/toast.js'
import { showConfigDiffModal } from '../components/config-diff-modal.js'
import { showDeeplinkImportModal } from '../components/deeplink-import-modal.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    apps: [],
    providers: [],
    router: null,
    drafts: new Map(), // appId -> { routeMode, providerId, modelId }
    busyApp: '',
    routerBusy: false,
    showCatalog: false,
    showUninstalled: false,
    catalogKind: 'all',
    envConflicts: [],
    showEnvConflicts: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.appsTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.appsDesc'))}</p>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-deeplink">深链接导入</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-catalog">${esc(t('sw.appsCatalogBtn'))}</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-refresh">${esc(t('common.refresh'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-sw-go-router">${esc(t('sw.manageProviders'))}</button>
      </div>
    </div>
    <div id="sw-apps-root">
      <div class="stat-card loading-placeholder" style="height:64px"></div>
      <div class="sw-app-grid" style="margin-top:14px">
        <div class="stat-card loading-placeholder" style="height:180px"></div>
        <div class="stat-card loading-placeholder" style="height:180px"></div>
        <div class="stat-card loading-placeholder" style="height:180px"></div>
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

function matchProviderByBaseUrl(detectedBaseUrl, providers) {
  const norm = normalizeUrlHost(detectedBaseUrl)
  if (!norm) return ''
  const hit = providers.find(p => normalizeUrlHost(p.baseUrl) === norm)
  return hit?.id || ''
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
    for (const app of state.apps) {
      if (!state.drafts.has(app.id)) {
        const matchedId = app.binding?.activeProviderId
          || matchProviderByBaseUrl(app.detectedBaseUrl, state.providers)
          || ''
        state.drafts.set(app.id, {
          routeMode: app.binding?.routeMode || (app.liveMode === 'direct' ? 'direct' : 'router'),
          providerId: matchedId,
          modelId: app.binding?.activeModelId || app.detectedModel || '',
        })
      }
    }
    renderBody(page, state)
  } catch (err) {
    const root = page.querySelector('#sw-apps-root')
    if (root) root.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
  }
}

function liveBadge(app) {
  if (!app.capabilities?.provider) {
    return `<span class="sw-pill is-ok">资产协同</span>`
  }
  if (app.liveMode === 'router') return `<span class="sw-pill is-router">${esc(t('sw.liveRouter'))}</span>`
  if (app.liveMode === 'direct') return `<span class="sw-pill is-ok">${esc(t('sw.liveDirect'))}</span>`
  return `<span class="sw-pill">${esc(t('sw.liveUnmanaged'))}</span>`
}

function kindLabel(kind) {
  if (kind === 'cli') return 'CLI'
  if (kind === 'ide') return 'IDE / 桌面'
  return '受管引擎'
}

function renderRouterStrip(state) {
  const r = state.router || {}
  const running = Boolean(r.running)
  const today = r.today || {}
  const cost = Number(today.estimatedCostUsd || 0).toFixed(4)
  return `
    <div class="sw-router-strip">
      <div class="sw-router-strip-left">
        <span class="sw-status-dot ${running ? 'is-on' : ''}"></span>
        <strong style="font-size:13.5px">${esc(running ? t('sw.routerRunning') : t('sw.routerStopped'))}</strong>
        <span class="sw-pill sw-mono">${esc(r.baseUrl || 'http://127.0.0.1:18799')}</span>
        <span class="sw-pill sw-mono">${esc(t('sw.kpiRequests'))}: ${today.requests || 0} · $${cost}</span>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-router-action="${running ? 'stop' : 'start'}" ${state.routerBusy ? 'disabled' : ''}>
          ${esc(running ? t('sw.routerStop') : t('sw.routerStart'))}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-go-route="/assets">${esc(t('sw.navAssets'))} →</button>
        <button type="button" class="btn btn-ghost btn-sm" data-go-route="/activity">${esc(t('sw.navActivity'))} →</button>
      </div>
    </div>
  `
}

function renderCatalogPanel(state) {
  const list = state.apps.filter(a => state.catalogKind === 'all' || a.kind === state.catalogKind)
  return `
    <div class="sw-panel" id="sw-catalog-panel">
      <div class="sw-panel-head">
        <div>
          <span class="sw-panel-title">${esc(t('sw.appsCatalogBtn'))}（${state.apps.length} 款支持应用）</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">${esc(t('sw.appsCatalogDesc'))}</div>
        </div>
        <div class="sw-head-actions">
          <div class="sw-tabs">
            ${[
              ['all', '全部'],
              ['cli', 'Coding CLI'],
              ['ide', 'IDE / 桌面'],
              ['managed', '受管引擎'],
            ].map(([k, label]) => `
              <button type="button" class="sw-tab ${state.catalogKind === k ? 'is-active' : ''}" data-cat-kind="${k}">${label}</button>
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
                <div class="sw-app-icon" style="width:28px;height:28px;font-size:11px">${esc(app.glyph || 'AI')}</div>
                <div style="min-width:0">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:13px">${esc(app.name)}</strong>
                    <span class="sw-pill">${esc(kindLabel(app.kind))}</span>
                    ${app.installed || app.configExists ? '<span class="sw-pill is-ok">本机已检测到</span>' : ''}
                    ${caps.provider ? '<span class="sw-pill">模型热切</span>' : ''}
                    ${caps.mcp ? '<span class="sw-pill">MCP</span>' : ''}
                    ${caps.prompt ? '<span class="sw-pill">规则</span>' : ''}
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
                  placeholder="自定义配置目录（留空默认）">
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
  const draft = state.drafts.get(app.id) || { routeMode: 'router', providerId: '', modelId: '' }
  const busy = state.busyApp === app.id
  const supportsProvider = Boolean(app.capabilities?.provider)
  const usesRouterMode = draft.routeMode === 'router' || draft.routeMode === 'aggregate'
  const canHotSwitch = supportsProvider && app.liveMode === 'router' && usesRouterMode && draft.routeMode === (app.binding?.routeMode || 'router')
  const selectedProvider = state.providers.find(p => p.id === draft.providerId)
  const modelSuggestions = (selectedProvider?.models || []).map(m => m.id).filter(Boolean)
  const pinned = Boolean(app.preference?.pinned)

  return `
    <div class="sw-app-card ${installed ? '' : 'is-uninstalled'} ${pinned ? 'is-pinned' : ''}" data-app-card="${esc(app.id)}">
      <div class="sw-app-card-head">
        <div class="sw-app-identity">
          <div class="sw-app-icon">${esc(app.glyph || 'AI')}</div>
          <div style="min-width:0">
            <div class="sw-app-title">${pinned ? '★ ' : ''}${esc(app.name)}</div>
            <div class="sw-app-sub" title="${esc(app.version || app.description)}">
              ${esc(app.version || app.description)}
            </div>
          </div>
        </div>
        ${installed ? liveBadge(app) : `<span class="sw-pill">${esc(kindLabel(app.kind))}</span>`}
      </div>

      ${installed && supportsProvider ? `
        <div class="sw-app-controls">
          <div>
            <label class="sw-field-label">${esc(t('sw.fieldMode'))}</label>
            <select class="sw-select" data-draft-field="routeMode" data-app-id="${esc(app.id)}">
              <option value="router" ${draft.routeMode === 'router' ? 'selected' : ''}>${esc(t('sw.modeRouter'))}</option>
              <option value="aggregate" ${draft.routeMode === 'aggregate' ? 'selected' : ''}>聚合模式（全模型池）</option>
              <option value="direct" ${draft.routeMode === 'direct' ? 'selected' : ''}>${esc(t('sw.modeDirect'))}</option>
            </select>
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.fieldProvider'))}</label>
            <select class="sw-select" data-draft-field="providerId" data-app-id="${esc(app.id)}">
              <option value="">${esc(t('sw.selectProvider'))}</option>
              ${state.providers.map(p => `<option value="${esc(p.id)}" ${p.id === draft.providerId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
          </div>
          <div class="sw-field-full">
            <label class="sw-field-label">${esc(t('sw.fieldModel'))}</label>
            <input class="sw-input sw-mono" list="sw-models-${esc(app.id)}" data-draft-field="modelId" data-app-id="${esc(app.id)}" value="${esc(draft.modelId)}" placeholder="${esc(selectedProvider?.defaultModel || 'claude-sonnet-4-5 / deepseek-chat')}">
            <datalist id="sw-models-${esc(app.id)}">
              ${modelSuggestions.map(id => `<option value="${esc(id)}"></option>`).join('')}
            </datalist>
          </div>
        </div>
      ` : (installed ? `
        <div class="sw-asset-meta-box">
          <div>${esc(t('sw.appsIdeOnlyHint'))}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${app.capabilities?.mcp ? `<span class="sw-pill">MCP: ${app.mcpEnabledCount || 0}</span>` : ''}
            ${app.capabilities?.skills ? `<span class="sw-pill">Skills: ${app.skillsEnabledCount || 0}</span>` : ''}
            ${app.capabilities?.prompt ? `<span class="sw-pill">全局规则</span>` : ''}
          </div>
          <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(app.mcpFile || app.configDir)}">
            ${esc(app.mcpFile || app.configDir)}
          </div>
        </div>
      ` : '')}

      <div class="sw-app-footer">
        <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
          ${supportsProvider
            ? esc(app.activeProviderName || app.detectedBaseUrl || `MCP ${app.mcpEnabledCount || 0} · Skills ${app.skillsEnabledCount || 0}`)
            : esc(kindLabel(app.kind))}
        </span>
        <div class="sw-app-footer-actions">
          ${installed && supportsProvider ? `
            ${canHotSwitch ? `<button type="button" class="btn btn-primary btn-sm" data-app-hotswitch="${esc(app.id)}" ${busy ? 'disabled' : ''}>${esc(t('sw.hotSwitch'))}</button>` : ''}
            <button type="button" class="btn ${canHotSwitch ? 'btn-secondary' : 'btn-primary'} btn-sm" data-app-apply="${esc(app.id)}" ${busy ? 'disabled' : ''}>
              ${esc(t('sw.previewApply'))}
            </button>
          ` : (installed ? `
            <button type="button" class="btn btn-secondary btn-sm" data-go-route="/assets">管理 MCP / Skills →</button>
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
            <button type="button" class="btn btn-ghost btn-sm" data-app-terminal="${esc(app.id)}" title="在系统终端中启动 ${esc(app.binary)}">终端</button>
          ` : ''}
          ${app.deepRoute && installed ? `
            <button type="button" class="btn btn-ghost btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.deepRoute)}">
              ${esc(t('sw.deepManage'))} →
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

  const visibleApps = state.apps
    .filter(a => a.preference?.visible !== false)
    .sort((a, b) => {
      const pinDiff = (b.preference?.pinned ? 1 : 0) - (a.preference?.pinned ? 1 : 0)
      if (pinDiff !== 0) return pinDiff
      return (a.preference?.sortOrder ?? 100) - (b.preference?.sortOrder ?? 100)
    })

  const readyApps = visibleApps.filter(a => a.installed || a.configExists)
  const availApps = visibleApps.filter(a => !a.installed && !a.configExists)
  const hiddenCount = state.apps.length - visibleApps.length
  const activeNode = getActiveSwitchNode()

  root.innerHTML = `
    ${activeNode.id !== 'local' ? `
      <div class="sw-dirty-bar" style="border-color:color-mix(in srgb,var(--accent) 45%,transparent);background:var(--accent-muted)">
        <span>当前正在管控远程 Headless 节点：<strong>${esc(activeNode.name)}</strong>（<span class="sw-mono">${esc(activeNode.url)}</span>）</span>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sw-back-local">切回本机</button>
      </div>
    ` : ''}
    ${renderRouterStrip(state)}
    ${state.envConflicts.length ? `
      <div class="sw-dirty-bar" style="flex-direction:column;align-items:stretch;gap:8px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <span><strong>Needs attention：</strong>检测到 <strong>${state.envConflicts.length}</strong> 项系统/Shell 环境变量可能会覆盖工具配置，导致切换渠道不生效。</span>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-toggle-env-conflicts">${state.showEnvConflicts ? '收起详情 ▲' : '查看并排查 ▼'}</button>
        </div>
        ${state.showEnvConflicts ? `
          <div class="sw-catalog-list">
            ${state.envConflicts.map((c, idx) => `
              <div class="sw-catalog-row">
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong class="sw-mono" style="font-size:12.5px">${esc(c.varName)}</strong>
                    <span class="sw-pill sw-mono">${esc(c.maskedValue || '已设置')}</span>
                    <span class="sw-pill">${esc(c.source === 'shell-rc' ? `${c.filePath}:${c.lineNumber}` : '系统/进程环境变量')}</span>
                  </div>
                  <div style="font-size:11.5px;color:var(--text-secondary);margin-top:3px">
                    影响：${esc((c.affectedApps || []).join(', '))} · ${esc(c.suggestion)}
                  </div>
                </div>
                ${c.canAutoComment ? `
                  <button type="button" class="btn btn-secondary btn-sm" data-env-comment-idx="${idx}">快照并注释该行</button>
                ` : `
                  <button type="button" class="btn btn-ghost btn-sm" data-env-copy-idx="${idx}">复制清理命令</button>
                `}
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    ` : ''}
    ${state.showCatalog ? renderCatalogPanel(state) : ''}
    ${!state.providers.length ? `
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <span style="font-size:13px;color:var(--text-secondary)">${esc(t('sw.noProviderHint'))}</span>
        <button type="button" class="btn btn-primary btn-sm" data-go-route="/router">${esc(t('sw.addProvider'))}</button>
      </div>
    ` : ''}

    ${readyApps.length ? `
      <div class="sw-section-bar">
        <span class="sw-section-title">${esc(t('sw.installedSection'))} (${readyApps.length})</span>
        ${hiddenCount > 0 ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-sw-open-hidden">已隐藏 ${hiddenCount} 款应用 · 管理</button>` : ''}
      </div>
      <div class="sw-app-grid">
        ${readyApps.map(a => renderAppCard(a, state, true)).join('')}
      </div>
    ` : `<div class="sw-empty">暂未检测到已安装的 AI CLI / IDE；可展开下方「可一键安装 / 接入」或打开「应用目录与显隐」指定自定义配置目录。</div>`}

    ${availApps.length ? `
      <div class="sw-section-bar" style="margin-top:8px">
        <span class="sw-section-title">${esc(t('sw.installableSection'))} (${availApps.length})</span>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-uninstalled">
          ${state.showUninstalled || !readyApps.length ? '收起未安装应用 ▲' : `展开其余 ${availApps.length} 款支持应用 ▼`}
        </button>
      </div>
      ${state.showUninstalled || !readyApps.length ? `
        <div class="sw-app-grid">
          ${availApps.map(a => renderAppCard(a, state, false)).join('')}
        </div>
      ` : ''}
    ` : ''}
  `
}

function bindEvents(page, state) {
  page.addEventListener('change', async e => {
    const fieldEl = e.target.closest('[data-draft-field]')
    if (fieldEl) {
      const appId = fieldEl.dataset.appId
      const field = fieldEl.dataset.draftField
      const draft = state.drafts.get(appId) || { routeMode: 'router', providerId: '', modelId: '' }
      draft[field] = fieldEl.value
      if (field === 'providerId') {
        const prov = state.providers.find(p => p.id === fieldEl.value)
        if (prov?.defaultModel) draft.modelId = prov.defaultModel
      }
      state.drafts.set(appId, draft)
      renderBody(page, state)
      return
    }

    const edEl = e.target.closest('[data-pref-edition]')
    if (edEl) {
      try {
        await api.switchAppPrefsSave({ appId: edEl.dataset.prefEdition, edition: edEl.value })
        toast('已切换版本目录', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    const dirEl = e.target.closest('[data-pref-dir]')
    if (dirEl) {
      try {
        await api.switchAppPrefsSave({ appId: dirEl.dataset.prefDir, customConfigDir: dirEl.value.trim() })
        toast('自定义配置目录已保存', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })

  page.addEventListener('input', e => {
    const fieldEl = e.target.closest('input[data-draft-field]')
    if (!fieldEl) return
    const draft = state.drafts.get(fieldEl.dataset.appId) || {}
    draft[fieldEl.dataset.draftField] = fieldEl.value
    state.drafts.set(fieldEl.dataset.appId, draft)
  })

  page.addEventListener('click', async e => {
    if (e.target.closest('#btn-sw-refresh')) {
      loadData(page, state)
      return
    }
    if (e.target.closest('#btn-sw-deeplink')) {
      const res = await showDeeplinkImportModal()
      if (res) await loadData(page, state)
      return
    }
    if (e.target.closest('#btn-sw-back-local')) {
      setActiveSwitchNode('local')
      toast('已切换回本机管控', 'success')
      await loadData(page, state)
      return
    }
    if (e.target.closest('#btn-toggle-env-conflicts')) {
      state.showEnvConflicts = !state.showEnvConflicts
      renderBody(page, state)
      return
    }
    const envCommentBtn = e.target.closest('[data-env-comment-idx]')
    if (envCommentBtn) {
      const item = state.envConflicts[Number(envCommentBtn.dataset.envCommentIdx)]
      if (!item) return
      try {
        await api.switchEnvCommentLine({ filePath: item.filePath, lineNumber: item.lineNumber, varName: item.varName })
        toast(`已备份快照并注释 ${item.varName}，重启终端后生效`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const envCopyBtn = e.target.closest('[data-env-copy-idx]')
    if (envCopyBtn) {
      const item = state.envConflicts[Number(envCopyBtn.dataset.envCopyIdx)]
      if (item?.suggestion) {
        await navigator.clipboard?.writeText(item.suggestion).catch(() => {})
        toast('已复制清理指引', 'success')
      }
      return
    }
    if (e.target.closest('#btn-sw-go-router')) {
      navigate('/router')
      return
    }
    if (e.target.closest('#btn-sw-catalog') || e.target.closest('#btn-sw-open-hidden')) {
      state.showCatalog = !state.showCatalog || Boolean(e.target.closest('#btn-sw-open-hidden'))
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-sw-catalog-close')) {
      state.showCatalog = false
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-toggle-uninstalled')) {
      state.showUninstalled = !state.showUninstalled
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

    const hotBtn = e.target.closest('[data-app-hotswitch]')
    if (hotBtn) {
      const appId = hotBtn.dataset.appHotswitch
      const draft = state.drafts.get(appId) || {}
      state.busyApp = appId
      renderBody(page, state)
      try {
        await api.switchAppUpdateRouting({
          appId,
          activeProviderId: draft.providerId || '',
          activeModelId: draft.modelId || '',
        })
        toast(t('sw.hotSwitched'), 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.busyApp = ''
        renderBody(page, state)
      }
      return
    }

    const applyBtn = e.target.closest('[data-app-apply]')
    if (applyBtn) {
      const appId = applyBtn.dataset.appApply
      const draft = state.drafts.get(appId) || {}
      state.busyApp = appId
      renderBody(page, state)
      try {
        const plan = await api.switchAppPlanApply({
          appId,
          routeMode: draft.routeMode || 'router',
          providerId: draft.providerId || '',
          modelId: draft.modelId || '',
        })
        const ok = await showConfigDiffModal(plan)
        if (!ok) return
        await api.switchAppApply({
          appId,
          routeMode: draft.routeMode || 'router',
          providerId: draft.providerId || '',
          modelId: draft.modelId || '',
        })
        toast(t('sw.appliedSuccess'), 'success')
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
