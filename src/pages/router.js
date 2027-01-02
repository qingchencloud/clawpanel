/**
 * 线路与智能路由总控页（#/router）v2 三分栏精炼版
 *
 * 定位清晰：
 * - 唯一官方内置接口：ClawPanel 官网通道（claw.qt.cool），一等主线路 + 真实余额/可用模型展示；
 * - 无限制第三方自由对接：仅内置通用协议模板 + 智能粘贴识别 + 一键拉取模型 + 多端点并行测速 + 1-Token 真实流式测活；
 * - 完整表单防丢状态同步、模型元数据无损保存、克隆/启停/费率倍率、可视化 Failover 排序与严格校验。
 */
import { api, getActiveSwitchNode, setActiveSwitchNode } from '../lib/tauri-api.js'
import { getPlatformAccount, formatCredits, onPlatformAccountChange, restorePlatformAccount } from '../lib/platform-account.js'
import { API_TYPES, modelApiTypeOptions } from '../lib/model-presets.js'
import { parseSmartProviderPaste } from '../lib/switch-smart-paste.js'
import { renderOfficialBrandIcon, renderAppIcon } from '../lib/switch-app-icons.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { enhanceSwSelects } from '../components/sw-select.js'
import { mountModelPicker } from '../components/model-picker.js'
import { showDeeplinkImportModal } from '../components/deeplink-import-modal.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { t } from '../lib/i18n.js'

const ROUTER_SUPPORTED_PROTOCOLS = new Set([
  'openai-completions',
  'openai-responses',
  'openai-chatgpt-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'ollama',
])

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

function renderRemoteNodeBar(activeNode) {
  if (!activeNode || activeNode.id === 'local') return ''
  return `
    <div class="sw-dirty-bar" id="sw-remote-node-bar">
      <span>${esc(t('sw.remoteNodeControlling', { name: activeNode.name, url: activeNode.url }))}</span>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button>
    </div>
  `
}

function defaultTargetAppsForNewProvider(state) {
  return (state.apps || [])
    .filter(a => (a.installed || a.configExists) && Boolean(a.capabilities?.provider))
    .map(a => a.id)
}

/** 将智能粘贴原文解析并回填到草稿对象，返回解析结果；供粘贴事件、点按钮和保存前兜底共用 */
function applySmartPasteToDraft(draft, rawText, presetsDoc) {
  if (!draft) return null
  const raw = String(rawText || '')
  const parsed = parseSmartProviderPaste(raw)
  if (!parsed) return null
  if (parsed.name && !String(draft.name || '').trim()) draft.name = parsed.name
  if (parsed.baseUrl) draft.baseUrl = parsed.baseUrl
  if (parsed.protocol) {
    draft.protocol = parsed.protocol
    const matchedTpl = (presetsDoc?.presets || []).find(item => item.protocol === parsed.protocol)
    if (matchedTpl) draft.presetKey = matchedTpl.id
  }
  if (parsed.model) draft.defaultModel = parsed.model
  if (parsed.apiKey) draft._typedKey = parsed.apiKey
  draft._smartPasteRaw = raw
  draft._smartParsedRaw = raw
  return parsed
}

function routerApiOptions(currentProto) {
  const base = API_TYPES.filter(item => ROUTER_SUPPORTED_PROTOCOLS.has(item.value))
  const cur = String(currentProto || '').trim()
  if (cur && !base.some(item => item.value === cur)) {
    return modelApiTypeOptions(cur).filter(item => item.value === cur || ROUTER_SUPPORTED_PROTOCOLS.has(item.value))
  }
  return base
}

function emptyDraft() {
  return {
    id: '',
    name: '',
    presetKey: 'openai-compatible',
    baseUrl: '',
    protocol: 'openai-completions',
    models: [],
    defaultModel: '',
    costMultiplier: 1.0,
    enabled: true,
    providerConfig: {},
    _typedKey: '',
    _smartPasteRaw: '',
    _smartParsedRaw: '',
    _advancedOpen: false,
    _applyTargetApps: [],
    _targetsTouched: false,
  }
}

function cloneDraftFromProvider(p) {
  const clonedModels = Array.isArray(p.models)
    ? p.models.map(m => (typeof m === 'string' ? { id: m } : { ...m }))
    : []
  const nextConfig = p.providerConfig && typeof p.providerConfig === 'object'
    ? JSON.parse(JSON.stringify(p.providerConfig))
    : {}
  delete nextConfig.balanceSnapshot
  return {
    id: '',
    name: `${p.name}${t('sw.cloneSuffix')}`,
    presetKey: p.presetKey || 'custom',
    baseUrl: p.baseUrl || '',
    protocol: p.protocol || 'openai-completions',
    models: clonedModels,
    defaultModel: p.defaultModel || '',
    costMultiplier: Number.isFinite(Number(p.costMultiplier)) ? Number(p.costMultiplier) : 1.0,
    enabled: true,
    apiKeySaved: false,
    apiKeyMask: '',
    providerConfig: nextConfig,
    _typedKey: '',
    _smartPasteRaw: '',
    _smartParsedRaw: '',
    _advancedOpen: Boolean(nextConfig.endpoints?.length || nextConfig.balanceConfig?.customUrl || nextConfig.balanceConfig?.templateId === 'custom-jsonpath'),
    _applyTargetApps: [],
    _targetsTouched: false,
  }
}

function parseKvLines(text) {
  const out = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=')
    if (idx <= 0) continue
    const k = trimmed.slice(0, idx).trim()
    const v = trimmed.slice(idx + 1).trim()
    if (k) out[k] = v
  }
  return out
}

function formatKvLines(obj) {
  if (!obj || typeof obj !== 'object') return ''
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n')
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

let disposeAccountSub = null
let disposeSwitchUpdatedSub = null
let activeRouterState = null

export function cleanup() {
  disposeAccountSub?.()
  disposeAccountSub = null
  disposeSwitchUpdatedSub?.()
  disposeSwitchUpdatedSub = null
  activeRouterState?._editorModelPicker?.destroy?.()
  if (activeRouterState) activeRouterState._editorModelPicker = null
  activeRouterState = null
}

export async function render() {
  cleanup()
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const autoOpenAdd = sessionStorage.getItem('clawpanel_router_open_add') === '1'
  if (autoOpenAdd) sessionStorage.removeItem('clawpanel_router_open_add')
  const focusPasteOnOpen = sessionStorage.getItem('clawpanel_router_focus_paste') === '1'
  if (focusPasteOnOpen) sessionStorage.removeItem('clawpanel_router_focus_paste')
  const initialTab = sessionStorage.getItem('clawpanel_router_tab') || 'providers'
  if (sessionStorage.getItem('clawpanel_router_tab')) sessionStorage.removeItem('clawpanel_router_tab')

  const state = {
    tab: ['providers', 'routing', 'accounts', 'billing', 'recycle'].includes(initialTab) ? initialTab : 'providers',
    loadSeq: 0,
    router: null,
    providers: [],
    apps: [],
    probeMap: new Map(),
    streamCheckMap: new Map(),
    streamCheckingId: '',
    probing: false,
    editing: autoOpenAdd ? emptyDraft() : null,
    focusSmartPaste: focusPasteOnOpen,
    selectedAppId: 'claude-code',
    rectifier: null,
    pricing: { rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } },
    presetsDoc: { officialChannel: null, presets: [], balanceTemplates: [] },
    accountsData: { services: [], accounts: [], live: {} },
    accFilterService: 'all',
    accFilterTier: '',
    accCompareIds: [],
    accShowCompare: false,
    accEditingMetaId: '',
    recycleItems: [],
    commonGlobalText: '',
    speedResults: null,
    detectingProto: false,
    detectResult: null,
    _editorModelPicker: null,
    showAccountAdd: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.routerTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.routerHeroDesc'))}</p>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-rt-deeplink">${esc(t('sw.deeplinkImport'))}</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-probe-all">${esc(t('sw.probeAll'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-add-provider">${esc(t('sw.quickAddProvider'))}</button>
      </div>
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <div class="sw-tabs" role="tablist">
        <button type="button" class="sw-tab is-active" data-rt-tab="providers">${esc(t('sw.tabProviders'))}</button>
        <button type="button" class="sw-tab" data-rt-tab="routing">${esc(t('sw.tabRouting'))}</button>
        <button type="button" class="sw-tab" data-rt-tab="accounts">${esc(t('sw.tabAccountsCockpit'))}</button>
        <button type="button" class="sw-tab" data-rt-tab="billing">${esc(t('sw.tabBilling'))}</button>
        <button type="button" class="sw-tab" data-rt-tab="recycle">${esc(t('sw.tabRecycleBin'))}</button>
      </div>
      <span id="sw-rt-live-badge" class="sw-pill sw-mono"></span>
    </div>
    <div id="sw-router-body">
      <div class="stat-card loading-placeholder" style="height:120px"></div>
    </div>
  `

  activeRouterState = state
  disposeAccountSub?.()
  disposeAccountSub = onPlatformAccountChange(() => {
    if (!page.isConnected) return
    const heroSlot = page.querySelector('[data-sw-official-hero-slot]')
    if (heroSlot) heroSlot.innerHTML = renderOfficialHero()
  })
  const onSwitchUpdated = () => {
    if (!page.isConnected) return
    // 后台热切刷新时先保留编辑器与路由草稿里的未保存输入
    syncEditorInputsFromDom(page, state)
    syncRoutingInputsFromDom(page, state)
    loadAll(page, state)
  }
  window.addEventListener('clawpanel:switch-updated', onSwitchUpdated)
  disposeSwitchUpdatedSub = () => window.removeEventListener('clawpanel:switch-updated', onSwitchUpdated)
  void restorePlatformAccount().catch(() => {})
  bindEvents(page, state)
  loadAll(page, state)
  return page
}

async function loadAll(page, state) {
  const reqSeq = ++state.loadSeq
  try {
    const [provRes, appsRes, rectRes, priceRes, presetsRes, accRes, commonRes, recRes] = await Promise.all([
      api.switchProvidersList(),
      api.switchAppsStatus(),
      api.switchRectifierGet().catch(() => null),
      api.switchPricingList().catch(() => ({ rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } })),
      api.switchListProviderPresets().catch(() => ({ presets: [], balanceTemplates: [] })),
      api.switchAccountsList().catch(() => ({ services: [], accounts: [], live: {} })),
      api.switchGetCommonConfig('').catch(() => null),
      api.switchRecycleList().catch(() => ({ items: [] })),
    ])
    if (reqSeq !== state.loadSeq || !page.isConnected) return
    state.providers = Array.isArray(provRes?.providers) ? provRes.providers : []
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.router = appsRes?.router || null
    state.presetsDoc = presetsRes || { presets: [], balanceTemplates: [] }
    state.accountsData = accRes || { services: [], accounts: [], live: {} }
    state.recycleItems = Array.isArray(recRes?.items) ? recRes.items : []
    state.commonGlobalText = formatSnippetText(commonRes?.global)
    state.rectifier = rectRes || {
      enabled: true,
      fixThinkingSignature: true,
      mergeSystemMessages: true,
      detectFake200Error: true,
      normalizeRoleAlternation: true,
      stripImages: false,
      streamIdleTimeoutSecs: 90,
    }
    state.pricing = priceRes || { rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } }
    // 首次新增第一条线路时自动预勾选已安装工具，避免用户建完忘记切换应用
    if (
      state.editing
      && !state.editing.id
      && !state.editing._targetsTouched
      && state.providers.length === 0
      && (!state.editing._applyTargetApps || state.editing._applyTargetApps.length === 0)
    ) {
      state.editing._applyTargetApps = defaultTargetAppsForNewProvider(state)
    }
    renderBody(page, state)
  } catch (err) {
    if (reqSeq !== state.loadSeq || !page.isConnected) return
    const el = page.querySelector('#sw-router-body')
    const activeNode = getActiveSwitchNode()
    if (el) {
      el.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          ${renderRemoteNodeBar(activeNode)}
          <div class="sw-empty">
            <div>${esc(activeNode.id !== 'local'
              ? t('sw.remoteNodeLoadFailed', { error: err?.message || String(err) })
              : (err?.message || String(err)))}</div>
            <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;flex-wrap:wrap">
              ${activeNode.id !== 'local' ? `<button type="button" class="btn btn-primary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button>` : ''}
            </div>
          </div>
        </div>
      `
    }
  }
}

function renderHealthBadge(p, probe, streamRes) {
  if (streamRes) {
    return streamRes.ok
      ? `<span class="sw-pill is-ok sw-mono" title="${esc(`${streamRes.modelId || ''} · ${streamRes.totalMs || 0}ms`)}">HTTP ${streamRes.statusCode || 200} · ${streamRes.ttfbMs || 0}ms</span>`
      : `<span class="sw-pill is-err sw-mono" title="${esc(streamRes.error)}">HTTP ${streamRes.statusCode || 'ERR'}</span>`
  }
  if (probe) {
    return probe.ok
      ? `<span class="sw-pill is-ok sw-mono">${probe.latencyMs}ms</span>`
      : `<span class="sw-pill is-err" title="${esc(probe.error)}">${esc(probe.error || 'ERR')}</span>`
  }
  const h = p.health || {}
  if (h.state === 'open') return `<span class="sw-pill is-err">${esc(t('sw.healthCooldown', { sec: h.cooldownRemainingSecs || 0 }))}</span>`
  if (h.state === 'half_open') return `<span class="sw-pill is-warn">${esc(t('sw.healthProbing'))}</span>`
  return `<span class="sw-pill is-ok">${esc(t('sw.healthReady'))}</span>`
}

function renderOfficialHero() {
  const account = getPlatformAccount()
  const bound = account?.phase === 'bound'
  const rawMicro = account?.wallet?.summary?.available_micro_cny ?? account?.wallet?.available_micro_cny
  const balanceText = bound && rawMicro !== undefined && rawMicro !== null
    ? t('sw.officialBalanceLabel', { credits: `${formatCredits(rawMicro)} ${t('platform.credits')}` })
    : ''
  const eligibleModels = Array.isArray(account?.member?.eligible_model_ids)
    ? account.member.eligible_model_ids
    : (Array.isArray(account?.models) ? account.models : [])
  const modelCount = eligibleModels.length

  return `
    <div class="sw-official-hero">
      <div style="display:flex;align-items:center;gap:14px;min-width:240px;flex:1">
        ${renderOfficialBrandIcon(38)}
        <div style="min-width:0;flex:1">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong style="font-size:15px">${esc(t('sw.providerOfficialName'))}</strong>
            <span class="sw-pill is-router">${esc(t('sw.officialBuiltInBadge'))}</span>
            ${bound ? `<span class="sw-pill is-ok">${esc(account.member?.email_masked || t('sw.officialBoundBadge'))}</span>` : ''}
            ${balanceText ? `<span class="sw-pill sw-mono">${esc(balanceText)}</span>` : ''}
            ${modelCount ? `<span class="sw-pill">${esc(t('sw.officialModelsCount', { count: modelCount }))}</span>` : ''}
          </div>
          <div style="font-size:12.5px;color:var(--text-secondary);margin-top:5px;line-height:1.5">
            ${esc(bound ? t('sw.officialHeroBoundDesc') : t('sw.officialHeroGuestDesc'))}
          </div>
        </div>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-primary btn-sm" id="btn-open-account">${esc(bound ? t('sw.manageOfficialAccount') : t('sw.loginAndBindOfficial'))}</button>
      </div>
    </div>
  `
}

function syncEditorInputsFromDom(page, state) {
  const draft = state.editing
  const editor = page.querySelector('#sw-provider-editor')
  if (!draft || !editor) return

  const prevModelsById = new Map(
    (draft.models || []).map(m => {
      const obj = typeof m === 'string' ? { id: m } : { ...m }
      return [obj.id, obj]
    })
  )

  const nameEl = editor.querySelector('#ed-name')
  if (nameEl) draft.name = nameEl.value
  const protoEl = editor.querySelector('#ed-proto')
  if (protoEl) draft.protocol = protoEl.value
  const urlEl = editor.querySelector('#ed-url')
  if (urlEl) draft.baseUrl = urlEl.value
  const keyEl = editor.querySelector('#ed-key')
  if (keyEl) draft._typedKey = keyEl.value
  const defEl = editor.querySelector('#ed-default-model')
  if (defEl) draft.defaultModel = defEl.value
  const multEl = editor.querySelector('#ed-cost-multiplier')
  if (multEl) {
    const parsed = parseFloat(multEl.value)
    if (Number.isFinite(parsed)) draft.costMultiplier = parsed
  }
  const enabledEl = editor.querySelector('#ed-enabled')
  if (enabledEl) draft.enabled = Boolean(enabledEl.checked)

  const pasteEl = editor.querySelector('#ed-smart-paste')
  if (pasteEl) draft._smartPasteRaw = pasteEl.value

  const modelsEl = editor.querySelector('#ed-models')
  if (modelsEl) {
    const seen = new Set()
    const nextModels = []
    for (const rawLine of modelsEl.value.split(/\r?\n/)) {
      const id = rawLine.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      nextModels.push({ ...(prevModelsById.get(id) || {}), id })
    }
    draft.models = nextModels
  }

  const advEl = editor.querySelector('#ed-advanced-details')
  if (advEl) draft._advancedOpen = advEl.open

  const prevEps = Array.isArray(draft.providerConfig?.endpoints) ? draft.providerConfig.endpoints : []
  const prevEpLabel = new Map(prevEps.map(ep => [typeof ep === 'string' ? ep : ep.url, typeof ep === 'string' ? '' : (ep.label || '')]))
  const epEl = editor.querySelector('#ed-endpoints')
  const endpoints = epEl
    ? epEl.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map((url, idx) => ({
        url,
        label: prevEpLabel.get(url) || `Mirror ${idx + 1}`,
      }))
    : prevEps

  const prevBal = draft.providerConfig?.balanceConfig || {}
  const balTplEl = editor.querySelector('#ed-bal-tpl')
  const balUrlEl = editor.querySelector('#ed-bal-url')
  const balAuthEl = editor.querySelector('#ed-bal-auth')
  const balPathEl = editor.querySelector('#ed-bal-path')
  const balTotalEl = editor.querySelector('#ed-bal-total')
  const balUsedEl = editor.querySelector('#ed-bal-used')
  const balCurrEl = editor.querySelector('#ed-bal-currency')
  const balHeadersEl = editor.querySelector('#ed-bal-headers')

  const balanceConfig = {
    ...prevBal,
    templateId: balTplEl ? balTplEl.value : (prevBal.templateId || ''),
    customUrl: balUrlEl ? balUrlEl.value.trim() : (prevBal.customUrl || ''),
    authMode: balAuthEl ? balAuthEl.value : (prevBal.authMode || 'bearer'),
    balancePath: balPathEl ? balPathEl.value.trim() : (prevBal.balancePath || ''),
    totalPath: balTotalEl ? balTotalEl.value.trim() : (prevBal.totalPath || ''),
    usedPath: balUsedEl ? balUsedEl.value.trim() : (prevBal.usedPath || ''),
    currency: balCurrEl ? balCurrEl.value : (prevBal.currency || 'USD'),
  }
  if (balHeadersEl) {
    balanceConfig.headers = parseKvLines(balHeadersEl.value)
  }

  draft.providerConfig = {
    ...(draft.providerConfig || {}),
    endpoints,
    balanceConfig,
  }
}

function syncRoutingInputsFromDom(page, state) {
  const curApp = state.apps.find(a => a.id === state.selectedAppId)
  if (!curApp) return
  if (!curApp.binding) curApp.binding = { appId: curApp.id, failoverChain: [] }
  const primaryEl = page.querySelector('#fo-primary')
  if (primaryEl) curApp.binding.activeProviderId = primaryEl.value
  const hEl = page.querySelector('#fo-tier-haiku')
  const sEl = page.querySelector('#fo-tier-sonnet')
  const oEl = page.querySelector('#fo-tier-opus')
  if (hEl || sEl || oEl) {
    const tiers = {}
    if (hEl?.value.trim()) tiers.haiku = hEl.value.trim()
    if (sEl?.value.trim()) tiers.sonnet = sEl.value.trim()
    if (oEl?.value.trim()) tiers.opus = oEl.value.trim()
    curApp.binding.tierModels = tiers
  }
  const enEl = page.querySelector('#fo-enabled')
  if (enEl) curApp.binding.failoverEnabled = Boolean(enEl.checked)
  const offEl = page.querySelector('#fo-official')
  if (offEl) curApp.binding.officialFallback = Boolean(offEl.checked)
}

function renderEditor(draft, state) {
  const modelText = (draft.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean).join('\n')
  const protoTemplates = state.presetsDoc?.presets || []
  const balTemplates = state.presetsDoc?.balanceTemplates || []
  const endpoints = Array.isArray(draft.providerConfig?.endpoints) ? draft.providerConfig.endpoints : []
  const endpointsText = endpoints.map(e => (typeof e === 'string' ? e : e.url)).filter(Boolean).join('\n')
  const balCfg = draft.providerConfig?.balanceConfig || {}
  const activeTpl = protoTemplates.find(tpl => tpl.id === draft.presetKey) || protoTemplates[0]
  const isCustomJsonPath = balCfg.templateId === 'custom-jsonpath'
  const showAdvanced = Boolean(
    draft._advancedOpen || endpointsText || balCfg.customUrl || isCustomJsonPath || state.speedResults
  )
  const streamRes = draft.id ? state.streamCheckMap.get(draft.id) : null
  const streamBusy = Boolean(draft.id && state.streamCheckingId === draft.id)
  const targetSet = new Set(Array.isArray(draft._applyTargetApps) ? draft._applyTargetApps : [])
  const providerApps = state.apps.filter(a => (a.installed || a.configExists) && Boolean(a.capabilities?.provider))
  const detectCandidates = Array.isArray(state.detectResult?.candidates) ? state.detectResult.candidates : []

  return `
    <div class="sw-panel" id="sw-provider-editor">
      <div class="sw-panel-head">
        <div>
          <span class="sw-panel-title">${esc(draft.id ? t('sw.editorTitleEdit') : t('sw.editorTitleNew'))}</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            ${esc(t('sw.editorSubtitle'))}
          </div>
        </div>
        <div class="sw-head-actions">
          ${draft.id ? `
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-stream-check" ${streamBusy ? 'disabled' : ''}>
              ${esc(streamBusy ? t('sw.streamCheckingBtn') : t('sw.streamCheckBtn'))}
            </button>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm" id="btn-editor-cancel">${esc(t('common.cancel'))}</button>
        </div>
      </div>

      ${streamRes ? `
        <div style="margin-bottom:12px;padding:8px 12px;border-radius:8px;background:${streamRes.ok ? 'var(--success-muted)' : 'var(--error-muted)'};color:${streamRes.ok ? 'var(--success)' : 'var(--error)'};font-size:12px">
          ${streamRes.ok
            ? esc(t('sw.streamCheckOk', { status: streamRes.statusCode || 200, ttfb: streamRes.ttfbMs || 0 }))
            : esc(t('sw.streamCheckFail', { error: streamRes.error || `HTTP ${streamRes.statusCode || 'ERR'}` }))}
          ${streamRes.preview ? ` · <span class="sw-mono">${esc(String(streamRes.preview).slice(0, 100))}</span>` : ''}
        </div>
      ` : ''}

      ${(() => {
        const smartPasteInner = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <strong style="font-size:12px">${esc(t('sw.smartPasteTitle'))}</strong>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-smart-parse" style="height:26px;font-size:11.5px">${esc(t('sw.smartPasteBtn'))}</button>
          </div>
          <textarea class="sw-textarea" id="ed-smart-paste" style="min-height:54px;font-size:11.5px"
            placeholder="${esc(t('sw.smartPastePlaceholder'))}">${esc(draft._smartPasteRaw || '')}</textarea>
        `
        if (!draft.id) {
          return `<div class="sw-smart-paste" style="margin-bottom:14px">${smartPasteInner}</div>`
        }
        return `
          <details class="sw-smart-paste" style="margin-bottom:14px" ${draft._smartPasteRaw ? 'open' : ''}>
            <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--text-secondary);user-select:none">
              ${esc(t('sw.smartPasteTitle'))}
            </summary>
            <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">${smartPasteInner}</div>
          </details>
        `
      })()}

      ${protoTemplates.length ? `
        <div style="margin-bottom:14px">
          <label class="sw-field-label">${esc(t('sw.protoStepLabel'))}</label>
          <div class="sw-proto-grid">
            ${protoTemplates.map(pt => `
              <button type="button" class="sw-proto-card ${draft.presetKey === pt.id ? 'is-selected' : ''}" data-ed-proto-tpl="${esc(pt.id)}">
                <strong style="font-size:12.5px">${esc(pt.name)}</strong>
                <span class="sw-mono" style="font-size:10.5px;color:var(--text-tertiary)">${esc(pt.protocol)}</span>
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div class="sw-form-grid">
        <div>
          <label class="sw-field-label">${esc(t('sw.fieldProviderName'))}</label>
          <input class="sw-input" id="ed-name" value="${esc(draft.name || '')}" placeholder="${esc(t('sw.fieldProviderNamePh'))}">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.fieldProtocol'))}</label>
          <select class="sw-select" id="ed-proto">
            ${routerApiOptions(draft.protocol).map(a => `<option value="${esc(a.value)}" ${a.value === (draft.protocol || 'openai-completions') ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}
          </select>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;gap:6px">
            <label class="sw-field-label" style="margin:0">${esc(t('sw.fieldBaseUrl'))}</label>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-detect-proto" style="height:22px;padding:0 8px;font-size:11px" ${state.detectingProto ? 'disabled' : ''}>
              ${esc(state.detectingProto ? t('sw.detectingProtocolBtn') : t('sw.detectProtocolBtn'))}
            </button>
          </div>
          <input class="sw-input sw-mono" id="ed-url" value="${esc(draft.baseUrl || '')}" placeholder="${esc(activeTpl?.placeholderUrl || 'https://your-api.example.com/v1')}">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.fieldApiKey'))}</label>
          <input class="sw-input sw-mono" type="password" id="ed-key" value="${esc(draft._typedKey || '')}" placeholder="${esc(draft.apiKeySaved ? t('sw.fieldApiKeySavedPh', { mask: draft.apiKeyMask }) : t('sw.fieldApiKeyNewPh'))}">
        </div>
        ${detectCandidates.length ? `
          <div class="wide">
            <div class="sw-chip-row">
              ${detectCandidates.map(c => `
                <span class="sw-pill sw-mono ${c.ok ? 'is-ok' : 'is-err'}" title="${esc(c.detail || '')}">
                  ${esc(c.protocol)} · ${c.statusCode || 'ERR'}${c.latencyMs ? ` · ${c.latencyMs}ms` : ''}
                </span>
              `).join('')}
            </div>
          </div>
        ` : ''}
        <div>
          <label class="sw-field-label">${esc(t('sw.fieldModel'))}</label>
          <div id="ed-default-model-host"></div>
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.fieldCostMultiplier'))}</label>
          <input class="sw-input sw-mono" type="number" step="0.05" min="0" max="1000" id="ed-cost-multiplier" value="${esc(draft.costMultiplier ?? 1.0)}" title="${esc(t('sw.fieldCostMultiplierHint'))}" placeholder="1.0">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.fieldBalanceTpl'))}</label>
          <select class="sw-select" id="ed-bal-tpl">
            <option value="">${esc(t('sw.balanceTplNone'))}</option>
            ${balTemplates.map(bt => `<option value="${esc(bt.id)}" ${bt.id === balCfg.templateId ? 'selected' : ''}>${esc(bt.name)}</option>`).join('')}
          </select>
        </div>
        <div style="display:flex;align-items:flex-end;padding-bottom:6px">
          <label style="display:inline-flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="ed-enabled" ${draft.enabled !== false ? 'checked' : ''}>
            <span>${esc(t('sw.fieldProviderEnabled'))}</span>
          </label>
        </div>
        <div class="wide">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
            <label class="sw-field-label" style="margin:0">${esc(t('sw.fieldModelsList'))}</label>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-fetch">${esc(t('sw.fetchModelsBtn'))}</button>
          </div>
          <textarea class="sw-textarea" id="ed-models" placeholder="${esc(t('sw.modelsListPh'))}">${esc(modelText)}</textarea>
        </div>
        <div class="wide">
          <details id="ed-advanced-details" ${showAdvanced ? 'open' : ''}>
            <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--text-secondary);user-select:none">
              ${esc(t('sw.advancedSectionTitle'))}
            </summary>
            <div class="sw-form-grid" style="margin-top:10px">
              <div class="wide">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                  <label class="sw-field-label" style="margin:0">${esc(t('sw.endpointsLabel'))}</label>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-speedtest">${esc(t('sw.speedtestBtn'))}</button>
                </div>
                <textarea class="sw-textarea" id="ed-endpoints" style="min-height:60px" placeholder="https://mirror-1.example.com/v1&#10;https://mirror-2.example.com/v1">${esc(endpointsText)}</textarea>
                ${state.speedResults ? `
                  <div class="sw-chip-row" style="margin-top:6px">
                    ${state.speedResults.map(r => `
                      <span class="sw-pill sw-mono ${r.ok ? 'is-ok' : (r.reachable ? 'is-warn' : 'is-err')}">
                        ${esc(r.url)} · ${r.reachable ? `${r.latencyMs}ms (HTTP ${r.status})` : esc(r.error || t('sw.unreachable'))}
                      </span>
                    `).join('')}
                  </div>
                ` : ''}
              </div>
              <div>
                <label class="sw-field-label">${esc(t('sw.balanceCustomUrlLabel'))}</label>
                <input class="sw-input sw-mono" id="ed-bal-url" value="${esc(balCfg.customUrl || '')}" placeholder="${esc(t('sw.balanceCustomUrlPh'))}">
              </div>
              <div>
                <label class="sw-field-label">${esc(t('sw.balanceAuthModeLabel'))}</label>
                <select class="sw-select" id="ed-bal-auth">
                  <option value="bearer" ${(balCfg.authMode || 'bearer') === 'bearer' ? 'selected' : ''}>Authorization: Bearer</option>
                  <option value="x-api-key" ${balCfg.authMode === 'x-api-key' ? 'selected' : ''}>x-api-key</option>
                </select>
              </div>
              ${isCustomJsonPath || balCfg.balancePath || balCfg.totalPath || balCfg.usedPath ? `
                <div>
                  <label class="sw-field-label">${esc(t('sw.balancePathLabel'))}</label>
                  <input class="sw-input sw-mono" id="ed-bal-path" value="${esc(balCfg.balancePath || '')}" placeholder="data.balance">
                </div>
                <div>
                  <label class="sw-field-label">${esc(t('sw.balanceTotalPathLabel'))}</label>
                  <input class="sw-input sw-mono" id="ed-bal-total" value="${esc(balCfg.totalPath || '')}" placeholder="data.total_granted">
                </div>
                <div>
                  <label class="sw-field-label">${esc(t('sw.balanceUsedPathLabel'))}</label>
                  <input class="sw-input sw-mono" id="ed-bal-used" value="${esc(balCfg.usedPath || '')}" placeholder="data.total_used">
                </div>
                <div>
                  <label class="sw-field-label">${esc(t('sw.balanceCurrencyLabel'))}</label>
                  <select class="sw-select" id="ed-bal-currency">
                    <option value="USD" ${(balCfg.currency || 'USD') === 'USD' ? 'selected' : ''}>USD ($)</option>
                    <option value="CNY" ${balCfg.currency === 'CNY' ? 'selected' : ''}>CNY (¥)</option>
                  </select>
                </div>
                <div class="wide">
                  <label class="sw-field-label">${esc(t('sw.mcpHeaders'))}</label>
                  <textarea class="sw-textarea" id="ed-bal-headers" style="min-height:54px" placeholder="X-Custom-Header=value">${esc(formatKvLines(balCfg.headers))}</textarea>
                </div>
              ` : ''}
            </div>
          </details>
        </div>
      </div>

      ${providerApps.length ? `
        <div style="margin-top:14px">
          <label class="sw-field-label">${esc(t('sw.editorApplyTargetsLabel'))}</label>
          <div class="sw-target-chips">
            ${providerApps.map(a => {
              const checked = targetSet.has(a.id)
              return `
                <button type="button" class="sw-target-chip ${checked ? 'is-checked' : ''}" data-ed-target-app="${esc(a.id)}">
                  ${renderAppIcon(a.id, a.glyph, 16)}
                  <span>${esc(a.name)}</span>
                </button>
              `
            }).join('')}
          </div>
          <div style="font-size:11px;color:var(--text-tertiary);margin-top:5px">${esc(t('sw.editorApplyTargetsHint'))}</div>
        </div>
      ` : ''}

      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-editor-cancel-2">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-editor-save">${esc(targetSet.size > 0 ? t('sw.saveAndApplyBtn', { count: targetSet.size }) : t('sw.saveProviderBtn'))}</button>
      </div>
    </div>
  `
}

function renderProvidersTab(state) {
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      ${state.editing ? renderEditor(state.editing, state) : ''}
      <div data-sw-official-hero-slot>${renderOfficialHero()}</div>

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">${esc(t('sw.myProvidersTitle', { count: state.providers.length }))}</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              ${esc(t('sw.myProvidersDesc'))}
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-add-provider-inline">${esc(t('sw.addProviderInline'))}</button>
        </div>
        ${state.providers.length ? `
          <div class="sw-provider-grid">
            ${state.providers.map(p => {
              const disabled = p.enabled === false
              const mult = Number(p.costMultiplier)
              const checking = state.streamCheckingId === p.id
              return `
                <div class="sw-provider-card ${disabled ? 'is-disabled' : ''}">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                    <strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.name)}</strong>
                    <div style="display:flex;align-items:center;gap:5px;flex-shrink:0">
                      ${disabled ? `<span class="sw-pill is-warn">${esc(t('sw.disabledLabel'))}</span>` : ''}
                      ${renderHealthBadge(p, state.probeMap.get(p.id), state.streamCheckMap.get(p.id))}
                    </div>
                  </div>
                  <div class="sw-provider-url" title="${esc(p.baseUrl)}">${esc(p.baseUrl)}</div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <span class="sw-pill sw-mono">${esc(p.protocol)}</span>
                    <span class="sw-pill sw-mono">${esc(p.apiKeySaved ? p.apiKeyMask : '—')}</span>
                    <span class="sw-pill">${esc(t('sw.modelsCountBadge', { count: (p.models || []).length }))}</span>
                    ${Number.isFinite(mult) && mult !== 1 ? `<span class="sw-pill is-router sw-mono">${mult}x</span>` : ''}
                    ${p.providerConfig?.balanceSnapshot?.summary ? `<span class="sw-pill is-ok sw-mono" title="${esc(p.providerConfig.balanceSnapshot.checkedAt || '')}">${esc(p.providerConfig.balanceSnapshot.summary)}</span>` : ''}
                    ${Array.isArray(p.providerConfig?.endpoints) && p.providerConfig.endpoints.length ? `<span class="sw-pill">${esc(t('sw.endpointsCountBadge', { count: p.providerConfig.endpoints.length + 1 }))}</span>` : ''}
                  </div>
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px;padding-top:8px;border-top:1px solid var(--border-secondary)">
                    <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary)">${esc(p.defaultModel || p.id)}</span>
                    <div style="display:flex;gap:4px;flex-wrap:wrap">
                      <button type="button" class="btn btn-secondary btn-sm" data-stream-check="${esc(p.id)}" ${checking ? 'disabled' : ''}>${esc(checking ? t('sw.streamCheckingBtn') : t('sw.streamCheckBtn'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-bal-prov="${esc(p.id)}">${esc(t('sw.queryBalanceBtn'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-toggle-prov="${esc(p.id)}">${esc(disabled ? t('sw.enableBtn') : t('sw.disableBtn'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-clone-prov="${esc(p.id)}">${esc(t('sw.cloneBtn'))}</button>
                      <button type="button" class="btn btn-secondary btn-sm" data-edit-prov="${esc(p.id)}">${esc(t('common.edit'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-del-prov="${esc(p.id)}" style="color:var(--error)">${esc(t('common.delete'))}</button>
                    </div>
                  </div>
                </div>
              `
            }).join('')}
          </div>
        ` : `
          <div class="sw-empty">
            <div style="font-weight:600;color:var(--text-primary);margin-bottom:4px">${esc(t('sw.zeroProviderTitle'))}</div>
            <div>${esc(t('sw.zeroProviderDesc'))}</div>
            <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:14px">
              <button type="button" class="btn btn-primary btn-sm" id="btn-zero-smart-paste">${esc(t('sw.zeroSmartPasteCta'))}</button>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-add-provider-empty">${esc(t('sw.zeroAddProviderCta'))}</button>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-zero-official">${esc(t('sw.zeroOfficialCta'))}</button>
            </div>
          </div>
        `}
      </div>
    </div>
  `
}

function resolveProviderName(pid, providers) {
  if (pid === 'clawpanel-official') return t('sw.providerOfficialName')
  return providers.find(p => p.id === pid)?.name || pid
}

function resolveProviderProto(pid, providers) {
  if (pid === 'clawpanel-official') return 'official'
  return providers.find(p => p.id === pid)?.protocol || ''
}

function renderRoutingTab(state) {
  const r = state.router || {}
  const running = Boolean(r.running)
  const routableApps = state.apps.filter(a => a.capabilities?.provider !== false)
  const curApp = routableApps.find(a => a.id === state.selectedAppId) || routableApps[0]
  const curBinding = curApp?.binding || {}
  const curTiers = curBinding.tierModels || {}
  const chainList = Array.isArray(curBinding.failoverChain) ? curBinding.failoverChain : []
  const chainSet = new Set(chainList)
  const availableBackupChoices = [
    { id: 'clawpanel-official', name: t('sw.providerOfficialName'), protocol: 'official' },
    ...state.providers.filter(p => p.enabled !== false),
  ].filter(p => !chainSet.has(p.id) && p.id !== curBinding.activeProviderId)

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel">
        <div class="sw-panel-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="sw-status-dot ${running ? 'is-on' : ''}"></span>
            <span class="sw-panel-title">${esc(t('sw.routerEngineTitle'))}</span>
            <span class="sw-pill sw-mono">${esc(r.baseUrl || 'http://127.0.0.1:18799')}</span>
            <span class="sw-pill">Anthropic ↔ OpenAI ↔ Responses ↔ Gemini</span>
          </div>
          <div class="sw-head-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-rctrl="${running ? 'restart' : 'start'}">${esc(running ? t('sw.routerRestart') : t('sw.routerStart'))}</button>
            ${running ? `<button type="button" class="btn btn-ghost btn-sm" data-rctrl="stop">${esc(t('sw.routerStop'))}</button>` : ''}
          </div>
        </div>
        <div class="sw-grid-auto-160">
          <div>
            <label class="sw-field-label">${esc(t('sw.rtPortLabel'))}</label>
            <input class="sw-input sw-mono" type="number" id="rt-port" value="${esc(r.configuredPort || r.port || 18799)}" min="1024" max="65535">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.routerThreshold'))}</label>
            <input class="sw-input sw-mono" type="number" id="rt-threshold" value="${esc(r.failoverThreshold || 3)}" min="1" max="20">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.routerCooldown'))}</label>
            <input class="sw-input sw-mono" type="number" id="rt-cooldown" value="${esc(r.cooldownSecs || 30)}" min="5" max="600">
          </div>
          <div style="display:flex;align-items:flex-end">
            <button type="button" class="btn btn-primary btn-sm" id="btn-rt-save" style="width:100%">${esc(t('sw.routerSaveApply'))}</button>
          </div>
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;margin-top:12px;font-size:12.5px;color:var(--text-secondary);cursor:pointer">
          <input type="checkbox" id="rt-autostart" ${r.autoStart !== false ? 'checked' : ''}>
          ${esc(t('sw.routerAutoStart'))}
        </label>
      </div>

      ${curApp ? `
        <div class="sw-panel">
          <div class="sw-panel-head">
            <span class="sw-panel-title">${esc(t('sw.failoverTitle'))}</span>
            <select class="sw-select" id="fo-app-select" style="width:210px">
              ${routableApps.map(a => `<option value="${esc(a.id)}" data-icon-app="${esc(a.id)}" ${a.id === curApp.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
            </select>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">${esc(t('sw.foPrimaryLabel'))}</label>
              <select class="sw-select" id="fo-primary">
                <option value="">${esc(t('sw.foUnboundOpt'))}</option>
                <option value="clawpanel-official" data-icon-app="clawpanel-official" ${curBinding.activeProviderId === 'clawpanel-official' ? 'selected' : ''}>${esc(t('sw.providerOfficialName'))} (claw.qt.cool)</option>
                ${state.providers.map(p => `<option value="${esc(p.id)}" ${p.id === curBinding.activeProviderId ? 'selected' : ''}>${esc(p.name)}${p.enabled === false ? ` (${t('sw.disabledLabel')})` : ''}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.tierHaiku'))}</label>
              <input class="sw-input sw-mono" id="fo-tier-haiku" value="${esc(curTiers.haiku || '')}" placeholder="claude-haiku-4-5">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.tierSonnet'))}</label>
              <input class="sw-input sw-mono" id="fo-tier-sonnet" value="${esc(curTiers.sonnet || '')}" placeholder="claude-sonnet-4-5">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.tierOpus'))}</label>
              <input class="sw-input sw-mono" id="fo-tier-opus" value="${esc(curTiers.opus || '')}" placeholder="claude-opus-4-1">
            </div>

            <div class="wide">
              <label class="sw-field-label">${esc(t('sw.foChainVisualLabel'))}</label>
              ${chainList.length ? `
                <div class="sw-fo-list">
                  ${chainList.map((pid, idx) => `
                    <div class="sw-fo-item">
                      <div class="sw-fo-item-main">
                        <span class="sw-pill is-router sw-mono">#${idx + 1}</span>
                        <strong style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(resolveProviderName(pid, state.providers))}</strong>
                        ${resolveProviderProto(pid, state.providers) ? `<span class="sw-pill sw-mono">${esc(resolveProviderProto(pid, state.providers))}</span>` : ''}
                      </div>
                      <div class="sw-fo-actions">
                        <button type="button" class="btn btn-ghost btn-sm" data-fo-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="${esc(t('sw.moveUp'))}">↑</button>
                        <button type="button" class="btn btn-ghost btn-sm" data-fo-down="${idx}" ${idx === chainList.length - 1 ? 'disabled' : ''} title="${esc(t('sw.moveDown'))}">↓</button>
                        <button type="button" class="btn btn-ghost btn-sm" data-fo-remove="${idx}" style="color:var(--error)" title="${esc(t('sw.removeBtn'))}">✕</button>
                      </div>
                    </div>
                  `).join('')}
                </div>
              ` : `
                <div style="padding:10px 12px;border:1px dashed var(--sw-border);border-radius:8px;font-size:12px;color:var(--text-tertiary)">
                  ${esc(t('sw.foChainEmpty'))}
                </div>
              `}
              ${availableBackupChoices.length ? `
                <div style="margin-top:8px">
                  <div style="font-size:11px;color:var(--text-tertiary);margin-bottom:5px">${esc(t('sw.foChainPickLabel'))}</div>
                  <div class="sw-chip-row">
                    ${availableBackupChoices.map(p => `
                      <button type="button" class="sw-chip-toggle" data-fo-add="${esc(p.id)}">
                        <span>+ ${esc(p.name)}</span>
                      </button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}
            </div>

            <div class="wide" style="display:flex;flex-direction:column;gap:8px">
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                <input type="checkbox" id="fo-enabled" ${curBinding.failoverEnabled !== false ? 'checked' : ''}>
                <span>${esc(t('sw.foAutoSwitchLabel'))}</span>
              </label>
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                <input type="checkbox" id="fo-official" ${curBinding.officialFallback ? 'checked' : ''}>
                <span>${esc(t('sw.foOfficialFallbackLabel'))}</span>
              </label>
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:12px">
            <button type="button" class="btn btn-primary btn-sm" id="btn-fo-save">${esc(t('sw.saveRouting'))}</button>
          </div>
        </div>
      ` : ''}

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">${esc(t('sw.rectTitle'))}</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              ${esc(t('sw.rectDesc'))}
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-rect-save">${esc(t('sw.rectSaveBtn'))}</button>
        </div>
        <div class="sw-grid-auto-230">
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-enabled" ${state.rectifier?.enabled !== false ? 'checked' : ''}>
            <strong>${esc(t('sw.rectMaster'))}</strong>
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-thinking" ${state.rectifier?.fixThinkingSignature !== false ? 'checked' : ''}>
            <span>${esc(t('sw.rectThinking'))}</span>
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-system" ${state.rectifier?.mergeSystemMessages !== false ? 'checked' : ''}>
            <span>${esc(t('sw.rectSystem'))}</span>
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-fake200" ${state.rectifier?.detectFake200Error !== false ? 'checked' : ''}>
            <span>${esc(t('sw.rectFake200'))}</span>
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-role" ${state.rectifier?.normalizeRoleAlternation !== false ? 'checked' : ''}>
            <span>${esc(t('sw.rectRole'))}</span>
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-strip-images" ${state.rectifier?.stripImages ? 'checked' : ''}>
            <span>${esc(t('sw.rectStripImages'))}</span>
          </label>
          <div>
            <label class="sw-field-label">${esc(t('sw.rectIdleTimeout'))}</label>
            <input class="sw-input sw-mono" type="number" id="rect-idle" value="${esc(state.rectifier?.streamIdleTimeoutSecs || 90)}" min="10" max="600">
          </div>
        </div>
      </div>

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">${esc(t('sw.globalCommonTitle'))}</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              ${esc(t('sw.globalCommonDesc'))}
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-rt-common-save">${esc(t('sw.drawerCommonSaveBtn'))}</button>
        </div>
        <textarea class="sw-textarea sw-mono" id="rt-common-snippet" style="min-height:90px" placeholder='{"env": {}}'>${esc(state.commonGlobalText || '')}</textarea>
      </div>
    </div>
  `
}

function renderBillingTab(state) {
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">${esc(t('sw.pricingTitle'))}</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              ${esc(t('sw.pricingDesc'))}
            </div>
          </div>
          <div class="sw-head-actions">
            <select class="sw-select" id="pr-currency" style="width:110px">
              <option value="USD" ${(state.pricing?.prefs?.currency || 'USD') === 'USD' ? 'selected' : ''}>USD ($)</option>
              <option value="CNY" ${state.pricing?.prefs?.currency === 'CNY' ? 'selected' : ''}>CNY (¥)</option>
            </select>
            <input class="sw-input sw-mono" id="pr-cny-rate" type="number" step="0.05" style="width:90px" value="${esc(state.pricing?.prefs?.cnyRate || 7.25)}" title="USD -> CNY">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-pricing-prefs-save">${esc(t('sw.pricingSaveCurrency'))}</button>
          </div>
        </div>
        <div class="sw-grid-pricing">
          <div>
            <label class="sw-field-label">${esc(t('sw.pricingPatternLabel'))}</label>
            <input class="sw-input sw-mono" id="pr-pat" placeholder="${esc(t('sw.pricingPatternPh'))}">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.pricingInputLabel'))}</label>
            <input class="sw-input sw-mono" id="pr-in" type="number" step="0.01" value="1.0">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.pricingOutputLabel'))}</label>
            <input class="sw-input sw-mono" id="pr-out" type="number" step="0.01" value="3.0">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.pricingCacheReadLabel'))}</label>
            <input class="sw-input sw-mono" id="pr-cr" type="number" step="0.01" value="0.1">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.pricingCacheWriteLabel'))}</label>
            <input class="sw-input sw-mono" id="pr-cw" type="number" step="0.01" value="1.0">
          </div>
          <div style="display:flex;align-items:flex-end">
            <button type="button" class="btn btn-primary btn-sm" id="btn-pricing-add">${esc(t('sw.pricingAddBtn'))}</button>
          </div>
        </div>
        ${(state.pricing?.rules || []).length ? `
          <div class="sw-chip-row" style="margin-top:10px">
            ${state.pricing.rules.map(rule => `
              <span class="sw-pill sw-mono">
                ${esc(rule.modelPattern)}: $${rule.inputPerMtok}/$${rule.outputPerMtok} (cache $${rule.cacheReadPerMtok})
                <button type="button" style="border:none;background:none;color:var(--error);cursor:pointer;padding:0 2px" data-pricing-del="${esc(rule.modelPattern)}">✕</button>
              </span>
            `).join('')}
          </div>
        ` : ''}
      </div>

      </div>
    </div>
  `
}

function formatAccountQuotaSummary(quota) {
  if (!quota || typeof quota !== 'object') return ''
  const explicit = String(quota.summary || '').trim()
  if (explicit) return explicit
  const parts = []
  if (quota.plan) parts.push(String(quota.plan).trim())
  if (quota.statusLabel) parts.push(String(quota.statusLabel).trim())
  if (Number.isFinite(Number(quota.balance))) {
    parts.push(`${Number(quota.balance).toFixed(2)} ${quota.currency || 'USD'}`)
  } else if (Number.isFinite(Number(quota.credits))) {
    parts.push(`${Number(quota.credits)} credits`)
  }
  if (Number.isFinite(Number(quota.usedPercent))) {
    parts.push(`${Number(quota.usedPercent)}% used`)
  }
  return parts.join(' · ')
}

function renderAccountsTab(state) {
  const allAccounts = Array.isArray(state.accountsData?.accounts) ? state.accountsData.accounts : []
  const tierQ = String(state.accFilterTier || '').trim().toLowerCase()
  const filteredAccounts = allAccounts.filter(acc => {
    if (state.accFilterService !== 'all' && acc.service !== state.accFilterService) return false
    if (tierQ) {
      const hay = `${acc.planTier || ''} ${(acc.tags || []).join(' ')} ${acc.label || ''} ${acc.handle || ''}`.toLowerCase()
      if (!hay.includes(tierQ)) return false
    }
    return true
  })
  const comparePair = state.accCompareIds
    .map(id => allAccounts.find(a => a.id === id))
    .filter(Boolean)

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">${esc(t('sw.tabAccountsCockpit'))}</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              ${esc(t('sw.accountsDesc'))}
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-acc-compare" ${comparePair.length === 2 ? '' : 'disabled'}>${esc(t('sw.accCompareBtn', { count: comparePair.length }))}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-acc-toggle-add">${esc(state.showAccountAdd ? t('sw.collapseBtn') : t('sw.accountsAddBtn'))}</button>
          </div>
        </div>
        <div class="sw-chip-row" style="margin-bottom:10px">
          ${(state.accountsData?.services || []).map(svc => {
            const live = state.accountsData?.live?.[svc.id] || {}
            const svcLabel = svc.label || svc.name || svc.id
            return `
              <span class="sw-pill ${live.exists ? 'is-ok' : ''}" style="display:inline-flex;align-items:center;gap:6px">
                <span>${esc(svc.name)}</span>
                ${live.exists ? `<button type="button" class="btn btn-ghost btn-sm" style="height:20px;padding:0 6px;font-size:11px" data-acc-capture="${esc(svc.id)}">${esc(t('sw.accountsCaptureBtn', { service: svcLabel }))}</button>` : `<span style="opacity:0.6">${esc(t('sw.accountsNotLoggedIn'))}</span>`}
              </span>
            `
          }).join('')}
        </div>
        <div class="sw-cockpit-toolbar">
          <div class="sw-tabs">
            <button type="button" class="sw-tab ${state.accFilterService === 'all' ? 'is-active' : ''}" data-acc-svc-filter="all">${esc(t('sw.accFilterAllSvc'))}</button>
            ${(state.accountsData?.services || []).map(svc => `
              <button type="button" class="sw-tab ${state.accFilterService === svc.id ? 'is-active' : ''}" data-acc-svc-filter="${esc(svc.id)}">${esc(svc.id)}</button>
            `).join('')}
          </div>
          <input class="sw-input" id="acc-filter-tier" style="max-width:230px" value="${esc(state.accFilterTier)}" placeholder="${esc(t('sw.accFilterTierPh'))}">
        </div>
        ${state.showAccountAdd ? `
          <div class="sw-form-grid" style="margin-bottom:10px">
            <div>
              <label class="sw-field-label">${esc(t('sw.accountsServiceLabel'))}</label>
              <select class="sw-select" id="acc-service">
                ${(state.accountsData?.services || []).map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.accountsLabelField'))}</label>
              <input class="sw-input" id="acc-label" placeholder="${esc(t('sw.accountsLabelPh'))}">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.accTierLabel'))}</label>
              <input class="sw-input" id="acc-plan-tier" placeholder="Pro / Team / Max">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.accTagsLabel'))}</label>
              <input class="sw-input" id="acc-tags" placeholder="work, primary">
            </div>
            <div class="wide">
              <label class="sw-field-label">${esc(t('sw.accountsTokenField'))}</label>
              <input class="sw-input sw-mono" type="password" id="acc-token" placeholder="${esc(t('sw.accountsTokenPh'))}">
            </div>
            <div class="wide" style="display:flex;justify-content:flex-end">
              <button type="button" class="btn btn-primary btn-sm" id="btn-acc-save">${esc(t('sw.accountsSaveBtn'))}</button>
            </div>
          </div>
        ` : ''}
        ${filteredAccounts.length ? `
          <div class="sw-catalog-list">
            ${filteredAccounts.map(acc => {
              const cmpChecked = state.accCompareIds.includes(acc.id)
              const editingMeta = state.accEditingMetaId === acc.id
              const quotaSummary = formatAccountQuotaSummary(acc.quota)
              return `
                <div class="sw-catalog-row" style="flex-direction:column;align-items:stretch;gap:8px">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
                    <div style="min-width:0;flex:1">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <input type="checkbox" data-acc-cmp="${esc(acc.id)}" ${cmpChecked ? 'checked' : ''} title="${esc(t('sw.accCompareBtn', { count: comparePair.length }))}">
                        <strong style="font-size:13px">${esc(acc.label)}</strong>
                        <span class="sw-pill">${esc(acc.service)}</span>
                        ${acc.pinned ? '<span class="sw-pill is-router">★</span>' : ''}
                        ${acc.planTier ? `<span class="sw-pill is-router">${esc(acc.planTier)}</span>` : ''}
                        ${acc.isActive ? `<span class="sw-pill is-ok">${esc(t('sw.accountsActiveBadge'))}</span>` : ''}
                        <span class="sw-pill sw-mono">${esc(acc.credentialMask || t('sw.accountsStoredBadge'))}</span>
                        ${(acc.tags || []).map(tag => `<span class="sw-pill">#${esc(tag)}</span>`).join('')}
                      </div>
                      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:4px">
                        ${acc.handle ? `<span class="sw-mono" style="font-size:11px;color:var(--text-tertiary)">${esc(acc.handle)}</span>` : ''}
                        ${quotaSummary ? `<span class="sw-pill is-ok" style="font-size:11px">${esc(quotaSummary)}</span>` : ''}
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap">
                      <button type="button" class="btn btn-secondary btn-sm" data-acc-pin="${esc(acc.id)}">${acc.pinned ? '★' : '☆'}</button>
                      <button type="button" class="btn btn-secondary btn-sm" data-acc-quota="${esc(acc.id)}">${esc(t('sw.accRefreshQuotaBtn'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-acc-meta-toggle="${esc(acc.id)}">${esc(t('common.edit'))}</button>
                      <button type="button" class="btn ${acc.isActive ? 'btn-secondary' : 'btn-primary'} btn-sm" data-acc-activate="${esc(acc.id)}">${esc(acc.isActive ? t('sw.accountsReapplyBtn') : t('sw.accountsSwitchBtn'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-acc-del="${esc(acc.id)}">${esc(t('common.delete'))}</button>
                    </div>
                  </div>
                  ${editingMeta ? `
                    <div class="sw-grid-3" style="padding-top:6px;border-top:1px solid var(--border-secondary)">
                      <input class="sw-input" id="acc-meta-tier-${esc(acc.id)}" value="${esc(acc.planTier || '')}" placeholder="${esc(t('sw.accTierLabel'))}">
                      <input class="sw-input" id="acc-meta-tags-${esc(acc.id)}" value="${esc((acc.tags || []).join(', '))}" placeholder="${esc(t('sw.accTagsLabel'))}">
                      <div style="display:flex;gap:6px;justify-content:flex-end">
                        <button type="button" class="btn btn-primary btn-sm" data-acc-meta-save="${esc(acc.id)}">${esc(t('sw.accMetaSaveBtn'))}</button>
                      </div>
                    </div>
                  ` : ''}
                </div>
              `
            }).join('')}
          </div>
        ` : `<div style="font-size:12px;color:var(--text-tertiary)">${esc(t('sw.accountsEmpty'))}</div>`}
        ${state.accShowCompare && comparePair.length === 2 ? `
          <div class="sw-panel-head" style="margin-top:12px">
            <span class="sw-panel-title">${esc(t('sw.accCompareTitle'))}</span>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-acc-compare-close">${esc(t('sw.accCompareClose'))}</button>
          </div>
          <div class="sw-cockpit-compare">
            ${comparePair.map(a => `
              <div class="sw-cockpit-compare-col">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong>${esc(a.label)}</strong>
                  <span class="sw-pill">${esc(a.service)}</span>
                  ${a.isActive ? `<span class="sw-pill is-ok">${esc(t('sw.accountsActiveBadge'))}</span>` : ''}
                </div>
                <div><strong>${esc(t('sw.accTierLabel'))}:</strong> ${esc(a.planTier || '—')}</div>
                <div><strong>${esc(t('sw.accCompareTagsLabel'))}:</strong> ${esc((a.tags || []).join(', ') || '—')}</div>
                <div class="sw-mono"><strong>${esc(t('sw.accCompareHandleLabel'))}:</strong> ${esc(a.handle || '—')}</div>
                <div class="sw-mono"><strong>${esc(t('sw.accCompareKeyLabel'))}:</strong> ${esc(a.credentialMask || '—')}</div>
                <div><strong>${esc(t('sw.accCompareQuotaLabel'))}:</strong> ${esc(formatAccountQuotaSummary(a.quota) || '—')}</div>
                <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary)">${esc(t('sw.accCompareUpdatedLabel'))}: ${esc(String(a.quotaUpdatedAt || a.updatedAt || '—').replace('T', ' ').replace(/\.\d+Z$/, 'Z'))}</div>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    </div>
  `
}

function renderRecycleTab(state) {
  const items = Array.isArray(state.recycleItems) ? state.recycleItems : []
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">${esc(t('sw.recycleTitle'))}</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              ${esc(t('sw.recycleDesc'))}
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-rec-purge-expired">${esc(t('sw.recyclePurgeExpiredBtn'))}</button>
        </div>
        ${items.length ? `
          <div class="sw-catalog-list">
            ${items.map(it => `
              <div class="sw-recycle-row">
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <span class="sw-pill">${esc(it.entityType)}</span>
                    <strong style="font-size:13px">${esc(it.label)}</strong>
                    <span class="sw-pill sw-mono">${esc(it.entityId)}</span>
                    <span class="sw-pill ${it.expired ? 'is-err' : 'is-warn'}">${esc(t('sw.recycleDaysLeft', { days: it.daysRemaining }))}</span>
                  </div>
                  <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:3px">
                    ${esc(String(it.deletedAt || '').replace('T', ' ').slice(0, 19))}
                  </div>
                </div>
                <div style="display:flex;gap:6px">
                  <button type="button" class="btn btn-primary btn-sm" data-rec-restore="${esc(it.id)}">${esc(t('sw.recycleRestoreBtn'))}</button>
                  <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-rec-purge="${esc(it.id)}">${esc(t('sw.recyclePurgeBtn'))}</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : `<div style="font-size:12px;color:var(--text-tertiary)">${esc(t('sw.recycleEmpty'))}</div>`}
      </div>
    </div>
  `
}

function renderBody(page, state) {
  state._editorModelPicker?.destroy?.()
  state._editorModelPicker = null
  page.querySelectorAll('[data-rt-tab]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.rtTab === state.tab)
    if (btn.dataset.rtTab === 'recycle') {
      btn.textContent = `${t('sw.tabRecycleBin')}${state.recycleItems?.length ? ` (${state.recycleItems.length})` : ''}`
    }
  })
  const badge = page.querySelector('#sw-rt-live-badge')
  if (badge && state.router) {
    badge.className = `sw-pill sw-mono ${state.router.running ? 'is-ok' : ''}`
    badge.textContent = state.router.running
      ? t('sw.routerBadgeRunning', { url: state.router.baseUrl })
      : t('sw.routerBadgeStopped', { port: state.router.port || 18799 })
  }
  const root = page.querySelector('#sw-router-body')
  if (!root) return
  const remoteBar = renderRemoteNodeBar(getActiveSwitchNode())
  let tabHtml = ''
  if (state.tab === 'routing') tabHtml = renderRoutingTab(state)
  else if (state.tab === 'accounts') tabHtml = renderAccountsTab(state)
  else if (state.tab === 'billing') tabHtml = renderBillingTab(state)
  else if (state.tab === 'recycle') tabHtml = renderRecycleTab(state)
  else tabHtml = renderProvidersTab(state)
  root.innerHTML = remoteBar
    ? `<div style="display:flex;flex-direction:column;gap:14px">${remoteBar}${tabHtml}</div>`
    : tabHtml

  if (state.tab === 'providers' && state.editing) {
    const modelHost = page.querySelector('#ed-default-model-host')
    if (modelHost) {
      state._editorModelPicker = mountModelPicker(modelHost, {
        id: 'ed-default-model',
        value: state.editing.defaultModel || '',
        models: state.editing.models || [],
        placeholder: t('sw.drawerModelPlaceholder'),
        onChange: val => { if (state.editing) state.editing.defaultModel = String(val || '').trim() },
        onInput: val => { if (state.editing) state.editing.defaultModel = String(val || '').trim() },
      })
    }
  }
  enhanceSwSelects(page)
  if (state.focusSmartPaste && state.tab === 'providers' && state.editing) {
    state.focusSmartPaste = false
    requestAnimationFrame(() => page.querySelector('#ed-smart-paste')?.focus())
  }
}

function bindEvents(page, state) {
  page.addEventListener('paste', e => {
    if (e.target.id !== 'ed-smart-paste' || !state.editing) return
    const clip = e.clipboardData?.getData('text') || ''
    setTimeout(() => {
      if (!page.isConnected || !state.editing) return
      syncEditorInputsFromDom(page, state)
      const raw = page.querySelector('#ed-smart-paste')?.value || clip
      const parsed = applySmartPasteToDraft(state.editing, raw, state.presetsDoc)
      if (!parsed) return
      renderBody(page, state)
      toast(t('sw.smartPasteSuccess', { protocol: parsed.protocol }), 'success')
    }, 0)
  })

  page.addEventListener('input', e => {
    if (e.target.id === 'acc-filter-tier') {
      state.accFilterTier = e.target.value
      const caret = e.target.selectionStart ?? e.target.value.length
      renderBody(page, state)
      const inp = page.querySelector('#acc-filter-tier')
      if (inp) {
        inp.focus()
        try { inp.setSelectionRange(caret, caret) } catch {}
      }
      return
    }
    if (e.target.id === 'ed-models' && state.editing) {
      syncEditorInputsFromDom(page, state)
      state._editorModelPicker?.setModels?.(state.editing.models || [])
    }
  })

  page.addEventListener('change', e => {
    if (e.target.id === 'fo-app-select') {
      state.selectedAppId = e.target.value
      renderBody(page, state)
      return
    }
    const cmpChk = e.target.closest('[data-acc-cmp]')
    if (cmpChk) {
      const aid = cmpChk.dataset.accCmp
      const list = state.accCompareIds.filter(id => id !== aid)
      if (cmpChk.checked) {
        if (list.length >= 2) list.shift()
        list.push(aid)
      }
      state.accCompareIds = list
      if (list.length < 2) state.accShowCompare = false
      renderBody(page, state)
      return
    }
    if (e.target.id === 'ed-bal-tpl' && state.editing) {
      syncEditorInputsFromDom(page, state)
      if (state.editing.providerConfig?.balanceConfig?.templateId === 'custom-jsonpath') {
        state.editing._advancedOpen = true
      }
      renderBody(page, state)
    }
  })

  page.addEventListener('click', async e => {
    const backLocalBtn = e.target.closest('#btn-node-back-local')
    if (backLocalBtn) {
      await withButtonLoading(backLocalBtn, async () => {
        setActiveSwitchNode('local')
        toast(t('sw.switchedBackLocal'), 'success')
        await loadAll(page, state)
      })
      return
    }

    const tabBtn = e.target.closest('[data-rt-tab]')
    if (tabBtn) {
      syncEditorInputsFromDom(page, state)
      syncRoutingInputsFromDom(page, state)
      state.tab = tabBtn.dataset.rtTab
      renderBody(page, state)
      return
    }

    if (e.target.closest('#btn-open-account') || e.target.closest('#btn-zero-official')) {
      navigate('/account')
      return
    }

    if (e.target.closest('#btn-rt-deeplink')) {
      const res = await showDeeplinkImportModal()
      if (res) await loadAll(page, state)
      return
    }

    if (e.target.closest('#btn-add-provider') || e.target.closest('#btn-add-provider-inline') || e.target.closest('#btn-add-provider-empty') || e.target.closest('#btn-zero-smart-paste')) {
      const focusPaste = Boolean(e.target.closest('#btn-zero-smart-paste'))
      state.tab = 'providers'
      state.editing = emptyDraft()
      // 首次新建第一条线路时预勾选已安装可接入工具
      if (state.providers.length === 0) {
        state.editing._applyTargetApps = defaultTargetAppsForNewProvider(state)
      }
      state.speedResults = null
      state.detectResult = null
      state.detectingProto = false
      renderBody(page, state)
      if (focusPaste) page.querySelector('#ed-smart-paste')?.focus()
      return
    }

    if (e.target.closest('#btn-editor-cancel') || e.target.closest('#btn-editor-cancel-2')) {
      state.editing = null
      state.speedResults = null
      state.detectResult = null
      state.detectingProto = false
      renderBody(page, state)
      return
    }

    const targetChipBtn = e.target.closest('[data-ed-target-app]')
    if (targetChipBtn && state.editing) {
      syncEditorInputsFromDom(page, state)
      state.editing._targetsTouched = true
      const appId = targetChipBtn.dataset.edTargetApp
      const cur = new Set(Array.isArray(state.editing._applyTargetApps) ? state.editing._applyTargetApps : [])
      if (cur.has(appId)) cur.delete(appId)
      else cur.add(appId)
      state.editing._applyTargetApps = Array.from(cur)
      renderBody(page, state)
      return
    }

    const detectProtoBtn = e.target.closest('#btn-ed-detect-proto')
    if (detectProtoBtn && state.editing && !state.detectingProto) {
      syncEditorInputsFromDom(page, state)
      const baseUrl = String(state.editing.baseUrl || '').trim()
      if (!/^https?:\/\//i.test(baseUrl)) {
        toast(t('sw.baseUrlInvalid'), 'warning')
        return
      }
      state.detectingProto = true
      await withButtonLoading(detectProtoBtn, async () => {
        try {
          const res = await api.switchDetectProviderProtocol({
            baseUrl,
            apiKey: String(state.editing._typedKey || '').trim(),
            providerId: state.editing.id || '',
          })
          state.detectResult = res || null
          if (state.editing) {
            if (res?.wasNormalized && res?.normalizedUrl) {
              state.editing.baseUrl = res.normalizedUrl
            }
            if (res?.recommendedProtocol) {
              state.editing.protocol = res.recommendedProtocol
              const matchedTpl = (state.presetsDoc?.presets || []).find(item => item.protocol === res.recommendedProtocol)
              if (matchedTpl) state.editing.presetKey = matchedTpl.id
            }
          }
          const best = (res?.candidates || []).find(c => c.protocol === res?.recommendedProtocol)
            || (res?.candidates || []).find(c => c.ok)
          if (res?.wasNormalized && best && res?.recommendedProtocol) {
            toast(t('sw.detectProtocolNormalized', {
              protocol: res.recommendedProtocol,
              status: best.statusCode || 200,
              ms: best.latencyMs || 0,
            }), 'success')
          } else if (best && res?.recommendedProtocol) {
            toast(t('sw.detectProtocolOk', {
              protocol: res.recommendedProtocol,
              status: best.statusCode || 200,
              ms: best.latencyMs || 0,
            }), 'success')
          } else if (res?.recommendedProtocol) {
            toast(t('sw.detectProtocolDone', { protocol: res.recommendedProtocol }), 'info')
          }
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.detectingProto = false
          renderBody(page, state)
        }
      })
      return
    }

    const protoTplBtn = e.target.closest('[data-ed-proto-tpl]')
    if (protoTplBtn && state.editing) {
      syncEditorInputsFromDom(page, state)
      const tpl = (state.presetsDoc?.presets || []).find(item => item.id === protoTplBtn.dataset.edProtoTpl)
      if (tpl) {
        state.editing.presetKey = tpl.id
        state.editing.protocol = tpl.protocol
        if (tpl.baseUrl && !String(state.editing.baseUrl || '').trim()) {
          state.editing.baseUrl = tpl.baseUrl
        }
        if (!String(state.editing.name || '').trim() && tpl.id === 'local-ollama') {
          state.editing.name = tpl.name
        }
        renderBody(page, state)
      }
      return
    }

    if (e.target.closest('#btn-ed-smart-parse')) {
      syncEditorInputsFromDom(page, state)
      const raw = state.editing?._smartPasteRaw || page.querySelector('#ed-smart-paste')?.value || ''
      const parsed = applySmartPasteToDraft(state.editing, raw, state.presetsDoc)
      if (!parsed) {
        toast(t('sw.smartPasteUnrecognized'), 'warning')
        return
      }
      renderBody(page, state)
      toast(t('sw.smartPasteSuccess', { protocol: parsed.protocol }), 'success')
      return
    }

    const fetchBtn = e.target.closest('#btn-ed-fetch')
    if (fetchBtn) {
      syncEditorInputsFromDom(page, state)
      const baseUrl = String(state.editing?.baseUrl || '').trim()
      const apiKey = String(state.editing?._typedKey || '').trim() || '__KEEP__'
      const protocol = state.editing?.protocol || 'openai-completions'
      if (!baseUrl) { toast(t('sw.fetchModelsNeedUrl'), 'warning'); return }
      await withButtonLoading(fetchBtn, async () => {
        try {
          const res = await api.switchFetchProviderModels({
            providerId: state.editing?.id || '',
            baseUrl,
            apiKey,
            protocol,
          })
          const fetchedObjs = Array.isArray(res?.models)
            ? res.models.map(m => (typeof m === 'string' ? { id: m } : m)).filter(m => m?.id)
            : []
          if (!fetchedObjs.length) { toast(t('sw.fetchModelsEmpty'), 'warning'); return }
          const byId = new Map((state.editing?.models || []).map(m => [typeof m === 'string' ? m : m.id, typeof m === 'string' ? { id: m } : m]))
          for (const m of fetchedObjs) {
            byId.set(m.id, { ...(byId.get(m.id) || {}), ...m })
          }
          if (state.editing) {
            state.editing.models = Array.from(byId.values())
            if (!String(state.editing.defaultModel || '').trim()) {
              state.editing.defaultModel = fetchedObjs[0].id
            }
          }
          renderBody(page, state)
          toast(t('sw.fetchModelsOk', { count: fetchedObjs.length, ms: res?.latencyMs || 0 }), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const speedBtn = e.target.closest('#btn-ed-speedtest')
    if (speedBtn) {
      syncEditorInputsFromDom(page, state)
      const mainUrl = String(state.editing?.baseUrl || '').trim()
      const extra = (state.editing?.providerConfig?.endpoints || []).map(ep => (typeof ep === 'string' ? ep : ep.url)).filter(Boolean)
      const allUrls = Array.from(new Set([mainUrl, ...extra].filter(Boolean)))
      if (!allUrls.length) { toast(t('sw.speedtestNeedUrl'), 'warning'); return }
      await withButtonLoading(speedBtn, async () => {
        try {
          const res = await api.switchTestProviderEndpoints({
            providerId: state.editing?.id || '',
            baseUrl: mainUrl,
            apiKey: String(state.editing?._typedKey || '').trim() || '__KEEP__',
            protocol: state.editing?.protocol || 'openai-completions',
            endpoints: allUrls,
          })
          state.speedResults = res?.results || []
          if (state.editing) state.editing._advancedOpen = true
          if (res?.fastestUrl) {
            state.editing.baseUrl = res.fastestUrl
            toast(t('sw.speedtestWinner', { url: res.fastestUrl }), 'success')
          } else {
            toast(t('sw.speedtestAllFailed'), 'warning')
          }
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const edStreamBtn = e.target.closest('#btn-ed-stream-check')
    if (edStreamBtn && state.editing?.id) {
      if (state.streamCheckingId) return
      syncEditorInputsFromDom(page, state)
      const pid = state.editing.id
      const modelId = state.editing.defaultModel || ''
      state.streamCheckingId = pid
      await withButtonLoading(edStreamBtn, async () => {
        try {
          const res = await api.switchStreamCheckProvider({ providerId: pid, modelId })
          state.streamCheckMap.set(pid, res)
          toast(
            res?.ok
              ? t('sw.streamCheckOk', { status: res.statusCode || 200, ttfb: res.ttfbMs || 0 })
              : t('sw.streamCheckFail', { error: res?.error || `HTTP ${res?.statusCode || 'ERR'}` }),
            res?.ok ? 'success' : 'error'
          )
        } catch (err) {
          state.streamCheckMap.set(pid, { ok: false, statusCode: 0, error: err?.message || String(err) })
          toast(err?.message || String(err), 'error')
        } finally {
          state.streamCheckingId = ''
          renderBody(page, state)
        }
      })
      return
    }

    const saveEdBtn = e.target.closest('#btn-editor-save')
    if (saveEdBtn) {
      syncEditorInputsFromDom(page, state)
      const draft = state.editing
      if (!draft) return
      // 用户粘贴后未先点解析就直接点保存时自动补解析
      if (String(draft._smartPasteRaw || '').trim() && draft._smartParsedRaw !== draft._smartPasteRaw) {
        applySmartPasteToDraft(draft, draft._smartPasteRaw, state.presetsDoc)
      }
      const name = String(draft.name || '').trim()
      const baseUrl = String(draft.baseUrl || '').trim()
      const protocol = draft.protocol || 'openai-completions'
      const apiKey = String(draft._typedKey || '').trim() || '__KEEP__'
      const defaultModel = String(draft.defaultModel || '').trim()
      const rawMult = Number(draft.costMultiplier)
      const costMultiplier = Number.isFinite(rawMult) && rawMult >= 0 && rawMult <= 1000 ? rawMult : 1.0
      const models = Array.isArray(draft.models) ? draft.models.map(m => (typeof m === 'string' ? { id: m } : { ...m })) : []
      // 自动把手动输入的默认模型加入模型清单，避免后端规范化时静默清零 defaultModel
      if (defaultModel && !models.some(m => m.id === defaultModel)) {
        models.push({ id: defaultModel })
      }
      if (!name) { toast(t('sw.providerNameRequired'), 'warning'); return }
      if (!/^https?:\/\//i.test(baseUrl)) { toast(t('sw.baseUrlInvalid'), 'warning'); return }
      await withButtonLoading(saveEdBtn, async () => {
        try {
          const saveRes = await api.switchProviderSave({
            id: draft.id || '',
            name,
            presetKey: draft.presetKey || 'custom',
            baseUrl,
            protocol,
            apiKey,
            models,
            defaultModel,
            costMultiplier,
            providerConfig: draft.providerConfig || {},
            enabled: draft.enabled !== false,
          })
          const savedProv = saveRes?.provider || saveRes || {}
          const targetIds = Array.isArray(draft._applyTargetApps) ? draft._applyTargetApps : []
          const appliedApps = []
          const failedApps = []
          if (targetIds.length && savedProv?.id) {
            for (const appId of targetIds) {
              const appObj = state.apps.find(a => a.id === appId)
              if (!appObj) continue
              const routeMode = appObj.nativeProtocol === (savedProv.protocol || protocol) ? 'direct' : 'router'
              try {
                await api.switchAppApply({
                  appId,
                  routeMode,
                  providerId: savedProv.id,
                  modelId: savedProv.defaultModel || defaultModel || '',
                })
                appliedApps.push(appObj.name)
              } catch (applyErr) {
                failedApps.push(`${appObj.name}: ${applyErr?.message || String(applyErr)}`)
              }
            }
          }
          state.editing = null
          state.speedResults = null
          state.detectResult = null
          state.detectingProto = false
          if (targetIds.length) {
            if (appliedApps.length && !failedApps.length) {
              toast(t('sw.providerSavedAndApplied', { apps: appliedApps.join(', ') }), 'success')
            } else if (appliedApps.length && failedApps.length) {
              toast(t('sw.providerSavedPartialApply', { apps: appliedApps.join(', '), errors: failedApps.join('; ') }), 'warning')
            } else {
              toast(t('sw.providerSavedApplyFailed', { errors: failedApps.join('; ') }), 'warning')
            }
          } else {
            toast(t('sw.providerSaved'), 'success')
          }
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const editBtn = e.target.closest('[data-edit-prov]')
    if (editBtn) {
      const p = state.providers.find(x => x.id === editBtn.dataset.editProv)
      if (p) {
        state.tab = 'providers'
        state.editing = {
          ...p,
          models: Array.isArray(p.models) ? p.models.map(m => (typeof m === 'string' ? { id: m } : { ...m })) : [],
          providerConfig: p.providerConfig ? JSON.parse(JSON.stringify(p.providerConfig)) : {},
          _typedKey: '',
          _advancedOpen: false,
          _applyTargetApps: [],
        }
        state.speedResults = null
        state.detectResult = null
        state.detectingProto = false
        renderBody(page, state)
      }
      return
    }

    const cloneBtn = e.target.closest('[data-clone-prov]')
    if (cloneBtn) {
      const p = state.providers.find(x => x.id === cloneBtn.dataset.cloneProv)
      if (p) {
        state.tab = 'providers'
        state.editing = cloneDraftFromProvider(p)
        state.speedResults = null
        state.detectResult = null
        state.detectingProto = false
        renderBody(page, state)
      }
      return
    }

    const toggleBtn = e.target.closest('[data-toggle-prov]')
    if (toggleBtn) {
      const p = state.providers.find(x => x.id === toggleBtn.dataset.toggleProv)
      if (!p) return
      const nextEnabled = p.enabled === false
      await withButtonLoading(toggleBtn, async () => {
        try {
          await api.switchProviderSave({ ...p, apiKey: '__KEEP__', enabled: nextEnabled })
          toast(t('sw.providerToggled', { name: p.name, state: nextEnabled ? t('sw.enableBtn') : t('sw.disableBtn') }), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const streamBtn = e.target.closest('[data-stream-check]')
    if (streamBtn) {
      if (state.streamCheckingId) return
      const pid = streamBtn.dataset.streamCheck
      const p = state.providers.find(x => x.id === pid)
      state.streamCheckingId = pid
      await withButtonLoading(streamBtn, async () => {
        try {
          const res = await api.switchStreamCheckProvider({ providerId: pid, modelId: p?.defaultModel || '' })
          state.streamCheckMap.set(pid, res)
          toast(
            res?.ok
              ? t('sw.streamCheckOk', { status: res.statusCode || 200, ttfb: res.ttfbMs || 0 })
              : t('sw.streamCheckFail', { error: res?.error || `HTTP ${res?.statusCode || 'ERR'}` }),
            res?.ok ? 'success' : 'error'
          )
        } catch (err) {
          state.streamCheckMap.set(pid, { ok: false, statusCode: 0, error: err?.message || String(err) })
          toast(err?.message || String(err), 'error')
        } finally {
          state.streamCheckingId = ''
          renderBody(page, state)
        }
      })
      return
    }

    const delBtn = e.target.closest('[data-del-prov]')
    if (delBtn) {
      const p = state.providers.find(x => x.id === delBtn.dataset.delProv)
      if (!p) return
      if (!await showConfirm(t('sw.deleteProviderConfirm', { name: p.name }))) return
      await withButtonLoading(delBtn, async () => {
        try {
          await api.switchProviderDelete(p.id)
          toast(t('sw.providerDeleted'), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const balBtn = e.target.closest('[data-bal-prov]')
    if (balBtn) {
      await withButtonLoading(balBtn, async () => {
        try {
          const res = await api.switchQueryProviderBalance({ providerId: balBtn.dataset.balProv })
          toast(t('sw.balanceLiveToast', { summary: res?.summary || 'OK' }), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const probeBtn = e.target.closest('#btn-probe-all')
    if (probeBtn && !state.probing) {
      state.probing = true
      if (state.tab !== 'providers') {
        state.tab = 'providers'
        renderBody(page, state)
      }
      await withButtonLoading(probeBtn, async () => {
        try {
          const res = await api.switchProvidersProbe()
          const results = res?.results || []
          for (const r of results) state.probeMap.set(r.id, r)
          const okCount = results.filter(r => r.ok).length
          toast(t('sw.probeAllResult', { ok: okCount, total: results.length }), 'info')
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          state.probing = false
        }
      })
      return
    }

    const rctrl = e.target.closest('[data-rctrl]')
    if (rctrl) {
      const action = rctrl.dataset.rctrl
      if (action === 'stop') {
        const usingRouter = state.apps.filter(a => a.liveMode === 'router')
        if (usingRouter.length) {
          const ok = await showConfirm({
            title: tr('sw.proxyStopConfirmTitle', '确认停止本地代理？'),
            message: tr(
              'sw.proxyStopConfirmMsg',
              '当前有 {count} 款工具正在依赖本地代理：{apps}。\n停止后这些工具将无法发起模型请求，直到重新启动代理。',
              { count: usingRouter.length, apps: usingRouter.map(a => a.name).join('、') }
            ),
            variant: 'danger',
          })
          if (!ok) return
        }
      }
      await withButtonLoading(rctrl, async () => {
        try {
          state.router = await api.switchRouterControl({ action })
          toast(state.router?.running ? t('sw.routerRunning') : t('sw.routerStopped'), 'success')
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const rtSaveBtn = e.target.closest('#btn-rt-save')
    if (rtSaveBtn) {
      const port = Number(page.querySelector('#rt-port')?.value)
      const failoverThreshold = Number(page.querySelector('#rt-threshold')?.value)
      const cooldownSecs = Number(page.querySelector('#rt-cooldown')?.value)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        toast(t('sw.rtInvalidPort'), 'error')
        return
      }
      if (!Number.isInteger(failoverThreshold) || failoverThreshold < 1 || failoverThreshold > 20) {
        toast(t('sw.rtInvalidThreshold'), 'error')
        return
      }
      if (!Number.isInteger(cooldownSecs) || cooldownSecs < 5 || cooldownSecs > 600) {
        toast(t('sw.rtInvalidCooldown'), 'error')
        return
      }
      const prevPort = Number(state.router?.configuredPort || state.router?.port || 18799)
      await withButtonLoading(rtSaveBtn, async () => {
        try {
          const autoStart = Boolean(page.querySelector('#rt-autostart')?.checked)
          const action = state.router?.running ? 'restart' : 'status'
          state.router = await api.switchRouterControl({ action, port, failoverThreshold, cooldownSecs, autoStart })
          toast(t('sw.rtSaved'), 'success')
          if (port !== prevPort) {
            const boundRouterApps = state.apps.filter(a =>
              a.liveMode === 'router' || String(a.detectedBaseUrl || '').includes(`:${prevPort}`)
            )
            if (boundRouterApps.length) {
              const rewrite = await showConfirm(
                tr(
                  'sw.portChangedRewriteHint',
                  '代理端口已修改为 {port}，是否立即重写并同步 {count} 款代理模式工具的本地配置？',
                  { count: boundRouterApps.length, port }
                ),
                { variant: 'primary' }
              )
              if (rewrite) {
                for (const appObj of boundRouterApps) {
                  const providerId = appObj.binding?.activeProviderId || ''
                  if (!providerId) continue
                  const prov = state.providers.find(p => p.id === providerId)
                  await api.switchAppApply({
                    appId: appObj.id,
                    routeMode: appObj.binding?.routeMode === 'aggregate' ? 'aggregate' : 'router',
                    providerId,
                    modelId: prov?.defaultModel || '',
                    tierModels: appObj.binding?.tierModels || {},
                    officialFallback: Boolean(appObj.binding?.officialFallback),
                  })
                }
                await loadAll(page, state)
                return
              }
            }
          }
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const foAddBtn = e.target.closest('[data-fo-add]')
    if (foAddBtn) {
      syncRoutingInputsFromDom(page, state)
      const appObj = state.apps.find(a => a.id === state.selectedAppId)
      if (appObj) {
        const cur = Array.isArray(appObj.binding.failoverChain) ? [...appObj.binding.failoverChain] : []
        const pid = foAddBtn.dataset.foAdd
        if (!cur.includes(pid)) cur.push(pid)
        appObj.binding.failoverChain = cur
        renderBody(page, state)
      }
      return
    }

    const foUpBtn = e.target.closest('[data-fo-up]')
    if (foUpBtn) {
      syncRoutingInputsFromDom(page, state)
      const idx = Number(foUpBtn.dataset.foUp)
      const appObj = state.apps.find(a => a.id === state.selectedAppId)
      if (appObj && idx > 0) {
        const cur = [...(appObj.binding.failoverChain || [])]
        ;[cur[idx - 1], cur[idx]] = [cur[idx], cur[idx - 1]]
        appObj.binding.failoverChain = cur
        renderBody(page, state)
      }
      return
    }

    const foDownBtn = e.target.closest('[data-fo-down]')
    if (foDownBtn) {
      syncRoutingInputsFromDom(page, state)
      const idx = Number(foDownBtn.dataset.foDown)
      const appObj = state.apps.find(a => a.id === state.selectedAppId)
      if (appObj) {
        const cur = [...(appObj.binding.failoverChain || [])]
        if (idx >= 0 && idx < cur.length - 1) {
          ;[cur[idx], cur[idx + 1]] = [cur[idx + 1], cur[idx]]
          appObj.binding.failoverChain = cur
          renderBody(page, state)
        }
      }
      return
    }

    const foRmBtn = e.target.closest('[data-fo-remove]')
    if (foRmBtn) {
      syncRoutingInputsFromDom(page, state)
      const idx = Number(foRmBtn.dataset.foRemove)
      const appObj = state.apps.find(a => a.id === state.selectedAppId)
      if (appObj && idx >= 0) {
        const cur = [...(appObj.binding.failoverChain || [])]
        cur.splice(idx, 1)
        appObj.binding.failoverChain = cur
        renderBody(page, state)
      }
      return
    }

    const foSaveBtn = e.target.closest('#btn-fo-save')
    if (foSaveBtn) {
      syncRoutingInputsFromDom(page, state)
      const appId = state.selectedAppId
      const appObj = state.apps.find(a => a.id === appId)
      const curBinding = appObj?.binding || {}
      const usesOfficial = curBinding.activeProviderId === 'clawpanel-official' || Boolean(curBinding.officialFallback)
      if (usesOfficial) {
        const account = getPlatformAccount()
        if (account?.phase !== 'bound') {
          const goLogin = await showConfirm(
            tr('sw.officialLoginRequiredHint', 'ClawPanel 官方通道需要先登录并绑定官方账号，是否立即前往账户页登录？'),
            { variant: 'primary' }
          )
          if (goLogin) navigate('/account')
          return
        }
      }
      await withButtonLoading(foSaveBtn, async () => {
        try {
          await api.switchAppUpdateRouting({
            appId,
            activeProviderId: curBinding.activeProviderId || '',
            tierModels: curBinding.tierModels || {},
            failoverChain: Array.isArray(curBinding.failoverChain) ? curBinding.failoverChain : [],
            failoverEnabled: curBinding.failoverEnabled !== false,
            officialFallback: Boolean(curBinding.officialFallback),
          })
          // 选定了主用线路时立即写入本地配置并确保代理处于运行状态
          if (curBinding.activeProviderId) {
            const prov = state.providers.find(p => p.id === curBinding.activeProviderId)
            const hasRouterFeatures = Boolean(
              curBinding.activeProviderId === 'clawpanel-official'
              || curBinding.officialFallback
              || (Array.isArray(curBinding.failoverChain) && curBinding.failoverChain.length > 0)
              || (curBinding.tierModels && Object.keys(curBinding.tierModels).length > 0)
              || appObj?.binding?.routeMode === 'aggregate'
              || appObj?.liveMode === 'router'
              || (prov && appObj?.nativeProtocol && prov.protocol !== appObj.nativeProtocol)
            )
            const routeMode = appObj?.binding?.routeMode === 'aggregate'
              ? 'aggregate'
              : (hasRouterFeatures ? 'router' : 'direct')
            const account = getPlatformAccount()
            const modelId = curBinding.activeProviderId === 'clawpanel-official'
              ? (account?.member?.eligible_model_ids?.[0] || '')
              : (prov?.defaultModel || '')
            await api.switchAppApply({
              appId,
              routeMode,
              providerId: curBinding.activeProviderId,
              modelId,
              tierModels: curBinding.tierModels || {},
              officialFallback: Boolean(curBinding.officialFallback),
            })
            if (routeMode !== 'direct' && !state.router?.running) {
              await api.switchRouterControl({ action: 'start' }).catch(() => {})
            }
          }
          toast(t('sw.routingSaved'), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const rectSaveBtn = e.target.closest('#btn-rect-save')
    if (rectSaveBtn) {
      await withButtonLoading(rectSaveBtn, async () => {
        try {
          state.rectifier = await api.switchRectifierSave({
            enabled: Boolean(page.querySelector('#rect-enabled')?.checked),
            fixThinkingSignature: Boolean(page.querySelector('#rect-thinking')?.checked),
            mergeSystemMessages: Boolean(page.querySelector('#rect-system')?.checked),
            detectFake200Error: Boolean(page.querySelector('#rect-fake200')?.checked),
            normalizeRoleAlternation: Boolean(page.querySelector('#rect-role')?.checked),
            stripImages: Boolean(page.querySelector('#rect-strip-images')?.checked),
            streamIdleTimeoutSecs: parseInt(page.querySelector('#rect-idle')?.value, 10) || 90,
          })
          toast(t('sw.rectSaved'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const rtCommonSaveBtn = e.target.closest('#btn-rt-common-save')
    if (rtCommonSaveBtn) {
      const snippet = page.querySelector('#rt-common-snippet')?.value ?? ''
      await withButtonLoading(rtCommonSaveBtn, async () => {
        try {
          const res = await api.switchSaveCommonConfig({ appId: '', snippet })
          state.commonGlobalText = formatSnippetText(res?.global)
          toast(t('sw.drawerCommonSaved'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const pricingPrefsBtn = e.target.closest('#btn-pricing-prefs-save')
    if (pricingPrefsBtn) {
      const currency = page.querySelector('#pr-currency')?.value || 'USD'
      const cnyRate = Number(page.querySelector('#pr-cny-rate')?.value)
      if (!Number.isFinite(cnyRate) || cnyRate <= 0 || cnyRate >= 100) {
        toast(t('sw.pricingCurrencyInvalid'), 'error')
        return
      }
      await withButtonLoading(pricingPrefsBtn, async () => {
        try {
          state.pricing = await api.switchPricingSave({ currency, cnyRate })
          toast(t('sw.pricingCurrencySaved'), 'success')
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const pricingAddBtn = e.target.closest('#btn-pricing-add')
    if (pricingAddBtn) {
      const modelPattern = page.querySelector('#pr-pat')?.value?.trim() || ''
      if (!modelPattern) { toast(t('sw.pricingPatternRequired'), 'warning'); return }
      await withButtonLoading(pricingAddBtn, async () => {
        try {
          state.pricing = await api.switchPricingSave({
            modelPattern,
            inputPerMtok: parseFloat(page.querySelector('#pr-in')?.value) || 0,
            outputPerMtok: parseFloat(page.querySelector('#pr-out')?.value) || 0,
            cacheReadPerMtok: parseFloat(page.querySelector('#pr-cr')?.value) || 0,
            cacheWritePerMtok: parseFloat(page.querySelector('#pr-cw')?.value) || 0,
          })
          toast(t('sw.pricingSaved', { pattern: modelPattern }), 'success')
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    const delPriceBtn = e.target.closest('[data-pricing-del]')
    if (delPriceBtn) {
      await withButtonLoading(delPriceBtn, async () => {
        try {
          await api.switchPricingDelete(delPriceBtn.dataset.pricingDel)
          state.pricing = await api.switchPricingList()
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      }, { compact: true })
      return
    }

    if (e.target.closest('#btn-acc-toggle-add')) {
      state.showAccountAdd = !state.showAccountAdd
      renderBody(page, state)
      return
    }
    const accSvcBtn = e.target.closest('[data-acc-svc-filter]')
    if (accSvcBtn) {
      state.accFilterService = accSvcBtn.dataset.accSvcFilter || 'all'
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-acc-compare')) {
      if (state.accCompareIds.length === 2) {
        state.accShowCompare = !state.accShowCompare
        renderBody(page, state)
      }
      return
    }
    if (e.target.closest('#btn-acc-compare-close')) {
      state.accShowCompare = false
      renderBody(page, state)
      return
    }
    const accPinBtn = e.target.closest('[data-acc-pin]')
    if (accPinBtn) {
      const id = accPinBtn.dataset.accPin
      const cur = (state.accountsData?.accounts || []).find(a => a.id === id)
      if (cur) {
        await withButtonLoading(accPinBtn, async () => {
          try {
            await api.switchAccountsUpdateMeta({ id, pinned: !Boolean(cur.pinned) })
            await loadAll(page, state)
          } catch (err) {
            toast(err?.message || String(err), 'error')
          }
        }, { compact: true })
      }
      return
    }
    const accMetaTogBtn = e.target.closest('[data-acc-meta-toggle]')
    if (accMetaTogBtn) {
      const id = accMetaTogBtn.dataset.accMetaToggle
      state.accEditingMetaId = state.accEditingMetaId === id ? '' : id
      renderBody(page, state)
      return
    }
    const accMetaSaveBtn = e.target.closest('[data-acc-meta-save]')
    if (accMetaSaveBtn) {
      const id = accMetaSaveBtn.dataset.accMetaSave
      const planTier = page.querySelector(`#acc-meta-tier-${CSS.escape(id)}`)?.value?.trim() || ''
      const tagsRaw = page.querySelector(`#acc-meta-tags-${CSS.escape(id)}`)?.value || ''
      const tags = tagsRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean)
      await withButtonLoading(accMetaSaveBtn, async () => {
        try {
          await api.switchAccountsUpdateMeta({ id, planTier, tags })
          state.accEditingMetaId = ''
          toast(t('sw.accMetaSavedToast'), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const accQuotaBtn = e.target.closest('[data-acc-quota]')
    if (accQuotaBtn) {
      const id = accQuotaBtn.dataset.accQuota
      await withButtonLoading(accQuotaBtn, async () => {
        try {
          const res = await api.switchAccountsRefreshQuota(id)
          if (res?.cached) {
            toast(t('sw.accQuotaCachedToast', { secs: res.cooldownRemainingSec || 0 }), 'info')
          } else {
            toast(t('sw.accQuotaRefreshedToast', { summary: res?.quota?.summary || 'OK' }), 'success')
          }
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const recRestoreBtn = e.target.closest('[data-rec-restore]')
    if (recRestoreBtn) {
      const id = recRestoreBtn.dataset.recRestore
      await withButtonLoading(recRestoreBtn, async () => {
        try {
          const res = await api.switchRecycleRestore(id)
          toast(t('sw.recycleRestoredToast', { label: res?.label || id }), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const recPurgeBtn = e.target.closest('[data-rec-purge]')
    if (recPurgeBtn) {
      const id = recPurgeBtn.dataset.recPurge
      await withButtonLoading(recPurgeBtn, async () => {
        try {
          const res = await api.switchRecyclePurge({ id })
          toast(t('sw.recyclePurgedToast', { count: res?.purged || 0 }), 'info')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const recPurgeExpBtn = e.target.closest('#btn-rec-purge-expired')
    if (recPurgeExpBtn) {
      await withButtonLoading(recPurgeExpBtn, async () => {
        try {
          const res = await api.switchRecyclePurge({ expiredOnly: true })
          toast(t('sw.recyclePurgedToast', { count: res?.purged || 0 }), 'info')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const accCapBtn = e.target.closest('[data-acc-capture]')
    if (accCapBtn) {
      const service = accCapBtn.dataset.accCapture
      await withButtonLoading(accCapBtn, async () => {
        try {
          const res = await api.switchAccountsCapture({ service })
          toast(t('sw.accountsCaptured', { service, label: res?.account?.label || service }), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const accSaveBtn = e.target.closest('#btn-acc-save')
    if (accSaveBtn) {
      const service = page.querySelector('#acc-service')?.value || 'claude'
      const label = page.querySelector('#acc-label')?.value?.trim() || ''
      const raw = page.querySelector('#acc-token')?.value?.trim() || ''
      const planTier = page.querySelector('#acc-plan-tier')?.value?.trim() || ''
      const tags = (page.querySelector('#acc-tags')?.value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean)
      if (!label || !raw) { toast(t('sw.accountsNeedFields'), 'warning'); return }
      await withButtonLoading(accSaveBtn, async () => {
        try {
          const payload = raw.startsWith('{')
            ? { service, label, credentialJson: raw, planTier, tags }
            : { service, label, token: raw, planTier, tags }
          await api.switchAccountsSave(payload)
          state.showAccountAdd = false
          toast(t('sw.accountsSaved'), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const accActBtn = e.target.closest('[data-acc-activate]')
    if (accActBtn) {
      await withButtonLoading(accActBtn, async () => {
        try {
          const res = await api.switchAccountsActivate(accActBtn.dataset.accActivate)
          toast(t('sw.accountsActivated', { snapshotId: res?.snapshotId || '' }), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const accDelBtn = e.target.closest('[data-acc-del]')
    if (accDelBtn) {
      if (!await showConfirm(t('sw.accountsDeleteConfirm'))) return
      await withButtonLoading(accDelBtn, async () => {
        try {
          await api.switchAccountsDelete(accDelBtn.dataset.accDel)
          toast(t('sw.accountsDeleted'), 'success')
          await loadAll(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    }
  })
}
