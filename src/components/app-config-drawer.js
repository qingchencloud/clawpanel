/**
 * 右侧滑出式应用配置抽屉（App Config Drawer）
 *
 * 收敛「接入模式 / 官方与第三方主线路 / 模型与分档映射 / 通用配置片段 / Diff 预览 / 快照回滚」，
 * 让 `#/apps` 主工作台卡片保持极简清晰、零表单堆砌。
 */
import { api, isTauriRuntime } from '../lib/tauri-api.js'
import { getPlatformAccount } from '../lib/platform-account.js'
import { renderAppBrandBadge, renderOfficialBrandIcon } from '../lib/switch-app-icons.js'
import { enhanceSwSelects } from './sw-select.js'
import { mountModelPicker } from './model-picker.js'
import { showConfigDiffModal } from './config-diff-modal.js'
import { showConfirm } from './modal.js'
import { toast } from './toast.js'
import { navigate } from '../router.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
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

export function openAppConfigDrawer({ app, providers = [], onSaved = () => {} }) {
  return new Promise(resolve => {
    const binding = app.binding || {}
    const initialProviderId = binding.activeProviderId || ''
    const initialMode = binding.routeMode || (app.liveMode === 'direct' ? 'direct' : 'router')
    const state = {
      routeMode: initialProviderId === 'clawpanel-official' && initialMode === 'direct' ? 'router' : initialMode,
      providerId: initialProviderId,
      modelId: binding.activeModelId || app.detectedModel || '',
      officialFallback: Boolean(binding.officialFallback),
      tierModels: { ...(binding.tierModels || {}) },
      snapshots: [],
      commonScope: 'app', // app | global
      commonDoc: { global: {}, apps: {}, snippet: {} },
      commonDraftText: '',
      commonLoaded: false,
      commonExpanded: false,
      commonSaving: false,
      compatBusy: false,
      compatResult: null,
      busy: false,
    }
    let closed = false
    let modelPicker = null

    const backdrop = document.createElement('div')
    backdrop.className = 'sw-drawer-backdrop'
    backdrop.innerHTML = `<div class="sw-drawer" role="dialog" aria-modal="true"></div>`
    document.body.appendChild(backdrop)
    requestAnimationFrame(() => backdrop.classList.add('is-open'))

    const drawer = backdrop.querySelector('.sw-drawer')

    const close = result => {
      if (closed) return
      closed = true
      modelPicker?.destroy?.()
      modelPicker = null
      backdrop.classList.remove('is-open')
      setTimeout(() => backdrop.remove(), 200)
      document.removeEventListener('keydown', onKey)
      resolve(result)
    }

    const onKey = e => {
      if (e.key === 'Escape') close(null)
    }
    document.addEventListener('keydown', onKey)

    const modeHintText = mode => {
      if (mode === 'aggregate') return t('sw.drawerHintAggregate')
      if (mode === 'direct') return t('sw.drawerHintDirect')
      return t('sw.drawerHintRouter')
    }

    const isTomlCommonApp = state.commonScope === 'app' && ['codex', 'chatgpt', 'kimi-code'].includes(app.id)

    const renderDrawer = () => {
      const account = isTauriRuntime() ? getPlatformAccount() : null
      const officialBound = account?.phase === 'bound'
      const officialModels = getOfficialModels(account)
      const isOfficialSelected = state.providerId === 'clawpanel-official'
      const selectedProv = isOfficialSelected ? null : providers.find(p => p.id === state.providerId)
      const modelSuggestions = buildDrawerModelList(selectedProv, isOfficialSelected, officialModels, state.modelId)
      const usesRouter = state.routeMode === 'router' || state.routeMode === 'aggregate'
      const canHotSwitch = app.liveMode === 'router' && usesRouter && state.routeMode === (binding.routeMode || 'router')
      const compatMeta = state.compatResult ? compatOverallMeta(state.compatResult.overall) : null
      modelPicker?.destroy?.()
      modelPicker = null

      drawer.innerHTML = `
        <div class="sw-drawer-head">
          <div style="display:flex;align-items:center;gap:11px;min-width:0">
            ${renderAppBrandBadge(app, 36)}
            <div style="min-width:0">
              <div style="font-size:15px;font-weight:700;color:var(--text-primary)">${esc(app.name)}</div>
              <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(app.configDir || app.description)}</div>
            </div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="dr-close" aria-label="${esc(t('common.close'))}">✕</button>
        </div>

        <div class="sw-drawer-body">
          <div>
            <label class="sw-field-label">${esc(t('sw.fieldMode'))}</label>
            <div class="sw-segmented">
              <button type="button" class="sw-seg-btn ${state.routeMode === 'router' ? 'is-active' : ''}" data-dr-mode="router">${esc(t('sw.drawerModeRouter'))}</button>
              <button type="button" class="sw-seg-btn ${state.routeMode === 'aggregate' ? 'is-active' : ''}" data-dr-mode="aggregate">${esc(t('sw.drawerModeAggregate'))}</button>
              <button type="button" class="sw-seg-btn ${state.routeMode === 'direct' ? 'is-active' : ''}" data-dr-mode="direct">${esc(t('sw.drawerModeDirect'))}</button>
            </div>
            <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px;line-height:1.5">
              ${esc(modeHintText(state.routeMode))}
            </div>
          </div>

          <div>
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
              <label class="sw-field-label" style="margin:0">${esc(t('sw.drawerSelectPrimary'))}</label>
              <button type="button" class="btn btn-ghost btn-sm" id="dr-add-third" style="height:24px;padding:0 8px;font-size:11.5px">${esc(t('sw.drawerQuickAddThird'))}</button>
            </div>

            <div class="sw-choice-list">
              <button type="button" class="sw-choice-card is-official ${isOfficialSelected ? 'is-selected' : ''}" data-dr-prov="clawpanel-official">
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
                <span style="font-size:12px;color:${isOfficialSelected ? 'var(--accent)' : 'var(--text-tertiary)'};font-weight:600;flex-shrink:0">
                  ${esc(isOfficialSelected ? t('sw.selectedCheck') : t('sw.selectAction'))}
                </span>
              </button>

              ${isTauriRuntime() ? (
                officialBound ? (!isOfficialSelected ? `
                  <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--text-secondary);padding:2px 4px;cursor:pointer">
                    <input type="checkbox" id="dr-official-fb" ${state.officialFallback ? 'checked' : ''}>
                    <span>${esc(t('sw.officialFallbackToggle'))}</span>
                  </label>
                ` : '') : `
                  <div style="display:flex;justify-content:flex-end">
                    <button type="button" class="btn btn-secondary btn-sm" id="dr-go-account" style="height:26px;font-size:11.5px">${esc(t('sw.goLoginBtn'))} →</button>
                  </div>
                `
              ) : `
                <div style="display:flex;justify-content:flex-end">
                  <a class="btn btn-secondary btn-sm" href="https://claw.qt.cool" target="_blank" rel="noopener" style="height:26px;font-size:11.5px">${esc(t('sw.officialWebsiteBtn'))} →</a>
                </div>
              `}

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
                <div class="sw-empty" style="padding:16px 14px;font-size:12px">
                  ${esc(t('sw.drawerEmptyProviders'))}
                </div>
              `}
            </div>
          </div>

          <div>
            <label class="sw-field-label">${esc(t('sw.fieldModel'))}</label>
            <div id="dr-model-host"></div>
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
                      <div style="font-size:12px;font-weight:600;color:var(--text-primary)">${esc(chk.label || chk.id)}</div>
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

          ${app.id === 'claude-code' ? `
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
                  <button type="button" class="sw-tab ${state.commonScope === 'app' ? 'is-active' : ''}" data-dr-common-scope="app">${esc(t('sw.drawerCommonScopeApp', { app: app.name }))}</button>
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

          ${state.snapshots.length ? `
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
          ` : ''}
        </div>

        <div class="sw-drawer-foot">
          <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">${esc(t('common.cancel'))}</button>
          <div style="display:flex;gap:8px">
            ${canHotSwitch ? `<button type="button" class="btn btn-secondary btn-sm" id="dr-hotswitch" ${state.busy ? 'disabled' : ''}>${esc(t('sw.hotSwitchOnlyBtn'))}</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="dr-apply" ${state.busy ? 'disabled' : ''}>${esc(t('sw.previewApply'))}</button>
          </div>
        </div>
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
      if (app.id === 'claude-code') {
        const next = {}
        const h = drawer.querySelector('#dr-tier-haiku')?.value.trim()
        const s = drawer.querySelector('#dr-tier-sonnet')?.value.trim()
        const o = drawer.querySelector('#dr-tier-opus')?.value.trim()
        if (h) next.haiku = h
        if (s) next.sonnet = s
        if (o) next.opus = o
        state.tierModels = next
      }
    }

    backdrop.addEventListener('click', async e => {
      if (e.target === backdrop || e.target.closest('#dr-close') || e.target.closest('#dr-cancel')) {
        close(null)
        return
      }
      if (e.target.closest('#dr-go-account')) {
        close(null)
        navigate('/account')
        return
      }
      if (e.target.closest('#dr-add-third')) {
        close(null)
        sessionStorage.setItem('clawpanel_router_open_add', '1')
        navigate('/router')
        return
      }
      const commonScopeBtn = e.target.closest('[data-dr-common-scope]')
      if (commonScopeBtn) {
        syncInputsFromDom()
        state.commonScope = commonScopeBtn.dataset.drCommonScope
        state.commonExpanded = true
        const raw = state.commonScope === 'global'
          ? state.commonDoc.global
          : (state.commonDoc.apps?.[app.id] ?? {})
        state.commonDraftText = formatSnippetText(raw)
        renderDrawer()
        return
      }
      if (e.target.closest('#dr-common-save')) {
        syncInputsFromDom()
        state.commonSaving = true
        state.commonExpanded = true
        renderDrawer()
        try {
          const scopeAppId = state.commonScope === 'global' ? '' : app.id
          const res = await api.switchSaveCommonConfig({
            appId: scopeAppId,
            snippet: state.commonDraftText,
          })
          state.commonDoc = res || state.commonDoc
          const savedVal = state.commonScope === 'global' ? res?.global : res?.apps?.[app.id]
          state.commonDraftText = formatSnippetText(savedVal)
          toast(t('sw.drawerCommonSaved'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.commonSaving = false
          renderDrawer()
        }
        return
      }
      if (e.target.closest('#dr-compat-check')) {
        syncInputsFromDom()
        state.compatBusy = true
        renderDrawer()
        try {
          state.compatResult = await api.switchAppCompatCheck({
            appId: app.id,
            providerId: state.providerId,
            modelId: state.modelId,
            routeMode: state.routeMode,
          })
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.compatBusy = false
          renderDrawer()
        }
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
      const provBtn = e.target.closest('[data-dr-prov]')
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
            const account = isTauriRuntime() ? getPlatformAccount() : null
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
        try {
          await api.switchSnapshotRestore(sid)
          toast(t('sw.rollbackSuccess'), 'success')
          await onSaved()
          close({ restored: sid })
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
        return
      }
      if (e.target.closest('#dr-hotswitch')) {
        syncInputsFromDom()
        state.busy = true
        renderDrawer()
        try {
          await api.switchAppUpdateRouting({
            appId: app.id,
            activeProviderId: state.providerId,
            activeModelId: state.modelId,
            tierModels: state.tierModels,
            officialFallback: state.officialFallback,
          })
          toast(t('sw.hotSwitchAppSuccess', { name: app.name }), 'success')
          await onSaved()
          close({ hotSwitched: true })
        } catch (err) {
          toast(err?.message || String(err), 'error')
          state.busy = false
          renderDrawer()
        }
        return
      }
      if (e.target.closest('#dr-apply')) {
        syncInputsFromDom()
        if (state.routeMode === 'direct' && !state.providerId) {
          toast(t('sw.directNeedsProvider'), 'warning')
          return
        }
        state.busy = true
        renderDrawer()
        try {
          const payload = {
            appId: app.id,
            routeMode: state.routeMode,
            providerId: state.providerId,
            modelId: state.modelId,
            tierModels: state.tierModels,
            officialFallback: state.officialFallback,
          }
          const plan = await api.switchAppPlanApply(payload)
          const ok = await showConfigDiffModal(plan)
          if (!ok) {
            state.busy = false
            renderDrawer()
            return
          }
          await api.switchAppApply(payload)
          toast(t('sw.appliedAppSuccess', { name: app.name }), 'success')
          if (app.id === 'openclaw') {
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
        } catch (err) {
          toast(err?.message || String(err), 'error')
          state.busy = false
          renderDrawer()
        }
      }
    })

    renderDrawer()
    Promise.all([
      api.switchSnapshotsList(app.id, 6).catch(() => null),
      api.switchGetCommonConfig(app.id).catch(() => null),
    ]).then(([snapRes, commonRes]) => {
      if (closed) return
      if (snapRes) state.snapshots = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : []
      if (commonRes) {
        state.commonDoc = commonRes
        const raw = state.commonScope === 'global' ? commonRes.global : (commonRes.apps?.[app.id] ?? commonRes.snippet)
        state.commonDraftText = formatSnippetText(raw)
        state.commonLoaded = true
      }
      renderDrawer()
    })
  })
}
