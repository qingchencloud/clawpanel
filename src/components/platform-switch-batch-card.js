/**
 * Switch-First 全工具一键批量接入官方通道卡片
 *
 * 挂载于 #/account 会员账户头部下方（仅在 state.phase === 'bound' 时展示）：
 * - 自动扫描本机所有 capabilities.provider === true 的 AI CLI / IDE / 受管引擎；
 * - 顶部提供官方模型下拉（#batch-official-model + enhanceSwSelects）、快捷勾选胶囊与批量接入 CTA；
 * - 逐一调用 api.switchAppApply({ appId, routeMode: 'router', providerId: 'clawpanel-official', modelId })
 *   由后端自动启动本地路由并创建 SHA-256 备份快照，实时反馈每一步进度并完整列出任何单工具失败详情；
 * - 支持更换官方模型后一键同步全部已接入工具的模型。
 */
import { api } from '../lib/tauri-api.js'
import { getPlatformAccount, onPlatformAccountChange } from '../lib/platform-account.js'
import { renderAppIcon, renderOfficialBrandIcon } from '../lib/switch-app-icons.js'
import { enhanceSwSelects, closeAllSwSelects } from './sw-select.js'
import { swProgress } from './sw-progress-tray.js'
import { withButtonLoading, SW_SPINNER_SVG } from '../lib/sw-loading.js'
import { toast } from './toast.js'
import { t, onLangChange } from '../lib/i18n.js'

const OFFICIAL_PROVIDER_ID = 'clawpanel-official'

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch])
}

function text(key, params) {
  return t(`platform.batch.${key}`, params)
}

/** 从官网账户快照中合并去重提取可用官方模型列表 */
export function extractOfficialModels(account) {
  if (!account) return []
  const byId = new Map()
  const rawModels = Array.isArray(account.models)
    ? account.models
    : (Array.isArray(account.models?.data) ? account.models.data : [])

  for (const item of rawModels) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim()
      if (!byId.has(id)) byId.set(id, { id, displayName: '' })
    } else if (item && typeof item.id === 'string' && item.id.trim()) {
      const id = item.id.trim()
      const displayName = typeof item.display_name === 'string' ? item.display_name.trim() : ''
      byId.set(id, { id, displayName })
    }
  }

  const eligible = Array.isArray(account.member?.eligible_model_ids)
    ? account.member.eligible_model_ids
    : []
  const ordered = []
  const seen = new Set()

  for (const rawId of eligible) {
    const id = String(rawId || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ordered.push(byId.get(id) || { id, displayName: '' })
  }
  for (const [id, entry] of byId.entries()) {
    if (seen.has(id)) continue
    seen.add(id)
    ordered.push(entry)
  }
  return ordered
}

/** 判断工具是否已通过本地智能路由接入 ClawPanel 官方通道 */
export function isAppOfficialConnected(app) {
  return Boolean(
    app
    && app.binding?.activeProviderId === OFFICIAL_PROVIDER_ID
    && app.liveMode === 'router',
  )
}

/** 提取端点的简短 host 标识 */
export function shortEndpointHost(url) {
  const raw = String(url || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    return u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '')
  } catch {
    return raw
  }
}

/** 归一化工具当前的模型线路接入状态 */
export function classifyBatchAppStatus(app) {
  if (!app?.installed) {
    return { kind: 'uninstalled', detail: '' }
  }
  if (isAppOfficialConnected(app)) {
    const model = String(app.binding?.activeModelId || app.detectedModel || '').trim()
    return { kind: 'official', detail: model }
  }
  if (app.liveMode === 'router' && app.binding?.activeProviderId) {
    const label = String(app.activeProviderName || shortEndpointHost(app.detectedBaseUrl) || app.binding.activeProviderId).trim()
    return { kind: 'third-party', detail: label }
  }
  if (app.detectedBaseUrl) {
    return { kind: 'third-party', detail: shortEndpointHost(app.detectedBaseUrl) }
  }
  return { kind: 'unbound', detail: '' }
}

function currentModelOf(app) {
  return String(app?.binding?.activeModelId || app?.detectedModel || '').trim()
}

function formatVersion(version) {
  const raw = String(version || '').trim()
  if (!raw) return ''
  return /^v/i.test(raw) ? raw : `v${raw}`
}

export function createPlatformSwitchBatchCard() {
  const element = document.createElement('section')
  element.className = 'card platform-section platform-batch-card'
  element.dataset.platformSwitchBatch = ''

  let disposed = false
  let loading = false
  let busy = false
  let loadVersion = 0
  let apps = []
  let routerInfo = null
  let loadError = ''
  let selectedModel = ''
  let showUninstalled = false
  let userTouchedSelection = false
  const selectedIds = new Set()
  let inlineProgress = null // { current, total, appName, mode: 'connect' | 'sync' }
  let resultSummary = null // { tone: 'success'|'warning'|'error', headline, failures: [{name,error}], openclawTouched }

  let lastBoundKey = ''

  function getBoundKey(account) {
    if (!account || account.phase !== 'bound') return ''
    return `bound:${account.member?.member_id || ''}:${account.epoch || 0}`
  }

  function getProviderApps() {
    return apps.filter(a => a?.capabilities?.provider === true)
  }

  function getInstalledApps() {
    return getProviderApps().filter(a => a.installed === true)
  }

  function getUninstalledApps() {
    return getProviderApps().filter(a => a.installed !== true)
  }

  function resolveTargetModel(models) {
    if (selectedModel) return selectedModel
    return models[0]?.id || ''
  }

  function syncSelectionWithInventory(installedList) {
    const installedIdSet = new Set(installedList.map(a => a.id))
    for (const id of Array.from(selectedIds)) {
      if (!installedIdSet.has(id)) selectedIds.delete(id)
    }
    if (!userTouchedSelection) {
      selectedIds.clear()
      for (const app of installedList) {
        if (!isAppOfficialConnected(app)) selectedIds.add(app.id)
      }
    }
  }

  async function refreshApps({ silent = false } = {}) {
    const account = getPlatformAccount()
    if (disposed || account.phase !== 'bound') {
      loading = false
      draw()
      return
    }
    const ver = ++loadVersion
    if (!silent) {
      loading = true
      loadError = ''
      draw()
    }
    try {
      const res = await api.switchAppsStatus()
      if (disposed || ver !== loadVersion) return
      apps = Array.isArray(res?.apps) ? res.apps : []
      routerInfo = res?.router || null
      loadError = ''
      syncSelectionWithInventory(getInstalledApps())
    } catch (err) {
      if (disposed || ver !== loadVersion) return
      loadError = err?.message || String(err)
    } finally {
      if (!disposed && ver === loadVersion) {
        loading = false
        draw()
      }
    }
  }

  function renderToolRow(app, targetModel) {
    const status = classifyBatchAppStatus(app)
    const isInstalled = app.installed === true
    const isOfficial = status.kind === 'official'
    const isChecked = isInstalled && selectedIds.has(app.id)
    const ver = formatVersion(app.version)
    const currentModel = currentModelOf(app)
    const needsModelSync = isOfficial && Boolean(targetModel) && currentModel !== targetModel

    let statusPill = ''
    let statusSub = ''
    if (status.kind === 'official') {
      statusPill = `<span class="sw-pill is-ok" data-batch-status="official"><span class="sw-status-dot is-on" aria-hidden="true"></span>${esc(text('statusOfficial'))}</span>`
      statusSub = currentModel
        ? `<span class="platform-batch-model-chip sw-mono" title="${esc(currentModel)}">${esc(currentModel)}</span>`
        : ''
      if (needsModelSync) {
        statusSub += `<span class="platform-batch-sync-hint">${esc(text('modelPendingSync'))}</span>`
      }
    } else if (status.kind === 'third-party') {
      statusPill = `<span class="sw-pill" data-batch-status="third-party">${esc(text('statusThirdParty'))}</span>`
      statusSub = status.detail
        ? `<span class="platform-batch-endpoint sw-mono" title="${esc(status.detail)}">${esc(status.detail)}</span>`
        : ''
    } else if (status.kind === 'unbound') {
      statusPill = `<span class="sw-pill" data-batch-status="unbound">${esc(text('statusUnbound'))}</span>`
    } else {
      statusPill = `<span class="sw-pill is-absent" data-batch-status="uninstalled">${esc(text('statusUninstalled'))}</span>`
    }

    const primaryAction = isInstalled
      ? `<button type="button" class="btn ${isOfficial ? 'btn-secondary' : 'btn-primary'} btn-sm" data-batch-apply-one="${esc(app.id)}" ${busy ? 'disabled' : ''}>${esc(text(isOfficial ? 'syncOne' : 'connectOne'))}</button>`
      : ''
    const secondaryAction = `<a class="btn btn-secondary btn-sm" href="#/apps" data-batch-configure-one="${esc(app.id)}">${esc(text(isInstalled ? 'configureOne' : 'installInHub'))}</a>`

    return `<div class="platform-batch-row ${isChecked ? 'is-selected' : ''} ${isOfficial ? 'is-official' : ''} ${!isInstalled ? 'is-uninstalled' : ''}" data-batch-app-row="${esc(app.id)}">
      <div class="platform-batch-row-main">
        ${isInstalled
          ? `<label class="platform-batch-check-wrap" aria-label="${esc(app.name)}"><input type="checkbox" class="platform-batch-check" data-batch-check="${esc(app.id)}" ${isChecked ? 'checked' : ''} ${busy ? 'disabled' : ''}></label>`
          : '<span class="platform-batch-check-placeholder" aria-hidden="true"></span>'}
        <span class="platform-batch-icon">${renderAppIcon(app.id, app.glyph || '', 20)}</span>
        <div class="platform-batch-info">
          <div class="platform-batch-title-line">
            <strong class="platform-batch-app-name">${esc(app.name || app.id)}</strong>
            ${ver ? `<span class="platform-batch-ver sw-mono">${esc(ver)}</span>` : ''}
          </div>
          <div class="platform-batch-status-line">
            ${statusPill}
            ${statusSub}
          </div>
        </div>
      </div>
      <div class="platform-batch-row-actions">
        ${primaryAction}
        ${secondaryAction}
      </div>
    </div>`
  }

  function draw() {
    if (disposed) return
    const account = getPlatformAccount()
    const isBound = account.phase === 'bound'
    element.hidden = !isBound
    if (!isBound) {
      element.innerHTML = ''
      return
    }

    const models = extractOfficialModels(account)
    if (selectedModel && !models.some(m => m.id === selectedModel)) {
      selectedModel = ''
    }
    const targetModel = resolveTargetModel(models)

    const installedApps = getInstalledApps()
    const uninstalledApps = getUninstalledApps()
    const connectedApps = installedApps.filter(isAppOfficialConnected)
    const unconnectedApps = installedApps.filter(a => !isAppOfficialConnected(a))
    const selectedCount = installedApps.filter(a => selectedIds.has(a.id)).length
    const outOfSyncCount = connectedApps.filter(a => targetModel && currentModelOf(a) !== targetModel).length

    const defaultOptLabel = models[0]?.id
      ? text('defaultModelOptionWithId', { model: models[0].id })
      : text('defaultModelOption')

    const routerBadge = routerInfo?.running
      ? `<span class="sw-pill is-ok"><span class="sw-status-dot is-on" aria-hidden="true"></span>${esc(text('routerRunning', { port: routerInfo.port || 18799 }))}</span>`
      : `<span class="sw-pill">${esc(text('routerAutoStart'))}</span>`

    const progressPct = inlineProgress && inlineProgress.total > 0
      ? Math.max(8, Math.round((inlineProgress.current / inlineProgress.total) * 100))
      : 0

    const progressHtml = inlineProgress
      ? `<div class="platform-batch-progress" role="status" aria-live="polite" data-batch-progress>
          <div class="platform-batch-progress-head">
            <span class="platform-batch-progress-text">${SW_SPINNER_SVG}<span>${esc(text(
              inlineProgress.mode === 'sync' ? 'progressSyncItem' : 'progressItem',
              { current: inlineProgress.current, total: inlineProgress.total, name: inlineProgress.appName },
            ))}</span></span>
            <span class="platform-batch-progress-pct sw-mono">${inlineProgress.current}/${inlineProgress.total}</span>
          </div>
          <div class="platform-batch-progress-track"><div class="platform-batch-progress-fill" style="width:${progressPct}%"></div></div>
        </div>`
      : ''

    const resultHtml = resultSummary
      ? `<div class="platform-batch-result is-${esc(resultSummary.tone)}" role="${resultSummary.tone === 'error' ? 'alert' : 'status'}" data-batch-result>
          <div class="platform-batch-result-head">
            <strong>${esc(resultSummary.headline)}</strong>
            <button type="button" class="platform-batch-result-close" data-batch-action="dismiss-result" aria-label="${esc(t('common.close') || 'Close')}">×</button>
          </div>
          ${resultSummary.failures?.length
            ? `<ul class="platform-batch-failure-list">${resultSummary.failures.map(f => `<li><strong>${esc(f.name)}</strong>：${esc(f.error)}</li>`).join('')}</ul>`
            : ''}
          ${resultSummary.openclawTouched
            ? `<p class="form-hint">${esc(text('openclawReloadHint'))}</p>`
            : ''}
        </div>`
      : ''

    let bodyHtml = ''
    if (loading && !apps.length) {
      bodyHtml = `<div class="platform-batch-loading" role="status">${SW_SPINNER_SVG}<span>${esc(text('loading'))}</span></div>`
    } else if (loadError && !apps.length) {
      bodyHtml = `<div class="platform-feedback platform-error" role="alert"><p>${esc(text('loadFailed', { error: loadError }))}</p><button type="button" class="btn btn-secondary btn-sm" data-batch-action="refresh">${esc(t('common.retry'))}</button></div>`
    } else if (!installedApps.length) {
      bodyHtml = `<div class="platform-batch-empty">
        <p>${esc(text('emptyInstalled'))}</p>
        <a class="btn btn-primary btn-sm" href="#/apps">${esc(text('goAppsToInstall'))}</a>
      </div>`
    } else {
      bodyHtml = `<div class="platform-batch-grid" data-batch-installed-list>
        ${installedApps.map(app => renderToolRow(app, targetModel)).join('')}
      </div>`
    }

    const uninstalledToggleHtml = uninstalledApps.length
      ? `<div class="platform-batch-uninstalled-wrap">
          <button type="button" class="platform-text-button platform-batch-uninstalled-toggle" data-batch-action="toggle-uninstalled" aria-expanded="${showUninstalled ? 'true' : 'false'}">
            ${esc(text(showUninstalled ? 'hideUninstalled' : 'showUninstalled', { count: uninstalledApps.length }))}
          </button>
          ${showUninstalled
            ? `<div class="platform-batch-grid platform-batch-grid-muted" data-batch-uninstalled-list>${uninstalledApps.map(app => renderToolRow(app, targetModel)).join('')}</div>`
            : ''}
        </div>`
      : ''

    element.setAttribute('aria-busy', String(loading || busy))
    element.innerHTML = `
      <div class="platform-batch-head">
        <div class="platform-batch-head-id">
          ${renderOfficialBrandIcon(30)}
          <div class="platform-batch-head-copy">
            <div class="platform-batch-head-title-row">
              <h2>${esc(text('title'))}</h2>
              ${installedApps.length ? `<span class="platform-batch-count-badge">${esc(text('connectedSummary', { connected: connectedApps.length, total: installedApps.length }))}</span>` : ''}
            </div>
            <p>${esc(text('subtitle'))}</p>
          </div>
        </div>
        <div class="platform-batch-head-meta">
          ${routerBadge}
          <button type="button" class="btn btn-secondary btn-sm" data-batch-action="refresh" ${loading || busy ? 'disabled' : ''}>${esc(text('refresh'))}</button>
        </div>
      </div>

      <div class="platform-batch-toolbar">
        <div class="platform-batch-model-box">
          <label class="platform-batch-model-label" for="batch-official-model">${esc(text('modelLabel'))}</label>
          <select id="batch-official-model" class="sw-select sw-mono" data-batch-model-select aria-label="${esc(text('modelLabel'))}" ${busy ? 'disabled' : ''}>
            <option value="" ${selectedModel === '' ? 'selected' : ''}>${esc(defaultOptLabel)}</option>
            ${models.map(m => {
              const label = m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id
              return `<option value="${esc(m.id)}" ${selectedModel === m.id ? 'selected' : ''}>${esc(label)}</option>`
            }).join('')}
          </select>
        </div>

        <div class="platform-batch-pills" role="group">
          <button type="button" class="platform-batch-pill-btn ${installedApps.length && selectedCount === installedApps.length ? 'is-active' : ''}" data-batch-select="all" ${busy || !installedApps.length ? 'disabled' : ''}>${esc(text('selectAllInstalled', { count: installedApps.length }))}</button>
          <button type="button" class="platform-batch-pill-btn ${unconnectedApps.length && selectedCount === unconnectedApps.length && unconnectedApps.every(a => selectedIds.has(a.id)) ? 'is-active' : ''}" data-batch-select="unconnected" ${busy || !unconnectedApps.length ? 'disabled' : ''}>${esc(text('selectUnconnected', { count: unconnectedApps.length }))}</button>
          <button type="button" class="platform-batch-pill-btn" data-batch-select="clear" ${busy || selectedCount === 0 ? 'disabled' : ''}>${esc(text('clearSelection'))}</button>
        </div>

        <div class="platform-batch-cta-row">
          <button type="button" class="btn btn-primary btn-sm platform-batch-apply-btn" data-batch-action="apply-selected" ${busy || selectedCount === 0 ? 'disabled' : ''}>
            ${busy && inlineProgress?.mode === 'connect' ? SW_SPINNER_SVG : ''}
            <span>${esc(text('applySelected', { count: selectedCount }))}</span>
          </button>
          ${connectedApps.length
            ? `<button type="button" class="btn btn-secondary btn-sm platform-batch-sync-btn ${outOfSyncCount > 0 ? 'is-highlighted' : ''}" data-batch-action="sync-connected-model" ${busy ? 'disabled' : ''}>
                ${busy && inlineProgress?.mode === 'sync' ? SW_SPINNER_SVG : ''}
                <span>${esc(text('syncConnectedModel', { count: connectedApps.length }))}</span>
              </button>`
            : ''}
        </div>
      </div>

      ${progressHtml}
      ${resultHtml}
      ${bodyHtml}
      ${uninstalledToggleHtml}

      <p class="form-hint platform-batch-foot-hint">${esc(text('backupSafeHint'))}</p>
    `

    enhanceSwSelects(element)
  }

  async function runBatchApply(targetApps, { mode = 'connect', triggerBtn = null } = {}) {
    if (busy || !targetApps.length) return
    const account = getPlatformAccount()
    const models = extractOfficialModels(account)
    const targetModel = resolveTargetModel(models)

    busy = true
    resultSummary = null
    inlineProgress = {
      current: 0,
      total: targetApps.length,
      appName: targetApps[0]?.name || targetApps[0]?.id || '',
      mode,
    }
    draw()

    const tracker = swProgress.trackAction({
      title: text(mode === 'sync' ? 'progressSyncTitle' : 'progressTitle'),
      detail: text(mode === 'sync' ? 'progressSyncItem' : 'progressItem', {
        current: 1,
        total: targetApps.length,
        name: targetApps[0]?.name || targetApps[0]?.id || '',
      }),
      showImmediately: true,
    })

    const succeeded = []
    const failures = []

    const execute = async () => {
      for (let i = 0; i < targetApps.length; i += 1) {
        if (disposed) break
        const app = targetApps[i]
        const displayName = app.name || app.id
        inlineProgress = { current: i + 1, total: targetApps.length, appName: displayName, mode }
        tracker?.update?.({
          detail: text(mode === 'sync' ? 'progressSyncItem' : 'progressItem', {
            current: i + 1,
            total: targetApps.length,
            name: displayName,
          }),
          percent: Math.round((i / targetApps.length) * 100),
        })
        draw()

        try {
          await api.switchAppApply({
            appId: app.id,
            routeMode: 'router',
            providerId: OFFICIAL_PROVIDER_ID,
            modelId: targetModel,
            officialFallback: false,
          })
          succeeded.push(app)
        } catch (err) {
          failures.push({
            id: app.id,
            name: displayName,
            error: err?.message || String(err),
          })
        }
      }
    }

    try {
      await withButtonLoading(triggerBtn, execute, {
        silentProgress: true,
        loadingText: text(mode === 'sync' ? 'progressSyncTitle' : 'progressTitle'),
      })
    } finally {
      inlineProgress = null
      busy = false
    }

    if (disposed) {
      tracker?.done?.()
      return
    }

    const openclawTouched = succeeded.some(a => a.id === 'openclaw')
    if (failures.length === 0) {
      const msg = text(mode === 'sync' ? 'syncSuccessAll' : 'successAll', { count: succeeded.length })
      resultSummary = { tone: 'success', headline: msg, failures: [], openclawTouched }
      tracker?.done?.(msg)
      toast(msg, 'success')
      // 全部接入成功后自动取消已完成工具的勾选，保留未接入态清爽
      if (mode === 'connect') {
        userTouchedSelection = false
      }
    } else if (succeeded.length > 0) {
      const msg = text('partialResult', { succeeded: succeeded.length, failed: failures.length })
      resultSummary = { tone: 'warning', headline: msg, failures, openclawTouched }
      tracker?.done?.(msg)
      toast(msg, 'warning')
    } else {
      const msg = text('partialResult', { succeeded: 0, failed: failures.length })
      resultSummary = { tone: 'error', headline: msg, failures, openclawTouched: false }
      tracker?.error?.(failures[0]?.error || msg)
      toast(failures[0] ? text('singleFailed', { name: failures[0].name, error: failures[0].error }) : msg, 'error')
    }

    await refreshApps({ silent: true })
  }

  async function runSingleApply(appId, triggerBtn) {
    if (busy) return
    const app = getInstalledApps().find(a => a.id === appId)
    if (!app) return
    const wasOfficial = isAppOfficialConnected(app)
    const account = getPlatformAccount()
    const targetModel = resolveTargetModel(extractOfficialModels(account))
    const displayName = app.name || app.id

    busy = true
    resultSummary = null

    try {
      await withButtonLoading(triggerBtn, async () => {
        await api.switchAppApply({
          appId: app.id,
          routeMode: 'router',
          providerId: OFFICIAL_PROVIDER_ID,
          modelId: targetModel,
          officialFallback: false,
        })
      }, {
        appId: app.id,
        glyph: app.glyph || '',
        progressTitle: text(wasOfficial ? 'syncOne' : 'connectOne') + ' · ' + displayName,
      })
      if (disposed) return
      const msg = text(wasOfficial ? 'singleSyncSuccess' : 'singleSuccess', { name: displayName })
      resultSummary = { tone: 'success', headline: msg, failures: [], openclawTouched: app.id === 'openclaw' }
      toast(msg, 'success')
    } catch (err) {
      if (disposed) return
      const errText = err?.message || String(err)
      const msg = text('singleFailed', { name: displayName, error: errText })
      resultSummary = { tone: 'error', headline: msg, failures: [{ id: app.id, name: displayName, error: errText }], openclawTouched: false }
      toast(msg, 'error')
    } finally {
      busy = false
    }

    if (!disposed) {
      await refreshApps({ silent: true })
    }
  }

  function onChange(event) {
    if (disposed) return
    const modelSel = event.target?.closest?.('[data-batch-model-select]')
    if (modelSel) {
      selectedModel = String(modelSel.value || '')
      draw()
      return
    }
    const checkbox = event.target?.closest?.('[data-batch-check]')
    if (checkbox) {
      const appId = checkbox.dataset.batchCheck
      userTouchedSelection = true
      if (checkbox.checked) selectedIds.add(appId)
      else selectedIds.delete(appId)
      draw()
    }
  }

  function onClick(event) {
    if (disposed) return
    const actionBtn = event.target?.closest?.('[data-batch-action]')
    if (actionBtn) {
      const action = actionBtn.dataset.batchAction
      if (action === 'refresh') {
        void refreshApps()
        return
      }
      if (action === 'toggle-uninstalled') {
        showUninstalled = !showUninstalled
        draw()
        return
      }
      if (action === 'dismiss-result') {
        resultSummary = null
        draw()
        return
      }
      if (action === 'apply-selected') {
        const targets = getInstalledApps().filter(a => selectedIds.has(a.id))
        void runBatchApply(targets, { mode: 'connect', triggerBtn: actionBtn })
        return
      }
      if (action === 'sync-connected-model') {
        const targets = getInstalledApps().filter(isAppOfficialConnected)
        void runBatchApply(targets, { mode: 'sync', triggerBtn: actionBtn })
        return
      }
    }

    const selectBtn = event.target?.closest?.('[data-batch-select]')
    if (selectBtn) {
      const mode = selectBtn.dataset.batchSelect
      const installedApps = getInstalledApps()
      userTouchedSelection = true
      selectedIds.clear()
      if (mode === 'all') {
        installedApps.forEach(a => selectedIds.add(a.id))
      } else if (mode === 'unconnected') {
        installedApps.filter(a => !isAppOfficialConnected(a)).forEach(a => selectedIds.add(a.id))
      }
      draw()
      return
    }

    const singleBtn = event.target?.closest?.('[data-batch-apply-one]')
    if (singleBtn) {
      void runSingleApply(singleBtn.dataset.batchApplyOne, singleBtn)
      return
    }

    // 点击已安装工具行的非交互区域亦可切换勾选，提升桌面端操作顺手度
    if (!busy && !event.target?.closest?.('a, button, input, label')) {
      const row = event.target?.closest?.('[data-batch-app-row]')
      if (row && !row.classList?.contains('is-uninstalled')) {
        const appId = row.dataset.batchAppRow
        if (appId) {
          userTouchedSelection = true
          if (selectedIds.has(appId)) selectedIds.delete(appId)
          else selectedIds.add(appId)
          draw()
        }
      }
    }
  }

  element.addEventListener('change', onChange)
  element.addEventListener('click', onClick)

  const offAccount = onPlatformAccountChange(account => {
    if (disposed) return
    const nextKey = getBoundKey(account)
    if (!nextKey) {
      lastBoundKey = ''
      apps = []
      routerInfo = null
      loadError = ''
      selectedIds.clear()
      userTouchedSelection = false
      resultSummary = null
      draw()
      return
    }
    if (nextKey !== lastBoundKey) {
      lastBoundKey = nextKey
      void refreshApps()
    } else {
      draw()
    }
  })

  const offLang = onLangChange(() => {
    if (!disposed) draw()
  })

  const onSwitchUpdated = () => {
    if (!disposed && lastBoundKey) void refreshApps({ silent: true })
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('clawpanel:switch-updated', onSwitchUpdated)
  }

  const initialAccount = getPlatformAccount()
  lastBoundKey = getBoundKey(initialAccount)
  draw()
  if (lastBoundKey) {
    void refreshApps()
  }

  return {
    element,
    refresh: () => refreshApps(),
    destroy() {
      disposed = true
      loadVersion += 1
      closeAllSwSelects(false)
      element.removeEventListener('change', onChange)
      element.removeEventListener('click', onClick)
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('clawpanel:switch-updated', onSwitchUpdated)
      }
      offAccount()
      offLang()
    },
  }
}
