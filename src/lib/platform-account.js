/** 官网账户的非秘密视图。桌面端由原生层持有凭据，Web 端由本机 Node 保险库持有凭据。 */
import { api, isTauriRuntime, safeTauriListen } from './tauri-api.js'
import { getLang, t } from './i18n.js'

let snapshot = { epoch: 0, phase: 'guest', supported: undefined, member: null, pendingRequests: [], models: [], dailyAllowance: null }
let initializing = null
let refreshing = null
let mutation = 0
// 原生事件可能先于对应IPC返回；旧返回不能回滚已观察到的同epoch状态。
let snapshotEventRevision = 0
let lastRefresh = 0
const refreshInterval = 5000
let returnRefreshInstallation = null
let returnActivation = 0
let webPollTimer = null
let webPollingActive = false
const listeners = new Set()
const eventListeners = new Set()
const terminal = state => ['settled', 'released'].includes(state)

let publicOffer = null
let publicOfferLoading = null
const publicOfferListeners = new Set()
const unavailableOffer = () => ({ status: 'unavailable', registration_rewards_enabled: false, simulation: false, offer: null, server_time: null })

function normalizePublicOffer(value) {
  if (!value || !['offered', 'not_open', 'unavailable'].includes(value.status)
    || typeof value.registration_rewards_enabled !== 'boolean' || typeof value.simulation !== 'boolean') return unavailableOffer()
  const result = { status: value.status, registration_rewards_enabled: value.registration_rewards_enabled, simulation: value.simulation, offer: null, server_time: typeof value.server_time === 'string' ? value.server_time : null }
  if (result.status !== 'offered' || !result.registration_rewards_enabled && !result.simulation) {
    if (result.status === 'offered') result.status = 'not_open'
    return result
  }
  const entry = value.offer
  const hasHours = entry && Object.hasOwn(entry, 'valid_hours')
  const duration = hasHours ? entry.valid_hours : entry?.valid_days
  if (!entry || typeof entry.amount_micro_cny !== 'string' || !/^\d{1,32}$/.test(entry.amount_micro_cny)
    || BigInt(entry.amount_micro_cny) > 1000000000000n
    || !Number.isSafeInteger(duration) || duration < 1 || duration > (hasHours ? 720 : 30)
    || !Array.isArray(entry.models) || entry.models.length < 1 || entry.models.length > 64
    || entry.models.some(model => !model || typeof model.id !== 'string' || !/^official\/[a-z0-9][a-z0-9_-]{0,63}$/.test(model.id)
      || typeof model.display_name !== 'string' || !model.display_name.trim() || [...model.display_name].length > 128 || /\p{Cc}/u.test(model.display_name))
    || new Set(entry.models.map(model => model.id)).size !== entry.models.length) return unavailableOffer()
  result.offer = { amount_micro_cny: BigInt(entry.amount_micro_cny).toString(), valid_days: hasHours ? Math.ceil(duration / 24) : duration, ...(hasHours ? { valid_hours: duration } : {}), models: entry.models.map(model => ({ id: model.id, display_name: model.display_name || model.id })) }
  return result
}

export function getPlatformPublicOffer() { return publicOffer }
export function onPlatformPublicOfferChange(listener) { publicOfferListeners.add(listener); return () => publicOfferListeners.delete(listener) }
function notifyPublicOffer() { for (const listener of publicOfferListeners) { try { listener(publicOffer) } catch {} } }

export function loadPlatformPublicOffer() {
  if (publicOfferLoading) return publicOfferLoading
  publicOffer = null
  publicOfferLoading = Promise.resolve()
    .then(() => initPlatformAccount())
    .then(() => isPlatformSupported() ? api.platformPublicBenefits() : null)
    .then(value => normalizePublicOffer(value?.registrationOffer), () => unavailableOffer())
    .then(value => { publicOffer = value; notifyPublicOffer(); return value })
    .finally(() => { publicOfferLoading = null })
  notifyPublicOffer()
  return publicOfferLoading
}

export function isPlatformSupported() {
  return isTauriRuntime() || snapshot.supported === true
}

function stopWebPolling() {
  webPollingActive = false
  if (webPollTimer) {
    clearTimeout(webPollTimer)
    webPollTimer = null
  }
}

function syncWebPolling(state = snapshot) {
  if (isTauriRuntime() || state?.supported !== true) {
    stopWebPolling()
    return
  }
  if (['authorizing', 'binding', 'reauthorizing'].includes(state.phase)) {
    if (webPollingActive) return
    webPollingActive = true
    const scheduleNext = () => {
      if (!webPollingActive) return
      webPollTimer = setTimeout(async () => {
        webPollTimer = null
        if (!webPollingActive) return
        try {
          const version = mutation
          const eventVersion = snapshotEventRevision
          const latest = await api.platformSnapshot()
          if (version === mutation && eventVersion === snapshotEventRevision && latest?.supported === true) {
            applySnapshot(latest)
          }
        } catch {}
        if (webPollingActive && ['authorizing', 'binding', 'reauthorizing'].includes(snapshot.phase)) {
          scheduleNext()
        } else {
          stopWebPolling()
        }
      }, 1500)
    }
    scheduleNext()
  } else {
    stopWebPolling()
  }
}

function safeAuthorizeUrl(rawUrl, phase) {
  if (!['authorizing', 'binding', 'reauthorizing'].includes(phase) || typeof rawUrl !== 'string' || !rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

export function formatCredits(value) {
  if (!/^-?\d+$/.test(String(value ?? ''))) return '—'
  const amount = BigInt(value)
  const absolute = amount < 0n ? -amount : amount
  const fraction = String(absolute % 10000n).padStart(4, '0').replace(/0+$/, '')
  return `${amount < 0n ? '-' : ''}${absolute / 10000n}${fraction ? `.${fraction}` : ''}`
}

export function displayPlanName(member = {}, lang = getLang()) {
  return member.plan_id === 'free' && member.plan_display_name === '免费用户'
    ? (lang.startsWith('zh') ? '免费用户' : 'Free users')
    : (member.plan_display_name || '—')
}

export function trialPresentation(trial) {
  const known = ['not_eligible', 'disabled', 'delivery_disabled', 'pending_delivery', 'pending_budget', 'pending_review', 'configuration_unavailable', 'issued', 'expired', 'unavailable']
  const status = known.includes(trial?.status) ? trial.status : 'unavailable'
  return { status, label: t(`platform.trial.${status}`), amount: formatCredits(trial?.amount_micro_cny), issued: status === 'issued', simulated: trial?.simulated === true }
}

/** 归一化每日签到状态；缺失或越界字段回退到安全默认值，旧快照不会被误判为可领取。 */
export function dailyAllowancePresentation(allowance) {
  const status = ['eligible', 'issued', 'waiting', 'unavailable'].includes(allowance?.status) ? allowance.status : 'unavailable'
  return {
    enabled: allowance?.enabled === true,
    status,
    claimable: allowance?.claimable === true,
    claimEnabled: allowance?.claim_enabled !== false,
    bindingRequired: allowance?.binding_required === true,
    resetMode: allowance?.reset_mode === 'calendar_day' ? 'calendar_day' : 'rolling',
    amount: formatCredits(allowance?.amount_micro_cny),
    amountMicroCny: allowance?.amount_micro_cny || '0',
    streakDays: Number.isSafeInteger(allowance?.streak_days) && allowance.streak_days >= 0 ? allowance.streak_days : 0,
    totalClaims: Number.isSafeInteger(allowance?.total_claims) && allowance.total_claims >= 0 ? allowance.total_claims : 0,
    validHours: Number.isSafeInteger(allowance?.valid_hours) && allowance.valid_hours > 0 ? allowance.valid_hours : 24,
    intervalHours: Number.isSafeInteger(allowance?.interval_hours) && allowance.interval_hours > 0 ? allowance.interval_hours : 24,
    expiresAt: allowance?.expires_at || null,
    nextEligibleAt: allowance?.next_eligible_at || null,
    simulated: allowance?.simulated === true,
  }
}

/** 领取每日签到积分；返回快照时同步刷新钱包、额度与全部订阅者，并阻止在途旧刷新回滚。 */
export async function claimDailyAllowance() {
  await initPlatformAccount()
  const version = ++mutation
  const eventVersion = snapshotEventRevision
  const result = await api.platformClaimDailyAllowance()
  if (result?.snapshot && version === mutation && eventVersion === snapshotEventRevision) {
    applySnapshot(result.snapshot)
  }
  return result
}

export function platformErrorText(error) {
  const raw = typeof error === 'string' ? error : error?.code || error?.error?.code || error?.message || ''
  const rawCode = typeof raw === 'string' ? raw : ''
  const aliases = { platform_reauthorization_required: 'reauth_required', platform_authorization_timeout: 'connection_expired', platform_authorization_denied: 'access_denied', official_request_recovery_required: 'request_pending', official_request_id_unknown: 'outcome_unknown', platform_stream_incomplete: 'outcome_unknown', platform_stream_error: 'outcome_unknown', platform_response_incomplete: 'outcome_unknown', platform_storage_corrupt: 'storage_unavailable', platform_revocation_pending: 'revocation_pending' }
  const code = aliases[rawCode] || rawCode.replace(/^platform_/, '')
  // 402 余额不足但今日签到可领时，优先引导用户先签到，再考虑自有 Key。
  if (code === 'insufficient_credit' && snapshot?.dailyAllowance?.claimable === true) {
    return t('platform.errors.insufficient_credit_can_checkin', { amount: formatCredits(snapshot.dailyAllowance.amount_micro_cny) })
  }
  const key = `platform.errors.${code}`
  const translated = t(key)
  // 未知错误码保留原文，便于定位“官方服务暂不可用”背后的真实原因。
  return translated === key ? (code ? `${t('platform.errors.unavailable')} (${code})` : t('platform.errors.unavailable')) : translated
}

export function getPlatformAccount() { return snapshot }
export function onPlatformAccountChange(listener) { listeners.add(listener); return () => listeners.delete(listener) }
export function onPlatformEvent(listener) { eventListeners.add(listener); return () => eventListeners.delete(listener) }

function applySnapshot(value) {
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.epoch) || value.epoch < snapshot.epoch) return
  if (value.epoch !== snapshot.epoch) lastRefresh = 0
  // 只接收公开字段，未知扩展不写浏览器存储或日志。
  const next = {}
  for (const key of ['epoch', 'phase', 'supported', 'debugLocalOnly', 'origin', 'member', 'entitlements', 'trial', 'wallet', 'grants', 'usage', 'models', 'binding', 'platformStatus', 'benefits', 'revocationPending', 'error', 'updatedAt', 'pendingRequests']) {
    if (key in value) next[key] = value[key]
  }
  // 每日签到快照仅在为非数组对象时保留；旧后端缺省或异常数组时显式清空，避免残留过期可领状态。
  next.dailyAllowance = value.dailyAllowance && typeof value.dailyAllowance === 'object' && !Array.isArray(value.dailyAllowance) ? value.dailyAllowance : null
  if (!isTauriRuntime() && !Object.hasOwn(next, 'supported')) {
    next.supported = snapshot.supported === true
  }
  next.authorizeUrl = safeAuthorizeUrl(value.authorizeUrl, next.phase || snapshot.phase)
  if (value.connection && typeof value.connection === 'object') {
    const connection = {}
    for (const key of ['connection_id', 'status', 'expires_at', 'poll_interval_seconds']) {
      if (key in value.connection && ['string', 'number'].includes(typeof value.connection[key])) connection[key] = value.connection[key]
    }
    next.connection = connection
  }
  // 同一交易的旧响应或轮询可能省略初次确认码，不能抹掉仍有效的核对信息。
  const previousBinding = snapshot.binding
  const incomingBinding = next.binding
  const bindingContinues = value.epoch === snapshot.epoch && ['binding', 'reauthorizing'].includes(next.phase)
    && ['binding', 'reauthorizing'].includes(snapshot.phase)
    && previousBinding?.intent_id && Date.parse(previousBinding.expires_at) > Date.now()
    && (!incomingBinding?.intent_id || incomingBinding.intent_id === previousBinding.intent_id)
    && ['pending', 'approved'].includes(incomingBinding?.status || previousBinding.status)
  if (bindingContinues) {
    next.binding = { ...previousBinding }
    for (const [key, field] of Object.entries(incomingBinding || {})) if (field !== null && field !== undefined && field !== '') next.binding[key] = field
  }
  if (Array.isArray(next.pendingRequests)) next.pendingRequests = next.pendingRequests.map(item => {
    const request = {}
    for (const key of ['operationId', 'requestId', 'state', 'epoch', 'replyComplete', 'cancellationRequested', 'admissionRejected', 'preDispatch']) {
      if (key in item) request[key] = item[key]
    }
    return request
  })
  snapshot = { phase: 'guest', member: null, pendingRequests: [], models: [], ...next }
  syncWebPolling(snapshot)
  for (const listener of listeners) { try { listener(snapshot) } catch {} }
}

export async function initPlatformAccount() {
  if (!isTauriRuntime()) {
    if (!initializing) initializing = (async () => {
      try {
        const value = await api.platformSnapshot()
        if (value && value.supported === true) {
          applySnapshot(value)
        } else {
          snapshot = { ...snapshot, supported: false }
          for (const listener of listeners) { try { listener(snapshot) } catch {} }
        }
      } catch {
        snapshot = { ...snapshot, supported: false }
        for (const listener of listeners) { try { listener(snapshot) } catch {} }
      }
      return snapshot
    })()
    return initializing
  }
  if (!initializing) initializing = (async () => {
    await safeTauriListen('platform-event', event => {
      const payload = event.payload || event
      if (!Number.isSafeInteger(payload.epoch) || payload.epoch < snapshot.epoch) return
      if (payload.type === 'snapshot') {
        if (Number.isSafeInteger(payload.data?.epoch) && payload.data.epoch >= snapshot.epoch) snapshotEventRevision++
        applySnapshot(payload.data)
      }
      for (const listener of eventListeners) { try { listener(payload) } catch {} }
    })
    const eventVersion = snapshotEventRevision
    const value = await api.platformSnapshot()
    if (eventVersion === snapshotEventRevision) applySnapshot(value)
    return snapshot
  })().catch(error => { initializing = null; throw error })
  return initializing
}

export async function restorePlatformAccount() {
  await initPlatformAccount()
  if (!isPlatformSupported()) return snapshot
  const version = mutation
  const eventVersion = snapshotEventRevision
  const value = await api.platformRestore()
  if (version === mutation && eventVersion === snapshotEventRevision) applySnapshot(value)
  return snapshot
}

export async function refreshPlatformAccount({ force = false } = {}) {
  await initPlatformAccount()
  if (!isPlatformSupported() || !['logged_in', 'binding', 'bound'].includes(snapshot.phase)) return snapshot
  if (refreshing?.epoch === snapshot.epoch) return refreshing.promise
  if (!force && Date.now() - lastRefresh < refreshInterval) return snapshot
  const version = mutation
  const eventVersion = snapshotEventRevision
  lastRefresh = Date.now()
  const flight = { epoch: snapshot.epoch, activation: returnActivation, promise: null }
  flight.promise = api.platformRefresh().then(value => {
    if (version === mutation && eventVersion === snapshotEventRevision) applySnapshot(value)
    return snapshot
  }).finally(() => { if (refreshing === flight) refreshing = null })
  refreshing = flight
  return flight.promise
}

/** 合并 DOM 与当前原生窗口的返回通知；冷却中的返回保留一次补刷。 */
export function installPlatformAccountReturnRefresh() {
  if (!isTauriRuntime() && snapshot.supported === false) return () => {}
  if (returnRefreshInstallation) return returnRefreshInstallation
  let disposed = false
  let timer = null
  let pendingEpoch = null
  let nativeFocused = null
  let unlistenNative = null
  let away = false
  let waitingFlight = null
  const canRefresh = () => !disposed && !document.hidden && nativeFocused !== false
    && isPlatformSupported()
    && ['logged_in', 'binding', 'bound'].includes(snapshot.phase)
  const clearPending = () => {
    clearTimeout(timer)
    timer = null
    pendingEpoch = null
    waitingFlight = null
  }
  const flush = () => {
    timer = null
    if (!canRefresh() || pendingEpoch !== snapshot.epoch) return clearPending()
    if (refreshing?.epoch === snapshot.epoch) {
      const flight = refreshing
      if (flight.activation === returnActivation) return clearPending()
      // 离开前开始的读取可能已取到旧值，等其结束后仍需补读。
      if (waitingFlight === flight) return
      waitingFlight = flight
      const resume = () => {
        if (waitingFlight !== flight) return
        waitingFlight = null
        flush()
      }
      void flight.promise.then(resume, resume)
      return
    }
    const remaining = refreshInterval - (Date.now() - lastRefresh)
    if (remaining > 0) {
      timer = setTimeout(flush, remaining)
      return
    }
    clearPending()
    void refreshPlatformAccount().catch(() => {})
  }
  const onReturn = () => {
    if (!canRefresh()) return clearPending()
    if (away) { returnActivation++; away = false }
    if (refreshing?.epoch === snapshot.epoch && refreshing.activation === returnActivation) return clearPending()
    if (timer !== null || waitingFlight) return
    pendingEpoch = snapshot.epoch
    // 给同次激活的 DOM、可见性及原生事件留出合并窗口。
    timer = setTimeout(flush, Math.max(100, refreshInterval - (Date.now() - lastRefresh)))
  }
  const onAway = () => { away = true; clearPending() }
  const onVisibility = () => { document.hidden ? onAway() : onReturn() }
  const unsubscribeAccount = onPlatformAccountChange(() => {
    if (pendingEpoch !== snapshot.epoch || !canRefresh()) clearPending()
  })
  window.addEventListener('focus', onReturn)
  window.addEventListener('blur', onAway)
  document.addEventListener('visibilitychange', onVisibility)
  // SDK 在 Window target 上监听 focus/blur；不使用 app 全局监听冒充窗口事件。
  if (isTauriRuntime()) {
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().onFocusChanged(event => {
      if (disposed) return
      nativeFocused = event.payload === true
      nativeFocused ? onReturn() : onAway()
    })).then(unlisten => {
      if (disposed) unlisten()
      else unlistenNative = unlisten
    }).catch(() => {})
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    clearPending()
    window.removeEventListener('focus', onReturn)
    window.removeEventListener('blur', onAway)
    document.removeEventListener('visibilitychange', onVisibility)
    unsubscribeAccount()
    unlistenNative?.()
    if (returnRefreshInstallation === dispose) returnRefreshInstallation = null
  }
  returnRefreshInstallation = dispose
  return dispose
}

export async function platformAccountAction(action, options = {}) {
  await initPlatformAccount()
  const version = ++mutation
  const eventVersion = snapshotEventRevision
  const language = getLang().startsWith('zh') ? 'zh' : 'en'
  const actions = {
    login: () => api.platformLogin({ language, ...(options.deviceName ? { deviceName: options.deviceName } : {}) }),
    'login-cancel': () => api.platformLoginCancel(),
    bind: () => api.platformBind(options.deviceName || (isTauriRuntime() ? 'ClawPanel Desktop' : 'ClawPanel Web'), { language }),
    logout: () => api.platformLogout(options.localOnly === true),
    unlink: () => api.platformUnbind(),
  }
  if (!actions[action]) throw new Error('invalid_action')
  const value = await actions[action]()
  if (version === mutation && eventVersion === snapshotEventRevision) applySnapshot(value)
  return snapshot
}

export async function openPlatformMember(section = 'account') {
  await initPlatformAccount()
  if (!isPlatformSupported()) throw new Error('desktop_required')
  const result = await api.platformOpenMember(section === 'referrals' ? 'referrals' : 'account')
  if (!isTauriRuntime() && result?.url && typeof window !== 'undefined') {
    window.open(result.url, '_blank', 'noopener,noreferrer')
  }
  return result
}

export function pendingPlatformRequests() {
  return (snapshot.pendingRequests || []).filter(item => !terminal(item.state))
}

export async function loadPlatformModels(modelId = '') {
  await initPlatformAccount()
  const epoch = snapshot.epoch
  const result = await api.platformModels(modelId)
  if (epoch !== snapshot.epoch) throw new Error('account_changed')
  const models = Array.isArray(result) ? result : result.data || []
  snapshot = { ...snapshot, models }
  for (const listener of listeners) { try { listener(snapshot) } catch {} }
  return models
}

export async function recoverPlatformRequest(operationId) {
  const epoch = snapshot.epoch
  let state
  try { state = await api.platformRecover(operationId) }
  finally { if (epoch === snapshot.epoch) await refreshPlatformAccount({ force: true }).catch(() => {}) }
  if (epoch !== snapshot.epoch) throw new Error('account_changed')
  return state
}

/** 一次逻辑请求只发一次。重试和 nonce 协商仅在原生边界内处理。 */
export async function sendPlatformRequest(body, { onDelta, onRequest, signal } = {}) {
  await initPlatformAccount()
  if (snapshot.phase !== 'bound') throw new Error('binding_required')
  if (pendingPlatformRequests().length) throw new Error('request_pending')
  const epoch = snapshot.epoch
  const operationId = crypto.randomUUID().replaceAll('-', '_')
  let unsubscribe
  let unsubscribeAccount
  let timer
  let complete = false
  let cancellationRequested = false
  const result = new Promise((resolve, reject) => {
    const finish = (error, value) => {
      if (complete) return
      complete = true
      clearTimeout(timer)
      unsubscribe?.()
      unsubscribeAccount?.()
      signal?.removeEventListener('abort', cancel)
      error ? reject(error) : resolve(value)
    }
    const cancel = () => {
      if (cancellationRequested || complete) return
      cancellationRequested = true
      api.platformCancel(operationId).then(state => onRequest?.({ operationId, ...state, cancellationRequested: true })).catch(() => onRequest?.({ operationId, cancellationRequested: true }))
    }
    unsubscribeAccount = onPlatformAccountChange(value => {
      if (value.epoch !== epoch) finish(new Error('account_changed'))
    })
    unsubscribe = onPlatformEvent(async event => {
      if (event.epoch !== epoch || event.operationId !== operationId || complete) return
      if (event.type === 'request') onRequest?.({ operationId, requestId: event.requestId, ...event.data })
      if (event.type === 'delta') onDelta?.(event.data)
      if (event.type === 'complete' || event.type === 'error') {
        const replyComplete = event.type === 'complete' && event.data?.replyComplete !== false
        let request
        try { request = await recoverPlatformRequest(operationId) } catch {}
        if (snapshot.epoch !== epoch) return finish(new Error('account_changed'))
        onRequest?.({ operationId, ...request, replyComplete })
        if (event.type === 'error') {
          const code = request?.state === 'settled' && !replyComplete ? 'reply_incomplete' : event.data?.code || 'outcome_unknown'
          return finish(Object.assign(new Error(code), { code, request, operationId }))
        }
        if (!request || !terminal(request.state)) return finish(Object.assign(new Error('request_pending'), { request, operationId, responseData: event.data }))
        if (!replyComplete) return finish(Object.assign(new Error('reply_incomplete'), { request, operationId, responseData: event.data }))
        finish(null, { data: event.data, request, operationId })
      }
    })
    signal?.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => finish(Object.assign(new Error('outcome_unknown'), { operationId })), 125000)
    api.platformSend(operationId, body).then(async accepted => {
      if (accepted?.accepted === false) {
        let request
        try { request = await recoverPlatformRequest(operationId) } catch {}
        return finish(Object.assign(new Error('request_pending'), { operationId, request }))
      }
      onRequest?.({ operationId, state: 'dispatching' })
      if (signal?.aborted) cancel()
    }).catch(error => finish(error))
  })
  return result
}
