/**
 * Switch-First 默认首页：AI 工具台（#/apps）
 *
 * 立即返回骨架 DOM，后台异步加载本机 8 大工具状态、本地路由与模型线路列表。
 */
import { api } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { switchEngine } from '../lib/engine-manager.js'
import { toast } from '../components/toast.js'
import { showConfigDiffModal } from '../components/config-diff-modal.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const APP_GLYPHS = {
  'claude-code': 'CC',
  codex: 'CX',
  'gemini-cli': 'GM',
  openclaw: 'OC',
  hermes: 'HM',
  opencode: 'OP',
  'deepseek-harness': 'DS',
  pi: 'π',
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
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.appsTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.appsDesc'))}</p>
      </div>
      <div class="sw-head-actions">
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

async function loadData(page, state) {
  try {
    const [appsRes, provRes] = await Promise.all([
      api.switchAppsStatus(),
      api.switchProvidersList(),
    ])
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.router = appsRes?.router || null
    state.providers = Array.isArray(provRes?.providers) ? provRes.providers : []
    for (const app of state.apps) {
      if (!state.drafts.has(app.id)) {
        state.drafts.set(app.id, {
          routeMode: app.binding?.routeMode || (app.liveMode === 'router' ? 'router' : 'router'),
          providerId: app.binding?.activeProviderId || state.providers[0]?.id || '',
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
  if (app.liveMode === 'router') return `<span class="sw-pill is-router">${esc(t('sw.liveRouter'))}</span>`
  if (app.liveMode === 'direct') return `<span class="sw-pill is-ok">${esc(t('sw.liveDirect'))}</span>`
  return `<span class="sw-pill">${esc(t('sw.liveUnmanaged'))}</span>`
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
        <button type="button" class="btn btn-ghost btn-sm" data-go-route="/activity">${esc(t('sw.navActivity'))} →</button>
      </div>
    </div>
  `
}

function renderAppCard(app, state, installed) {
  const draft = state.drafts.get(app.id) || { routeMode: 'router', providerId: '', modelId: '' }
  const busy = state.busyApp === app.id
  const canHotSwitch = app.liveMode === 'router' && draft.routeMode === 'router'
  const selectedProvider = state.providers.find(p => p.id === draft.providerId)
  const modelSuggestions = (selectedProvider?.models || []).map(m => m.id).filter(Boolean)

  return `
    <div class="sw-app-card ${installed ? '' : 'is-uninstalled'}" data-app-card="${esc(app.id)}">
      <div class="sw-app-card-head">
        <div class="sw-app-identity">
          <div class="sw-app-icon">${esc(APP_GLYPHS[app.id] || 'AI')}</div>
          <div style="min-width:0">
            <div class="sw-app-title">${esc(app.name)}</div>
            <div class="sw-app-sub" title="${esc(app.version || app.description)}">
              ${esc(app.version || app.description)}
            </div>
          </div>
        </div>
        ${installed ? liveBadge(app) : `<span class="sw-pill">${esc(app.kind === 'cli' ? 'CLI' : 'Agent')}</span>`}
      </div>

      ${installed ? `
        <div class="sw-app-controls">
          <div>
            <label class="sw-field-label">${esc(t('sw.fieldMode'))}</label>
            <select class="sw-select" data-draft-field="routeMode" data-app-id="${esc(app.id)}">
              <option value="router" ${draft.routeMode === 'router' ? 'selected' : ''}>${esc(t('sw.modeRouter'))}</option>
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
      ` : ''}

      <div class="sw-app-footer">
        <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
          ${esc(app.activeProviderName || (app.detectedBaseUrl ? app.detectedBaseUrl : app.nativeProtocol))}
        </span>
        <div class="sw-app-footer-actions">
          ${installed ? `
            ${canHotSwitch ? `<button type="button" class="btn btn-primary btn-sm" data-app-hotswitch="${esc(app.id)}" ${busy ? 'disabled' : ''}>${esc(t('sw.hotSwitch'))}</button>` : ''}
            <button type="button" class="btn ${canHotSwitch ? 'btn-secondary' : 'btn-primary'} btn-sm" data-app-apply="${esc(app.id)}" ${busy ? 'disabled' : ''}>
              ${esc(t('sw.previewApply'))}
            </button>
          ` : (app.installPkg ? `
            <button type="button" class="btn btn-primary btn-sm" data-app-install="${esc(app.id)}" ${busy ? 'disabled' : ''}>
              ${esc(busy ? t('sw.installing') : t('sw.installBtn'))}
            </button>
          ` : (app.setupRoute ? `
            <button type="button" class="btn btn-secondary btn-sm" data-app-deep="${esc(app.id)}" data-deep-route="${esc(app.setupRoute)}">
              ${esc(t('sw.installWizard'))} →
            </button>
          ` : ''))}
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
  const readyApps = state.apps.filter(a => a.installed || a.configExists)
  const availApps = state.apps.filter(a => !a.installed && !a.configExists)

  root.innerHTML = `
    ${renderRouterStrip(state)}
    ${!state.providers.length ? `
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <span style="font-size:13px;color:var(--text-secondary)">${esc(t('sw.noProviderHint'))}</span>
        <button type="button" class="btn btn-primary btn-sm" data-go-route="/router">${esc(t('sw.addProvider'))}</button>
      </div>
    ` : ''}

    ${readyApps.length ? `
      <div class="sw-section-bar">
        <span class="sw-section-title">${esc(t('sw.installedSection'))} (${readyApps.length})</span>
      </div>
      <div class="sw-app-grid">
        ${readyApps.map(a => renderAppCard(a, state, true)).join('')}
      </div>
    ` : ''}

    ${availApps.length ? `
      <div class="sw-section-bar" style="margin-top:8px">
        <span class="sw-section-title">${esc(t('sw.installableSection'))} (${availApps.length})</span>
      </div>
      <div class="sw-app-grid">
        ${availApps.map(a => renderAppCard(a, state, false)).join('')}
      </div>
    ` : ''}
  `
}

function bindEvents(page, state) {
  page.addEventListener('change', e => {
    const fieldEl = e.target.closest('[data-draft-field]')
    if (!fieldEl) return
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
    if (e.target.closest('#btn-sw-go-router')) {
      navigate('/router')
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
