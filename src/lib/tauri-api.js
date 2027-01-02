/**
 * Tauri API 封装层
 * Tauri 环境用 invoke，Web 模式走 dev-api 后端
 */

import { t } from './i18n.js'

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'

export function isTauriRuntime() {
  return !!window.__TAURI_INTERNALS__ || !!window.__TAURI__ || window.location?.hostname === 'tauri.localhost'
}

/** 仅打开普通网页；桌面走既有shell能力，错误交给调用页显示。 */
export async function openExternalUrl(url) {
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new Error(t('common.operationFailed'))
  }
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-shell')
    return open(target.href)
  }
  return window.open(target.href, '_blank', 'noopener,noreferrer')
}

let _tauriListenFn = null
const _webChannelListeners = new Map()

/**
 * 安全订阅 Tauri 事件。Web 渠道操作订阅本地流式事件，其余返回 noop unsubscriber，
 * 避免动态 import `@tauri-apps/api/event` 时触碰
 * `window.__TAURI_INTERNALS__.transformCallback` 引发
 * "Cannot read properties of undefined" 报错（issue #256）。
 *
 * 用法：
 *   const unlisten = await safeTauriListen('hermes-install-log', e => ...)
 *   unlisten()  // 取消订阅
 */
export async function safeTauriListen(event, cb) {
  if (!isTauriRuntime()) {
    if (!event.startsWith('channel-action-')) return () => {}
    if (!_webChannelListeners.has(event)) _webChannelListeners.set(event, new Set())
    _webChannelListeners.get(event).add(cb)
    return () => _webChannelListeners.get(event)?.delete(cb)
  }
  if (!_tauriListenFn) {
    const mod = await import('@tauri-apps/api/event')
    _tauriListenFn = mod.listen
  }
  return _tauriListenFn(event, cb)
}

// 仅在 Node.js 后端实现的命令（Tauri Rust 不处理），强制走 webInvoke
const WEB_ONLY_CMDS = new Set([
  'instance_list', 'instance_add', 'instance_remove', 'instance_set_active',
  'instance_health_check', 'instance_health_all',
  'docker_info', 'docker_list_containers', 'docker_create_container',
  'docker_start_container', 'docker_stop_container', 'docker_restart_container',
  'docker_remove_container', 'docker_pull_image', 'docker_pull_status',
  'docker_list_images', 'docker_list_nodes', 'docker_add_node',
  'docker_remove_node', 'docker_cluster_overview',
  'get_deploy_mode',
])

let _invokeReady = null

async function getTauriInvoke() {
  if (!isTauriRuntime()) return null
  if (!_invokeReady) {
    _invokeReady = import('@tauri-apps/api/core').then(m => m.invoke)
  }
  return _invokeReady
}

// 简单缓存：避免页面切换时重复请求后端；引入单调世代号防止过期飞行中读回填脏数据
const _cache = new Map()
const _inflight = new Map() // in-flight 请求去重，防止缓存过期后同一命令并发 spawn 多个进程
let _cacheGen = 0
const CACHE_TTL = 15000 // 15秒

export function getCacheGeneration() {
  return _cacheGen
}

// 网络请求日志（用于调试）
const _requestLogs = []
const MAX_LOGS = 100

function logRequest(cmd, args, duration, cached = false) {
  const log = {
    timestamp: Date.now(),
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false, fractionalSecondDigits: 3 }),
    cmd,
    args: JSON.stringify(args),
    duration: duration ? `${duration}ms` : '-',
    cached
  }
  _requestLogs.push(log)
  if (_requestLogs.length > MAX_LOGS) {
    _requestLogs.shift()
  }
}

// 导出日志供调试页面使用
export function getRequestLogs() {
  return _requestLogs.slice()
}

export function clearRequestLogs() {
  _requestLogs.length = 0
}

function normalizeSiteLocale(locale) {
  const value = String(locale || '').trim().toLowerCase()
  return value.startsWith('zh') ? 'zh-CN' : 'en'
}

function cachedInvoke(cmd, args = {}, ttl = CACHE_TTL) {
  ensureTrayUpdateListener()
  const key = cmd + JSON.stringify(args)
  const cached = _cache.get(key)
  if (cached && Date.now() - cached.ts < ttl) {
    logRequest(cmd, args, 0, true)
    return Promise.resolve(cached.val)
  }
  // in-flight 去重：同一个 key 的请求正在执行中，复用同一个 Promise
  // 避免缓存过期瞬间多个调用者同时 spawn 进程（ARM 设备上的 CPU 爆满根因）
  if (_inflight.has(key)) {
    return _inflight.get(key)
  }
  const reqGen = _cacheGen
  const p = invoke(cmd, args).then(val => {
    if (reqGen === _cacheGen && _inflight.get(key) === p) {
      _cache.set(key, { val, ts: Date.now() })
    }
    if (_inflight.get(key) === p) _inflight.delete(key)
    return val
  }).catch(err => {
    if (_inflight.get(key) === p) _inflight.delete(key)
    throw err
  })
  _inflight.set(key, p)
  return p
}

// 清除指定命令的缓存（写操作后调用）并递增世代号
function invalidate(...cmds) {
  _cacheGen += 1
  if (!cmds.length) {
    _cache.clear()
    _inflight.clear()
    return
  }
  for (const [k] of _cache) {
    if (cmds.some(c => k.startsWith(c))) _cache.delete(k)
  }
  for (const [k] of _inflight) {
    if (cmds.some(c => k.startsWith(c))) _inflight.delete(k)
  }
}

let _trayCacheListenerStarted = false
function ensureTrayUpdateListener() {
  if (_trayCacheListenerStarted || typeof window === 'undefined') return
  const hasNativeBridge = isTauriRuntime() && typeof window.__TAURI_INTERNALS__?.transformCallback === 'function'
  const hasWindowEvents = typeof window.addEventListener === 'function'
  if (!hasNativeBridge && !hasWindowEvents) return
  _trayCacheListenerStarted = true
  if (hasNativeBridge) {
    safeTauriListen('switch://tray-updated', () => {
      invalidate(
        'switch_apps_status',
        'switch_providers_list',
        'switch_router_status',
        'switch_traffic_query',
        'switch_traffic_analytics',
        'switch_snapshots_list',
        'read_openclaw_config',
      )
    }).catch(() => {})
  }
  if (hasWindowEvents) {
    window.addEventListener('clawpanel:switch-updated', () => {
      invalidate(
        'switch_apps_status',
        'switch_providers_list',
        'switch_router_status',
        'switch_traffic_query',
        'switch_traffic_analytics',
        'switch_snapshots_list',
        'read_openclaw_config',
      )
    })
  }
}

// 导出 invalidate 供外部使用
export { invalidate }

// 官网账户与模型在桌面端走原生 platform_call，在 Web 端走受保护的 /__api/platform_*；正文及账户状态不进入通用请求日志。
async function platformInvoke(command, args = {}) {
  if (isTauriRuntime()) {
    const nativeInvoke = await getTauriInvoke()
    return nativeInvoke('platform_call', { command, args })
  }
  return webInvoke(`platform_${command}`, args)
}

// === 桌面/Web 通用远程 Headless 节点切换（Switch Hub 多机管控） ===
const REMOTE_NODES_KEY = 'clawpanel_switch_remote_nodes'
const ACTIVE_NODE_KEY = 'clawpanel_switch_active_node'

export function listSwitchRemoteNodes() {
  try {
    const raw = JSON.parse(localStorage.getItem(REMOTE_NODES_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter(n => n && n.id && n.url) : []
  } catch {
    return []
  }
}

export function getActiveSwitchNode() {
  try {
    const id = localStorage.getItem(ACTIVE_NODE_KEY) || 'local'
    if (id === 'local') return { id: 'local', name: '本机', url: '', token: '' }
    return listSwitchRemoteNodes().find(n => n.id === id) || { id: 'local', name: '本机', url: '', token: '' }
  } catch {
    return { id: 'local', name: '本机', url: '', token: '' }
  }
}

export function setActiveSwitchNode(id) {
  try {
    localStorage.setItem(ACTIVE_NODE_KEY, id || 'local')
  } catch {}
  invalidate()
  return getActiveSwitchNode()
}

export function saveSwitchRemoteNode({ id = '', name = '', url = '', token = '' } = {}) {
  const cleanUrl = String(url || '').trim().replace(/\/+$/, '')
  if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
    throw new Error('远程节点地址必须以 http:// 或 https:// 开头')
  }
  const cleanName = String(name || '').trim() || cleanUrl
  const list = listSwitchRemoteNodes()
  const nodeId = String(id || '').trim() || `node-${Date.now().toString(36)}`
  const next = { id: nodeId, name: cleanName, url: cleanUrl, token: String(token || '').trim() }
  const idx = list.findIndex(n => n.id === nodeId)
  if (idx >= 0) list[idx] = next
  else list.push(next)
  localStorage.setItem(REMOTE_NODES_KEY, JSON.stringify(list))
  return next
}

export function deleteSwitchRemoteNode(id) {
  const list = listSwitchRemoteNodes().filter(n => n.id !== id)
  localStorage.setItem(REMOTE_NODES_KEY, JSON.stringify(list))
  if (getActiveSwitchNode().id === id) setActiveSwitchNode('local')
  return list
}

// 仅在本地执行的 Switch 命令（绝不转发至远程 Headless 节点）
const LOCAL_ONLY_SWITCH_CMDS = new Set([
  'switch_open_terminal',
  'switch_list_terminals',
  'switch_save_preferred_terminal',
  'switch_get_lightweight_mode',
  'switch_set_lightweight_mode',
  'switch_app_launch',
])

// 应用生命周期命令需下载并安装包，转发至远程节点时放宽超时（15 分钟）
const LONG_RUNNING_SWITCH_CMDS = new Set([
  'switch_app_install',
  'switch_app_upgrade',
  'switch_app_reinstall',
  'switch_app_uninstall',
])

// 实时进度轮询命令采用短超时（5 秒），避免网络抖动阻塞轮询
const SHORT_TIMEOUT_SWITCH_CMDS = new Set([
  'switch_app_lifecycle_progress',
])

// 生命周期操作前后各清一次状态缓存：避免安装期间轮询回填的旧状态在完成后残留
function switchLifecycleInvoke(cmd, arg) {
  const appId = typeof arg === 'string' ? arg : (arg?.appId || '')
  invalidate('switch_apps_status')
  return invoke(cmd, { appId }).finally(() => invalidate('switch_apps_status'))
}

async function remoteSwitchInvoke(node, cmd, args) {
  const headers = { 'Content-Type': 'application/json' }
  if (node.token) headers.Authorization = `Bearer ${node.token}`
  const fetchOpts = {
    method: 'POST',
    headers,
    credentials: 'omit',
    body: JSON.stringify(args || {}),
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    const baseTimeout = LONG_RUNNING_SWITCH_CMDS.has(cmd) ? 15 * 60 * 1000 : 15000
    fetchOpts.signal = AbortSignal.timeout(SHORT_TIMEOUT_SWITCH_CMDS.has(cmd) ? 5000 : baseTimeout)
  }
  let resp
  try {
    resp = await fetch(`${node.url.replace(/\/+$/, '')}/__api/${cmd}`, fetchOpts)
  } catch (err) {
    throw new Error(`远程节点 [${node.name}] 无法连接：${err?.message || String(err)}`)
  }
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }))
    throw new Error(`远程节点 [${node.name}] ${data.error || `HTTP ${resp.status}`}`)
  }
  return resp.json()
}

async function invoke(cmd, args = {}) {
  const start = Date.now()
  if (cmd.startsWith('switch_') && !LOCAL_ONLY_SWITCH_CMDS.has(cmd)) {
    const activeNode = getActiveSwitchNode()
    if (activeNode.id !== 'local' && activeNode.url) {
      const result = await remoteSwitchInvoke(activeNode, cmd, args)
      logRequest(`${activeNode.name}:${cmd}`, args, Date.now() - start, false)
      return result
    }
  }
  const tauriInvoke = WEB_ONLY_CMDS.has(cmd) ? null : await getTauriInvoke()
  if (tauriInvoke) {
    const result = await tauriInvoke(cmd, args)
    const duration = Date.now() - start
    logRequest(cmd, args, duration, false)
    return result
  }
  // Web 模式：调用 dev-api 后端（真实数据）
  const result = await webInvoke(cmd, args)
  const duration = Date.now() - start
  logRequest(cmd, args, duration, false)
  return result
}

// Web 模式：通过 Vite 开发服务器的 API 端点调用真实后端
async function webInvoke(cmd, args) {
  const fetchOpts = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  }
  if (SHORT_TIMEOUT_SWITCH_CMDS.has(cmd) && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    fetchOpts.signal = AbortSignal.timeout(5000)
  }
  const resp = await fetch(`/__api/${cmd}`, fetchOpts)
  if (resp.status === 401) {
    // Tauri 模式下不触发登录浮层（Tauri 有自己的认证流程）
    if (!isTauriRuntime() && window.__clawpanel_show_login) window.__clawpanel_show_login()
    throw new Error(t('common.loginRequired'))
  }
  // 检测后端是否可用：如果返回的是 HTML（非 JSON），说明后端未运行
  const ct = (resp.headers.get('content-type') || '').toLowerCase()
  if (ct.includes('text/html') || ct.includes('text/plain')) {
    throw new Error(t('common.backendWebModeRequired'))
  }
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }))
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  return resp.json()
}

async function webStreamInvoke(cmd, args, onEvent, options = {}) {
  const resp = await fetch(`/__api/${cmd}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
    signal: options.signal,
  })
  if (resp.status === 401) {
    if (!isTauriRuntime() && window.__clawpanel_show_login) window.__clawpanel_show_login()
    throw new Error(t('common.loginRequired'))
  }
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }))
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  if (!resp.body) throw new Error('Streaming response is not supported by this browser')

  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const event = JSON.parse(trimmed)
        if (typeof onEvent === 'function') onEvent(event)
      }
    }
    const tail = buffer.trim()
    if (tail && typeof onEvent === 'function') onEvent(JSON.parse(tail))
  } finally {
    try { reader.releaseLock() } catch {}
  }
}

// 后端连接状态
let _backendOnline = null // null=未检测, true=在线, false=离线
let _backendHealth = null
const _backendListeners = []

export function onBackendStatusChange(fn) {
  _backendListeners.push(fn)
  return () => { const i = _backendListeners.indexOf(fn); if (i >= 0) _backendListeners.splice(i, 1) }
}

export function isBackendOnline() { return _backendOnline }
export function getBackendHealth() { return _backendHealth ? { ..._backendHealth } : null }

function _setBackendOnline(v) {
  if (_backendOnline !== v) {
    _backendOnline = v
    _backendListeners.forEach(fn => { try { fn(v) } catch {} })
  }
}

// 后端健康检查
export async function checkBackendHealth() {
  if (isTauriRuntime()) {
    _backendHealth = { ok: true, backendVersion: APP_VERSION, apiContractVersion: 1, compatible: true }
    _setBackendOnline(true)
    return true
  }
  try {
    const resp = await fetch('/__api/health', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const ct = (resp.headers.get('content-type') || '').toLowerCase()
    if (!resp.ok || !ct.includes('application/json')) {
      _setBackendOnline(false)
      return false
    }
    const data = await resp.json().catch(() => null)
    const compatible = data?.backendVersion === APP_VERSION && data?.apiContractVersion === 1
    _backendHealth = data && typeof data === 'object' ? { ...data, compatible } : null
    const ok = !!data?.ok && compatible
    _setBackendOnline(ok)
    return ok
  } catch {
    _backendHealth = null
    _setBackendOnline(false)
    return false
  }
}

// 配置保存后防抖重载 Gateway（3 秒内多次写入只触发一次重载）
let _reloadTimer = null
function _debouncedReloadGateway() {
  clearTimeout(_reloadTimer)
  if (!isTauriRuntime()) return
  _reloadTimer = setTimeout(() => { invoke('reload_gateway').catch(() => {}) }, 3000)
}

// 客户端覆盖安装命令仅在 Tauri 桌面端可用；Web/Mock 环境统一返回与 dev-api 兜底一致的结构化结果
const WEB_INSTALLER_UNSUPPORTED_MESSAGE = 'Web 模式不支持客户端覆盖安装，请从浏览器下载完整安装包或使用服务端更新脚本'

// Web/Mock 环境兜底：与 dev-api handler 保持相同字段（ok / supported / cancelled / error），避免非 Tauri 调用直接抛错
function mockInvoke(cmd) {
  // 本地无后端调试用的 mock 处理器；返回字段与真实命令契约保持一致。
  const mocks = {
    // 每日签到领取：离线调试仅返回模拟结果，真实资格校验与积分发放只由 Rust/Web 后端执行。
    platform_claim_daily_allowance: () => ({ amountMicroCny: '0', simulated: true, snapshot: null }),
    download_app_installer: () => ({
      ok: false,
      supported: false,
      cancelled: false,
      error: WEB_INSTALLER_UNSUPPORTED_MESSAGE,
    }),
    cancel_app_installer_download: () => ({
      ok: false,
      supported: false,
      cancelled: false,
      error: WEB_INSTALLER_UNSUPPORTED_MESSAGE,
    }),
    install_downloaded_app_installer: () => ({
      ok: false,
      supported: false,
      cancelled: false,
      error: WEB_INSTALLER_UNSUPPORTED_MESSAGE,
    }),
    reveal_downloaded_installer: () => ({
      ok: false,
      supported: false,
      cancelled: false,
      error: WEB_INSTALLER_UNSUPPORTED_MESSAGE,
    }),
  }
  const handler = mocks[cmd]
  return handler ? handler() : { ok: false, supported: false, error: `未实现的命令: ${cmd}` }
}

function installerInvoke(cmd, args) {
  return invoke(cmd, args).catch((error) => {
    // 桌面端保留原始错误，方便弹窗展示失败原因
    if (isTauriRuntime()) throw error
    const data = error && typeof error === 'object' ? error : {}
    const fallback = mockInvoke(cmd)
    return { ...fallback, error: data.error || fallback.error }
  })
}

// 导出 API
export const api = {
  platformPublicBenefits: () => platformInvoke('public_benefits'),
  platformGetInvitationPoster: () => platformInvoke('read_invitation_poster'),
  platformSaveInvitationPoster: (args) => platformInvoke('save_invitation_poster', args),
  platformSnapshot: () => platformInvoke('snapshot'),
  platformRestore: () => platformInvoke('restore'),
  platformClaimDailyAllowance: () => platformInvoke('claim_daily_allowance'),
  platformLogin: (args = {}) => platformInvoke('login', args),
  platformLoginCancel: () => platformInvoke('login_cancel'),
  platformBind: (deviceName = '', args = {}) => platformInvoke('bind', { ...args, deviceName }),
  platformRefresh: () => platformInvoke('refresh'),
  platformLogout: (localOnly = false) => platformInvoke('logout', { localOnly }),
  platformUnbind: () => platformInvoke('unbind'),
  platformOpenMember: (section = 'account') => platformInvoke('open_member', { section }),
  platformModels: (modelId = '') => platformInvoke('models', modelId ? { modelId } : {}),
  platformSend: (operationId, body) => platformInvoke('send', { operationId, body }),
  platformCancel: (operationId) => platformInvoke('cancel', { operationId }),
  platformRecover: (operationId) => platformInvoke('recover', { operationId }),
  // Pi：共用受管运行时，桌面 IPC / Web HTTP 提供一致的事件游标与管理接口。
  piStatus: () => cachedInvoke('pi_call', { command: 'status' }, 2000),
  piCall: (command, args = {}) => { if (command !== 'events') invalidate('pi_call'); return invoke('pi_call', { command, args }) },
  piSyncProvider: ({ channelId, setDefault = false }) => { invalidate('pi_call', 'switch_apps_status'); return invoke('pi_call', { command: 'sync_provider', args: { channelId, setDefault } }) },
  // 服务管理（状态用短缓存，操作不缓存）
  getServicesStatus: () => cachedInvoke('get_services_status', {}, 10000),
  startService: (label) => { invalidate('get_services_status'); return invoke('start_service', { label }).finally(() => invalidate('get_services_status')) },
  stopService: (label) => { invalidate('get_services_status'); return invoke('stop_service', { label }).finally(() => invalidate('get_services_status')) },
  restartService: (label) => { invalidate('get_services_status'); return invoke('restart_service', { label }).finally(() => invalidate('get_services_status')) },
  claimGateway: () => { invalidate('get_services_status'); return invoke('claim_gateway') },
  probeGatewayPort: () => invoke('probe_gateway_port'),
  diagnoseGatewayConnection: () => invoke('diagnose_gateway_connection'),
  guardianStatus: () => invoke('guardian_status'),
  checkCiaoWindowsHideBug: () => invoke('check_ciao_windowshide_bug'),

  // CLI 冲突检测与隔离（PATH 中残留的非 standalone openclaw）
  scanOpenclawPathConflicts: () => invoke('scan_openclaw_path_conflicts'),
  quarantineOpenclawPath: (path) => invoke('quarantine_openclaw_path', { path }),
  quarantineOpenclawPathsBulk: (paths) => invoke('quarantine_openclaw_paths_bulk', { paths }),
  listQuarantinedOpenclaw: () => invoke('list_quarantined_openclaw'),
  restoreQuarantinedOpenclaw: (quarantinedPath) => invoke('restore_quarantined_openclaw', { quarantinedPath }),

  // 配置（读缓存，写清缓存）
  getVersionInfo: () => cachedInvoke('get_version_info', {}, 30000),
  getStatusSummary: () => cachedInvoke('get_status_summary', {}, 60000),
  readOpenclawConfig: () => cachedInvoke('read_openclaw_config'),
  openclawGatewayOfficial: (action, args = {}) => invoke('openclaw_gateway_official', { action, args }),
  calibrateOpenclawConfig: (mode = 'inherit') => { invalidate('read_openclaw_config', 'check_installation', 'list_backups', 'get_services_status', 'get_status_summary'); return invoke('calibrate_openclaw_config', { mode }).then(r => { _debouncedReloadGateway(); return r }) },
  writeOpenclawConfig: (config, opts = {}) => { invalidate('read_openclaw_config', 'switch_apps_status'); return invoke('write_openclaw_config', { config }).then(r => { if (opts.noReload !== true) _debouncedReloadGateway(); return r }) },
  deleteOpenclawModelProvider: (providerKey, opts = {}) => {
    invalidate('read_openclaw_config', 'switch_apps_status')
    const config = { models: { providers: { [providerKey]: null } } }
    return invoke('write_openclaw_config', { config }).then(r => {
      if (opts.noReload !== true) _debouncedReloadGateway()
      return r
    })
  },
  readMcpConfig: () => cachedInvoke('read_mcp_config'),
  writeMcpConfig: (config) => { invalidate('read_mcp_config', 'switch_mcp_list', 'switch_apps_status'); return invoke('write_mcp_config', { config }) },
  reloadGateway: () => invoke('reload_gateway'),
  restartGateway: () => { invalidate('get_services_status'); return invoke('restart_gateway').finally(() => invalidate('get_services_status')) },
  doctorCheck: () => invoke('doctor_check'),
  doctorFix: () => invoke('doctor_fix'),
  listOpenclawVersions: (source = 'official') => invoke('list_openclaw_versions', { source }),
  // #Compat-4: 升级/卸载后 CLI 路径/版本/服务状态都可能变，一次性清掉相关前端缓存；
  //           Rust 端已经在命令内部调用 refresh_enhanced_path + invalidate_cli_detection_cache。
  upgradeOpenclaw: (source = 'official', version = null, method = 'auto') => {
    invalidate('check_installation', 'check_node', 'check_git', 'get_services_status', 'get_status_summary', 'get_version_info')
    return invoke('upgrade_openclaw', { source, version, method })
  },
  uninstallOpenclaw: (cleanConfig = false) => {
    invalidate('check_installation', 'check_node', 'check_git', 'get_services_status', 'get_status_summary', 'get_version_info')
    return invoke('uninstall_openclaw', { cleanConfig })
  },
  installGateway: () => { invalidate('get_services_status', 'get_status_summary'); return invoke('install_gateway') },
  uninstallGateway: () => { invalidate('get_services_status', 'get_status_summary'); return invoke('uninstall_gateway') },
  getNpmRegistry: () => cachedInvoke('get_npm_registry', {}, 30000),
  setNpmRegistry: (registry) => { invalidate('get_npm_registry'); return invoke('set_npm_registry', { registry }) },
  testModel: (baseUrl, apiKey, modelId, apiType = null) => invoke('test_model', { baseUrl, apiKey, modelId, apiType }),
  testModelVerbose: (baseUrl, apiKey, modelId, apiType = null) => invoke('test_model_verbose', { baseUrl, apiKey, modelId, apiType }),
  listRemoteModels: (baseUrl, apiKey, apiType = null) => invoke('list_remote_models', { baseUrl, apiKey, apiType }),
  scanModelClientConfigs: () => invoke('scan_model_client_configs'),

  // 统一模型渠道
  readModelChannels: () => cachedInvoke('read_model_channels', {}, 5000),
  writeModelChannels: (config) => {
    invalidate('read_model_channels', 'switch_providers_list', 'switch_apps_status')
    return invoke('write_model_channels', { config })
  },
  revealModelChannelKey: (channelId) => invoke('reveal_model_channel_key', { channelId }),

  // Switch-First 统一中枢（桌面 Rust 与 Web Node 同名同契约）
  switchProvidersList: () => cachedInvoke('switch_providers_list', {}, 3000),
  switchProviderSave: (provider) => {
    invalidate('switch_providers_list', 'read_model_channels', 'switch_apps_status', 'switch_traffic_query', 'switch_traffic_analytics')
    return invoke('switch_provider_save', { provider })
  },
  switchProviderDelete: (id) => {
    invalidate('switch_providers_list', 'read_model_channels', 'switch_apps_status', 'switch_traffic_query', 'switch_traffic_analytics', 'switch_recycle_list')
    return invoke('switch_provider_delete', { id })
  },
  switchProvidersProbe: (ids = null) => invoke('switch_providers_probe', { ids }),
  switchRouterStatus: () => cachedInvoke('switch_router_status', {}, 2000),
  switchRouterControl: (args = {}) => {
    invalidate('switch_router_status', 'switch_apps_status')
    return invoke('switch_router_control', args)
  },
  switchAppsStatus: () => cachedInvoke('switch_apps_status', {}, 3000),
  switchAppPlanApply: (args) => invoke('switch_app_plan_apply', args),
  switchAppApply: (args) => {
    invalidate('switch_apps_status', 'switch_router_status', 'switch_snapshots_list', 'read_openclaw_config')
    return invoke('switch_app_apply', args)
  },
  switchAppUpdateRouting: (args) => {
    invalidate('switch_apps_status', 'switch_router_status')
    return invoke('switch_app_update_routing', args)
  },
  // 应用生命周期：安装 / 升级 / 重装 / 卸载（仅 npm / pip 应用支持，永不删除用户配置）
  switchAppInstall: (arg) => switchLifecycleInvoke('switch_app_install', arg),
  switchAppUpgrade: (arg) => switchLifecycleInvoke('switch_app_upgrade', arg),
  switchAppReinstall: (arg) => switchLifecycleInvoke('switch_app_reinstall', arg),
  switchAppUninstall: (arg) => switchLifecycleInvoke('switch_app_uninstall', arg),
  switchAppLifecycleProgress: () => invoke('switch_app_lifecycle_progress'),
  switchAppsReorder: (arg) => {
    const orderedAppIds = Array.isArray(arg)
      ? arg
      : (Array.isArray(arg?.orderedAppIds) ? arg.orderedAppIds : [])
    invalidate('switch_apps_status')
    return invoke('switch_apps_reorder', { orderedAppIds })
  },
  switchAppCheckUpdate: (arg) => {
    const appId = typeof arg === 'string' ? arg : (arg?.appId || '')
    return invoke('switch_app_check_update', { appId })
  },
  switchAppLaunch: (arg) => {
    const activeNode = getActiveSwitchNode()
    if (activeNode.id !== 'local') {
      const msg = t('sw.remoteSwitchDisabledLaunch')
      return Promise.reject(new Error(msg && msg !== 'sw.remoteSwitchDisabledLaunch' ? msg : t('sw.remoteTerminalUnsupported')))
    }
    const appId = typeof arg === 'string' ? arg : (arg?.appId || '')
    invalidate('switch_apps_status')
    return invoke('switch_app_launch', { appId })
  },
  switchDetectProviderProtocol: ({ baseUrl = '', apiKey = '', providerId = '' } = {}) =>
    invoke('switch_detect_provider_protocol', {
      baseUrl: String(baseUrl || '').trim(),
      apiKey: apiKey ? String(apiKey) : null,
      providerId: providerId ? String(providerId) : null,
    }),
  switchAppCompatCheck: ({ appId, providerId = '', modelId = '', routeMode = '' } = {}) =>
    invoke('switch_app_compat_check', {
      appId,
      providerId: providerId ? String(providerId) : null,
      modelId: modelId ? String(modelId) : null,
      routeMode: routeMode ? String(routeMode) : null,
    }),
  switchGetCommonConfig: (arg = '') => {
    const appId = typeof arg === 'string' ? arg : (arg?.appId || '')
    return cachedInvoke('switch_get_common_config', { appId: appId || null }, 5000)
  },
  switchSaveCommonConfig: ({ appId = '', snippet, global, apps } = {}) => {
    invalidate('switch_get_common_config', 'switch_apps_status', 'switch_snapshots_list')
    const payload = { appId: appId || null }
    if (snippet !== undefined) payload.snippet = snippet
    if (global !== undefined) payload.global = global
    if (apps !== undefined) payload.apps = apps
    return invoke('switch_save_common_config', payload)
  },
  switchStreamCheckProvider: ({ providerId, modelId = '' } = {}) =>
    invoke('switch_stream_check_provider', { providerId, modelId: modelId || null }),
  switchGetLightweightMode: () => {
    if (!isTauriRuntime()) return Promise.resolve({ enabled: false, supported: false })
    return cachedInvoke('switch_get_lightweight_mode', {}, 5000)
  },
  switchSetLightweightMode: (arg) => {
    const enabled = typeof arg === 'boolean' ? arg : Boolean(arg?.enabled)
    if (!isTauriRuntime()) return Promise.resolve({ enabled: false, supported: false })
    invalidate('switch_get_lightweight_mode')
    return invoke('switch_set_lightweight_mode', { enabled })
  },
  takePendingDeeplinks: () => {
    if (!isTauriRuntime()) return Promise.resolve([])
    return invoke('take_pending_deeplinks').catch(() => [])
  },
  switchTrafficQuery: (args = {}) => cachedInvoke('switch_traffic_query', args, 2000),
  switchSnapshotsList: (appId = '', limit = 50) => cachedInvoke('switch_snapshots_list', { appId: appId || null, limit }, 3000),
  switchSnapshotRestore: (snapshotId) => {
    invalidate(
      'switch_snapshots_list',
      'switch_apps_status',
      'switch_mcp_list',
      'switch_prompts_list',
      'switch_skills_list',
      'switch_get_common_config',
      'switch_accounts_list',
      'switch_env_scan',
      'read_openclaw_config',
    )
    return invoke('switch_snapshot_restore', { snapshotId })
  },
  switchAppPrefsSave: (args) => {
    invalidate('switch_apps_status', 'switch_mcp_list', 'switch_prompts_list', 'switch_skills_list')
    return invoke('switch_app_prefs_save', args)
  },
  switchMcpList: () => cachedInvoke('switch_mcp_list', {}, 3000),
  switchMcpSave: (server, autoSync = false) => {
    invalidate('switch_mcp_list', 'switch_apps_status', 'switch_snapshots_list')
    return invoke('switch_mcp_save', { server, autoSync })
  },
  switchMcpDelete: (id, autoSync = false) => {
    invalidate('switch_mcp_list', 'switch_apps_status', 'switch_snapshots_list')
    return invoke('switch_mcp_delete', { id, autoSync })
  },
  switchMcpPlanSync: (appIds = null) => invoke('switch_mcp_plan_sync', { appIds }),
  switchMcpSync: (appIds = null) => {
    invalidate('switch_mcp_list', 'switch_apps_status', 'switch_snapshots_list')
    return invoke('switch_mcp_sync', { appIds })
  },
  switchMcpImportFromApps: (appIds = null) => {
    invalidate('switch_mcp_list', 'switch_apps_status')
    return invoke('switch_mcp_import_from_apps', { appIds })
  },
  switchPromptsList: () => cachedInvoke('switch_prompts_list', {}, 3000),
  switchPromptsSave: (preset) => {
    invalidate('switch_prompts_list', 'switch_apps_status')
    return invoke('switch_prompts_save', { preset })
  },
  switchPromptsDelete: (id) => {
    invalidate('switch_prompts_list', 'switch_apps_status')
    return invoke('switch_prompts_delete', { id })
  },
  switchPromptsApply: ({ presetId, appIds = [], dryRun = false }) => {
    if (!dryRun) invalidate('switch_prompts_list', 'switch_snapshots_list', 'switch_apps_status')
    return invoke('switch_prompts_apply', { presetId, appIds, dryRun })
  },
  switchPromptsImportFromApp: ({ appId, name = '' }) => {
    invalidate('switch_prompts_list', 'switch_apps_status')
    return invoke('switch_prompts_import_from_app', { appId, name: name || null })
  },
  switchSkillsList: () => cachedInvoke('switch_skills_list', {}, 3000),
  switchSkillsScanImport: ({ sourcePath, sourceAppId = '', installMode = '' }) => {
    invalidate('switch_skills_list', 'switch_apps_status', 'switch_snapshots_list')
    const args = { sourcePath, sourceAppId: sourceAppId || null }
    if (installMode) args.installMode = installMode
    return invoke('switch_skills_scan_import', args)
  },
  switchSkillsToggle: ({ slug, enabledApps, installMode = '' }) => {
    invalidate('switch_skills_list', 'switch_apps_status', 'switch_snapshots_list')
    const args = { slug, enabledApps }
    if (installMode) args.installMode = installMode
    return invoke('switch_skills_toggle', args)
  },
  switchSkillsInstall: (payload) => {
    invalidate('switch_skills_list', 'switch_apps_status', 'switch_snapshots_list')
    return invoke('switch_skills_install', { payload })
  },
  switchSkillsDelete: (slug) => {
    invalidate('switch_skills_list', 'switch_apps_status', 'switch_snapshots_list')
    return invoke('switch_skills_delete', { slug })
  },
  // Milestone 3: Rectifier / 定价分析 / 环境变量冲突 / 跨工具会话
  switchRectifierGet: () => cachedInvoke('switch_rectifier_get', {}, 5000),
  switchRectifierSave: (config) => {
    invalidate('switch_rectifier_get')
    return invoke('switch_rectifier_save', { config })
  },
  switchPricingList: () => cachedInvoke('switch_pricing_list', {}, 5000),
  switchPricingSave: (args) => {
    invalidate('switch_pricing_list', 'switch_traffic_analytics', 'switch_traffic_query')
    return invoke('switch_pricing_save', args)
  },
  switchPricingDelete: (modelPattern) => {
    invalidate('switch_pricing_list', 'switch_traffic_analytics', 'switch_traffic_query')
    return invoke('switch_pricing_delete', { modelPattern })
  },
  switchTrafficAnalytics: (days = 14) => cachedInvoke('switch_traffic_analytics', { days }, 5000),
  switchEnvScan: () => cachedInvoke('switch_env_scan', {}, 5000),
  switchEnvCommentLine: ({ filePath, lineNumber, varName }) => {
    invalidate('switch_env_scan', 'switch_snapshots_list')
    return invoke('switch_env_comment_line', { filePath, lineNumber, varName })
  },
  switchSessionsList: (args = {}) => cachedInvoke('switch_sessions_list', args, 5000),
  switchSessionsDetail: (filePath) => invoke('switch_sessions_detail', { filePath }),
  switchSessionsDelete: (filePath) => {
    invalidate('switch_sessions_list')
    return invoke('switch_sessions_delete', { filePath })
  },
  // Milestone 4: DeepLink / 加密备份 / WebDAV 云同步
  switchDeeplinkParse: (url) => invoke('switch_deeplink_parse', { url }),
  switchDeeplinkApply: (url) => {
    invalidate(
      'switch_providers_list',
      'switch_apps_status',
      'switch_mcp_list',
      'switch_prompts_list',
      'switch_skills_list',
      'switch_snapshots_list',
      'switch_router_status',
      'read_model_channels',
      'read_openclaw_config',
    )
    return invoke('switch_deeplink_apply', { url })
  },
  switchBundleExport: ({ passphrase = '', includeSecrets = false } = {}) => invoke('switch_bundle_export', { passphrase, includeSecrets }),
  switchBundleImport: ({ bundleText, passphrase = '' }) => {
    invalidate()
    return invoke('switch_bundle_import', { bundleText, passphrase })
  },
  switchWebdavConfigGet: () => cachedInvoke('switch_webdav_config_get', {}, 5000),
  switchWebdavConfigSave: (config) => {
    invalidate('switch_webdav_config_get')
    return invoke('switch_webdav_config_save', { config })
  },
  switchWebdavPush: () => {
    invalidate('switch_webdav_config_get')
    return invoke('switch_webdav_push')
  },
  switchWebdavPull: () => {
    invalidate()
    return invoke('switch_webdav_pull')
  },
  switchTestWebdav: (arg = null) => {
    const config = arg && typeof arg === 'object' && 'config' in arg ? arg.config : arg
    return invoke('switch_test_webdav', { config: config || null })
  },
  // Milestone 5: 厂商预设 / 拉取模型 / 多端点测速 / 余额查询 / 出站代理 / 终端 / Skills 仓库与 ZIP / 官方多账号中心
  switchListProviderPresets: () => cachedInvoke('switch_list_provider_presets', {}, 60000),
  switchFetchProviderModels: (request) => invoke('switch_fetch_provider_models', { request }),
  switchTestProviderEndpoints: (request) => invoke('switch_test_provider_endpoints', { request }),
  switchQueryProviderBalance: (request) => {
    invalidate('switch_providers_list')
    return invoke('switch_query_provider_balance', { request })
  },
  switchGetOutboundProxy: () => cachedInvoke('switch_get_outbound_proxy', {}, 5000),
  switchSaveOutboundProxy: (config) => {
    invalidate('switch_get_outbound_proxy')
    return invoke('switch_save_outbound_proxy', { config })
  },
  switchListTerminals: () => cachedInvoke('switch_list_terminals', {}, 30000),
  switchSavePreferredTerminal: (arg) => {
    const terminalId = typeof arg === 'string' ? arg : (arg?.terminalId || '')
    invalidate('switch_list_terminals')
    return invoke('switch_save_preferred_terminal', { terminalId })
  },
  switchOpenTerminal: ({ terminalId = '', command = '', cwd = '' } = {}) => {
    const activeNode = getActiveSwitchNode()
    if (activeNode.id !== 'local') {
      return Promise.reject(new Error(t('sw.remoteTerminalUnsupported')))
    }
    return invoke('switch_open_terminal', {
      terminalId: terminalId || null,
      command: command || null,
      cwd: cwd || null,
    })
  },
  switchSkillsListRepos: () => cachedInvoke('switch_skills_list_repos', {}, 10000),
  switchSkillsSaveRepos: (repos) => {
    invalidate('switch_skills_list_repos')
    return invoke('switch_skills_save_repos', { repos })
  },
  switchSkillsBrowseRepo: ({ owner, repo, branch = 'main', subpath = '' }) =>
    invoke('switch_skills_browse_repo', { owner, repo, branch, subpath }),
  switchSkillsInstallRepoSkill: ({ owner, repo, branch = 'main', skillDir, enabledApps = [], installMode = '' }) => {
    invalidate('switch_skills_list', 'switch_apps_status', 'switch_snapshots_list')
    const args = { owner, repo, branch, skillDir, enabledApps }
    if (installMode) args.installMode = installMode
    return invoke('switch_skills_install_repo_skill', args)
  },
  switchSkillsInstallZip: ({ filename, zipBase64, enabledApps = [], installMode = '' }) => {
    invalidate('switch_skills_list', 'switch_apps_status', 'switch_snapshots_list')
    const args = { filename, zipBase64, enabledApps }
    if (installMode) args.installMode = installMode
    return invoke('switch_skills_install_zip', args)
  },
  switchAccountsList: (service = '') => cachedInvoke('switch_accounts_list', { service: service || null }, 3000),
  switchAccountsCapture: ({ service, label = '', notes = '' }) => {
    invalidate('switch_accounts_list')
    return invoke('switch_accounts_capture', { service, label: label || null, notes: notes || null })
  },
  switchAccountsSave: (account) => {
    invalidate('switch_accounts_list')
    return invoke('switch_accounts_save', { account })
  },
  switchAccountsActivate: (id) => {
    invalidate('switch_accounts_list', 'switch_snapshots_list', 'switch_apps_status')
    return invoke('switch_accounts_activate', { id })
  },
  switchAccountsDelete: (id) => {
    invalidate('switch_accounts_list', 'switch_recycle_list')
    return invoke('switch_accounts_delete', { id })
  },
  // Milestone 6: 离线会话全工具用量汇总（与本地路由互不混加）
  switchUsageRollupQuery: ({ source = 'auto', days = 14, appId = '' } = {}) =>
    cachedInvoke('switch_usage_rollup_query', {
      source,
      days,
      appId: appId || null,
    }, 3000),
  switchUsageRollupRefresh: ({ force = false } = {}) => {
    invalidate('switch_usage_rollup_query')
    return invoke('switch_usage_rollup_refresh', { force: Boolean(force) })
  },
  // Milestone 7: 声明式多开实例与 Windows WSL2 同步
  switchInstancesList: (appId = '') =>
    cachedInvoke('switch_instances_list', { appId: appId || null }, 3000),
  switchInstanceSave: (input) => {
    invalidate('switch_instances_list', 'switch_apps_status')
    return invoke('switch_instance_save', { input })
  },
  switchInstanceDelete: ({ id, deleteProfileDir = false } = {}) => {
    invalidate('switch_instances_list', 'switch_apps_status', 'switch_recycle_list')
    return invoke('switch_instance_delete', { id, deleteProfileDir: Boolean(deleteProfileDir) })
  },
  switchInstanceLaunch: (id) => {
    invalidate('switch_instances_list')
    return invoke('switch_instance_launch', { id })
  },
  switchInstanceStop: (id) => {
    invalidate('switch_instances_list')
    return invoke('switch_instance_stop', { id })
  },
  switchInstanceStatus: (id) => invoke('switch_instance_status', { id }),
  switchWslListDistros: () => cachedInvoke('switch_wsl_list_distros', {}, 8000),
  switchWslPlanSync: ({ distro, appIds = [] } = {}) =>
    invoke('switch_wsl_plan_sync', { distro, appIds: Array.isArray(appIds) ? appIds : [] }),
  switchWslApplySync: ({ distro, appIds = [] } = {}) => {
    invalidate('switch_snapshots_list')
    return invoke('switch_wsl_apply_sync', { distro, appIds: Array.isArray(appIds) ? appIds : [] })
  },
  // Milestone 8: 官方账号额度检测、元数据维护与 30 天回收站
  switchAccountsRefreshQuota: (id) => {
    invalidate('switch_accounts_list')
    return invoke('switch_accounts_refresh_quota', { id })
  },
  switchAccountsUpdateMeta: (payload) => {
    invalidate('switch_accounts_list')
    return invoke('switch_accounts_update_meta', { payload })
  },
  switchRecycleList: () => cachedInvoke('switch_recycle_list', {}, 3000),
  switchRecycleRestore: (id) => {
    invalidate('switch_recycle_list', 'switch_providers_list', 'switch_accounts_list', 'switch_instances_list', 'switch_apps_status')
    return invoke('switch_recycle_restore', { id })
  },
  switchRecyclePurge: ({ id = '', expiredOnly = false, all = false } = {}) => {
    invalidate('switch_recycle_list')
    return invoke('switch_recycle_purge', {
      id: id || null,
      expiredOnly: Boolean(expiredOnly),
      all: Boolean(all),
    })
  },
  // Milestone 9: CLI 与标准 Stdio MCP Server 集成
  switchCliIntegrationStatus: () => cachedInvoke('switch_cli_integration_status', {}, 5000),
  switchCliInstallIntegration: ({ appIds = null, allowWrites = null } = {}) => {
    invalidate('switch_cli_integration_status', 'switch_mcp_list', 'switch_apps_status', 'switch_snapshots_list')
    return invoke('switch_cli_install_integration', {
      appIds: Array.isArray(appIds) ? appIds : null,
      allowWrites: typeof allowWrites === 'boolean' ? allowWrites : null,
    })
  },

  // DeepSeek Harness（回环服务；Web 与 Tauri 使用同名后端命令）
  // 官方模型：作为普通 provider 一键接入引擎配置（凭据仍由本机代理托管）
  officialProviderStatus: () => invoke('official_provider_status'),
  officialProviderInstall: (engine, expected) => invoke('official_provider_install', { engine, expected }).then(result => {
    invalidate('read_openclaw_config')
    return result
  }),
  officialProviderRemove: (engine, expected) => invoke('official_provider_remove', { engine, expected }).then(result => {
    invalidate('read_openclaw_config')
    return result
  }),
  officialEngineConnect: (engine, modelId, expected = null) => invoke('official_engine_connect', { engine, modelId, expected }),
  officialEngineAccess: async (action, args = {}) => {
    if (!isTauriRuntime()) throw new Error('desktop_required')
    const nativeInvoke = await getTauriInvoke()
    return nativeInvoke('official_engine_access', { action, args })
  },
  officialEngineRun: (engine, input, sessionId = null, expected) => invoke('official_engine_run', { engine, input, sessionId, expected }),
  officialEngineStatus: (engine, expected = null) => invoke('official_engine_status', { engine, expected }),
  officialEngineDisconnect: (engine, expected) => invoke('official_engine_disconnect', { engine, expected }),
  officialEngineCancel: (engine, expected) => invoke('official_engine_cancel', { engine, expected }),
  dshStatus: (port = 3080) => cachedInvoke('dsh_status', { port }, 2000),
  dshInstall: (channel = 'stable') => { invalidate('dsh_status'); return invoke('dsh_install', { channel }) },
  dshUninstall: () => { invalidate('dsh_status'); return invoke('dsh_uninstall') },
  dshEmbedSession: (port = 3080, storage = {}) => invoke('dsh_embed_session', { port, storage }),
  dshStart: (port = 3080) => { invalidate('dsh_status'); return invoke('dsh_start', { port }) },
  dshConnectOfficial: () => invoke('dsh_connect_official'),
  dshDisconnectOfficial: (epoch) => invoke('dsh_disconnect_official', { epoch }),
  dshStop: (port = 3080) => { invalidate('dsh_status'); return invoke('dsh_stop', { port }) },
  dshSyncProvider: ({ channelId, setDefault = false, port = 3080 }) => {
    invalidate('dsh_status', 'switch_apps_status')
    return invoke('dsh_sync_provider', { channelId, setDefault, port })
  },

  // OpenCode（Web/Tauri 双运行时同名命令）
  openCodeStatus: (port = 4096) => cachedInvoke('opencode_status', { port }, 2000),
  openCodeInstall: () => { invalidate('opencode_status'); return invoke('opencode_install') },
  openCodeCheckUpdate: () => invoke('opencode_check_update'),
  openCodeUpdate: () => { invalidate('opencode_status'); return invoke('opencode_update') },
  openCodeUninstall: () => { invalidate('opencode_status'); return invoke('opencode_uninstall') },
  openCodeEmbedSession: (port = 4096, storage = {}) => invoke('opencode_embed_session', { port, storage }),
  openCodeStart: (port = 4096) => { invalidate('opencode_status'); return invoke('opencode_start', { port }) },
  openCodeConnectOfficial: () => invoke('opencode_connect_official'),
  openCodeDisconnectOfficial: (epoch) => invoke('opencode_disconnect_official', { epoch }),
  openCodeStop: (port = 4096) => { invalidate('opencode_status'); return invoke('opencode_stop', { port }) },
  openCodeSyncProvider: ({ channelId, setDefault = false }) => {
    invalidate('opencode_status', 'switch_apps_status')
    return invoke('opencode_sync_provider', { channelId, setDefault })
  },

  // Agent 管理
  listAgents: () => cachedInvoke('list_agents'),
  getAgentDetail: (id) => cachedInvoke('get_agent_detail', { id }, 5000),
  listAgentFiles: (id) => cachedInvoke('list_agent_files', { id }, 5000),
  readAgentFile: (id, name) => invoke('read_agent_file', { id, name }),
  writeAgentFile: (id, name, content) => { invalidate('list_agent_files', 'read_agent_file'); return invoke('write_agent_file', { id, name, content }) },
  getAgentWorkspaceInfo: (id) => cachedInvoke('get_agent_workspace_info', { id }, 5000),
  listAgentWorkspaceEntries: (id, relativePath) => cachedInvoke('list_agent_workspace_entries', { id, relativePath: relativePath || null }, 5000),
  readAgentWorkspaceFile: (id, relativePath) => cachedInvoke('read_agent_workspace_file', { id, relativePath }, 5000),
  writeAgentWorkspaceFile: (id, relativePath, content) => {
    invalidate('get_agent_workspace_info', 'list_agent_workspace_entries', 'read_agent_workspace_file', 'list_agent_files', 'read_agent_file')
    return invoke('write_agent_workspace_file', { id, relativePath, content })
  },
  updateAgentConfig: (id, config) => { invalidate('list_agents', 'get_agent_detail'); return invoke('update_agent_config', { id, config }) },
  addAgent: (name, model, workspace) => { invalidate('list_agents'); return invoke('add_agent', { name, model, workspace: workspace || null }) },
  deleteAgent: (id) => { invalidate('list_agents', 'get_agent_detail'); return invoke('delete_agent', { id }) },
  updateAgentIdentity: (id, name, emoji) => { invalidate('list_agents', 'get_agent_detail'); return invoke('update_agent_identity', { id, name, emoji }) },
  updateAgentModel: (id, model) => { invalidate('list_agents', 'get_agent_detail'); return invoke('update_agent_model', { id, model }) },
  backupAgent: (id) => invoke('backup_agent', { id }),

  // 日志（短缓存）
  readLogTail: (logName, lines = 100) => cachedInvoke('read_log_tail', { logName, lines }, 5000),
  searchLog: (logName, query, maxResults = 50) => invoke('search_log', { logName, query, maxResults }),

  // 记忆文件
  listMemoryFiles: (category, agentId) => cachedInvoke('list_memory_files', { category, agentId: agentId || null }),
  readMemoryFile: (path, agentId) => cachedInvoke('read_memory_file', { path, agentId: agentId || null }, 5000),
  writeMemoryFile: (path, content, category, agentId) => { invalidate('list_memory_files', 'read_memory_file'); return invoke('write_memory_file', { path, content, category: category || 'memory', agentId: agentId || null }) },
  deleteMemoryFile: (path, agentId) => { invalidate('list_memory_files'); return invoke('delete_memory_file', { path, agentId: agentId || null }) },
  exportMemoryZip: (category, agentId) => invoke('export_memory_zip', { category, agentId: agentId || null }),

  // 消息渠道管理
  readPlatformConfig: (platform, accountId) => invoke('read_platform_config', { platform, accountId: accountId || null }),
  saveMessagingPlatform: (platform, form, accountId, agentId) => { invalidate('list_configured_platforms', 'read_openclaw_config', 'read_platform_config'); return invoke('save_messaging_platform', { platform, form, accountId: accountId || null, agentId: agentId || null }) },
  removeMessagingPlatform: (platform, accountId) => { invalidate('list_configured_platforms', 'read_openclaw_config', 'read_platform_config'); return invoke('remove_messaging_platform', { platform, accountId: accountId || null }) },
  toggleMessagingPlatform: (platform, enabled) => { invalidate('list_configured_platforms', 'read_openclaw_config', 'read_platform_config'); return invoke('toggle_messaging_platform', { platform, enabled }) },
  verifyBotToken: (platform, form) => invoke('verify_bot_token', { platform, form }),
  diagnoseChannel: (platform, accountId) => invoke('diagnose_channel', { platform, accountId: accountId || null }),
  repairQqbotChannelSetup: () => {
    invalidate('list_configured_platforms', 'read_openclaw_config', 'read_platform_config')
    return invoke('repair_qqbot_channel_setup')
  },
  listConfiguredPlatforms: () => cachedInvoke('list_configured_platforms', {}, 5000),
  listAllPlugins: () => cachedInvoke('list_all_plugins', {}, 5000),
  togglePlugin: (pluginId, enabled) => { invalidate('list_all_plugins'); return invoke('toggle_plugin', { pluginId, enabled }) },
  installPlugin: (packageName) => { invalidate('list_all_plugins'); return invoke('install_plugin', { packageName }) },
  getChannelPluginStatus: (pluginId) => invoke('get_channel_plugin_status', { pluginId }),
  installQqbotPlugin: (version = null) => invoke('install_qqbot_plugin', { version }),
  installChannelPlugin: (packageName, pluginId, version = null) => invoke('install_channel_plugin', { packageName, pluginId, version }),
  installChannelPluginWithLogs: async (packageName, pluginId, version = null, onEvent = () => {}) => {
    if (isTauriRuntime()) {
      return pluginId === 'qqbot' ? api.installQqbotPlugin(version) : api.installChannelPlugin(packageName, pluginId, version)
    }
    let result, failure
    await webStreamInvoke('channel_plugin_install_stream', { packageName, pluginId, version }, event => {
      if (event.event === 'result') result = event.result
      else if (event.event === 'error') failure = event.error
      else onEvent(event)
    })
    if (failure) throw new Error(failure)
    if (result === undefined) throw new Error('安装连接已中断，请检查插件状态后重试')
    invalidate('list_all_plugins')
    return result
  },
  runChannelAction: async (platform, action, version = null) => {
    if (isTauriRuntime()) return invoke('run_channel_action', { platform, action, version })
    let result, failure
    await webStreamInvoke('channel_action_stream', { platform, action, version }, event => {
      if (event.event === 'result') result = event.result
      else if (event.event === 'error') failure = event.error
      else for (const cb of _webChannelListeners.get(event.event) || []) cb({ payload: event.payload })
    })
    if (failure) throw new Error(failure)
    if (result === undefined) throw new Error('渠道操作连接已中断，请检查状态后重试')
    return result
  },
  checkWeixinPluginStatus: () => invoke('check_weixin_plugin_status'),

  // Agent 渠道绑定管理
  getAgentBindings: (agentId) => invoke('get_agent_bindings', { agentId }),
  listAllBindings: () => invoke('list_all_bindings'),
  saveAgentBinding: (agentId, channel, accountId, bindingConfig) => { invalidate('read_openclaw_config', 'list_configured_platforms'); return invoke('save_agent_binding', { agentId, channel, accountId: accountId || null, bindingConfig: bindingConfig || {} }) },
  deleteAgentBinding: (agentId, channel, accountId, bindingConfig) => { invalidate('read_openclaw_config', 'list_configured_platforms'); return invoke('delete_agent_binding', { agentId, channel, accountId: accountId || null, bindingConfig: bindingConfig || null }) },
  deleteAgentAllBindings: (agentId) => { invalidate('read_openclaw_config', 'list_configured_platforms'); return invoke('delete_agent_all_bindings', { agentId }) },

  // 面板配置 (clawpanel.json)
  getOpenclawDir: () => invoke('get_openclaw_dir'),
  // 便携模式状态（启动期固定不变，只读）
  getPortableStatus: () => invoke('get_portable_status'),
  migrateToLocal: () => {
    invalidate('get_portable_status', 'read_panel_config', 'check_installation', 'get_version_info')
    return invoke('migrate_to_local')
  },
  migrateToPortable: (targetRoot) => {
    invalidate('get_portable_status', 'read_panel_config', 'check_installation', 'get_version_info')
    return invoke('migrate_to_portable', { targetRoot })
  },
  // Tauri: 重启应用进程；Web: 没有应用进程概念，刷新浏览器即可拿到新状态
  relaunchApp: () => {
    if (!isTauriRuntime()) {
      try { window.location.reload() } catch {}
      return Promise.resolve({ ok: true, mode: 'web-reload' })
    }
    return invoke('relaunch_app')
  },
  readPanelConfig: () => invoke('read_panel_config'),
  writePanelConfig: (config) => { invalidate(); return invoke('write_panel_config', { config }).then(r => { invoke('invalidate_path_cache').catch(() => {}); return r }) },
  testProxy: (url) => invoke('test_proxy', { url: url || null }),

  // 安装/部署
  checkInstallation: () => cachedInvoke('check_installation', {}, 60000),
  initOpenclawConfig: () => { invalidate('check_installation'); return invoke('init_openclaw_config') },
  checkNode: () => cachedInvoke('check_node', {}, 60000),
  checkNodeAtPath: (nodeDir) => invoke('check_node_at_path', { nodeDir }),
  checkOpenclawAtPath: (cliPath) => invoke('check_openclaw_at_path', { cliPath }),
  scanNodePaths: () => invoke('scan_node_paths'),
  scanOpenclawPaths: () => invoke('scan_openclaw_paths'),
  saveCustomNodePath: (nodeDir) => invoke('save_custom_node_path', { nodeDir }).then(r => { invalidate('check_node', 'get_services_status'); invoke('invalidate_path_cache').catch(() => {}); return r }),
  invalidatePathCache: () => invoke('invalidate_path_cache'),
  checkGit: () => cachedInvoke('check_git', {}, 60000),
  scanGitPaths: () => invoke('scan_git_paths'),
  autoInstallGit: () => invoke('auto_install_git'),
  autoInstallNode: () => invoke('auto_install_node').then(r => { invalidate('check_node', 'get_services_status'); invoke('invalidate_path_cache').catch(() => {}); return r }),
  configureGitHttps: () => invoke('configure_git_https'),
  getDeployConfig: () => cachedInvoke('get_deploy_config'),
  patchModelVision: () => invoke('patch_model_vision'),
  checkPanelUpdate: () => invoke('check_panel_update'),
  // 面板完整安装包在线更新：桌面端一键下载 / 取消 / 启动安装器 / 打开安装包位置
  downloadAppInstaller: ({ url, fileName, expectedHash, expectedSize, version } = {}) => installerInvoke('download_app_installer', {
    url,
    fileName,
    expectedHash: expectedHash ?? null,
    expectedSize: expectedSize ?? null,
    version: version ?? null,
  }),
  cancelAppInstallerDownload: () => installerInvoke('cancel_app_installer_download'),
  installDownloadedAppInstaller: ({ path, autoExit = true } = {}) => installerInvoke('install_downloaded_app_installer', { path, autoExit }),
  revealDownloadedInstaller: ({ path } = {}) => installerInvoke('reveal_downloaded_installer', { path }),
  checkSiteAnnouncements: (locale) => invoke('check_site_announcements', { locale: normalizeSiteLocale(locale) }),
  writeEnvFile: (path, config) => invoke('write_env_file', { path, config }),

  // 备份管理
  listBackups: () => cachedInvoke('list_backups'),
  createBackup: () => { invalidate('list_backups'); return invoke('create_backup') },
  restoreBackup: (name) => invoke('restore_backup', { name }),
  deleteBackup: (name) => { invalidate('list_backups'); return invoke('delete_backup', { name }) },

  // 设备密钥 + Gateway 握手
  createConnectFrame: (nonce, gatewayToken, gatewayPassword, challengeTs = null, minProtocol = 4, maxProtocol = 4) => invoke('create_connect_frame', {
    nonce,
    gatewayToken,
    gatewayPassword: gatewayPassword || null,
    challengeTs,
    minProtocol,
    maxProtocol,
  }),

  // 设备配对
  autoPairDevice: (origin = window.location.origin) => invoke('auto_pair_device', { origin: origin || null }),
  checkPairingStatus: () => invoke('check_pairing_status'),
  pairingListChannel: (channel) => invoke('pairing_list_channel', { channel }),
  pairingApproveChannel: (channel, code, notify = false) => invoke('pairing_approve_channel', { channel, code, notify }),

  // AI 助手工具
  assistantExec: (command, cwd) => invoke('assistant_exec', { command, cwd: cwd || null }),
  assistantReadFile: (path) => invoke('assistant_read_file', { path }),
  assistantWriteFile: (path, content) => invoke('assistant_write_file', { path, content }),
  assistantListDir: (path) => invoke('assistant_list_dir', { path }),
  assistantSystemInfo: () => invoke('assistant_system_info'),
  assistantListProcesses: (filter) => invoke('assistant_list_processes', { filter: filter || null }),
  assistantCheckPort: (port) => invoke('assistant_check_port', { port }),
  assistantWebSearch: (query, maxResults) => invoke('assistant_web_search', { query, max_results: maxResults || 5 }),
  assistantFetchUrl: (url) => invoke('assistant_fetch_url', { url }),

  // Skills 管理
  skillsList: (agentId) => invoke('skills_list', { agent_id: agentId || null }),
  skillsInfo: (name, agentId) => invoke('skills_info', { name, agent_id: agentId || null }),
  skillsCheck: () => invoke('skills_check'),
  skillsInstallDep: (kind, spec) => invoke('skills_install_dep', { kind, spec }),
  skillsUninstall: (name, agentId) => invoke('skills_uninstall', { name, agent_id: agentId || null }),
  // SkillHub SDK（内置 HTTP，不依赖 CLI）
  skillhubSearch: (query, limit) => invoke('skillhub_search', { query, limit }),
  skillhubIndex: () => invoke('skillhub_index'),
  skillhubInstall: (slug, agentId) => invoke('skillhub_install', { slug, agent_id: agentId || null }),

  // 实例管理
  instanceList: () => cachedInvoke('instance_list', {}, 10000),
  instanceAdd: (instance) => { invalidate('instance_list'); return invoke('instance_add', instance) },
  instanceRemove: (id) => { invalidate('instance_list'); return invoke('instance_remove', { id }) },
  instanceSetActive: (id) => { invalidate('instance_list'); _cache.clear(); return invoke('instance_set_active', { id }) },
  instanceHealthCheck: (id) => invoke('instance_health_check', { id }),
  instanceHealthAll: () => invoke('instance_health_all'),

  // Docker 管理（当前由 Web/dev-api 提供）
  dockerInfo: (nodeId) => invoke('docker_info', { nodeId: nodeId || null }),
  dockerListContainers: (nodeId, all = true) => invoke('docker_list_containers', { nodeId: nodeId || null, all }),
  dockerCreateContainer: (payload) => invoke('docker_create_container', payload || {}),
  dockerStartContainer: (nodeId, containerId) => invoke('docker_start_container', { nodeId: nodeId || null, containerId }),
  dockerStopContainer: (nodeId, containerId) => invoke('docker_stop_container', { nodeId: nodeId || null, containerId }),
  dockerRestartContainer: (nodeId, containerId) => invoke('docker_restart_container', { nodeId: nodeId || null, containerId }),
  dockerRemoveContainer: (nodeId, containerId, force = false) => invoke('docker_remove_container', { nodeId: nodeId || null, containerId, force }),
  dockerPullImage: (payload) => invoke('docker_pull_image', payload || {}),
  dockerPullStatus: (requestId) => invoke('docker_pull_status', { requestId }),
  dockerListImages: (nodeId) => invoke('docker_list_images', { nodeId: nodeId || null }),
  dockerListNodes: () => invoke('docker_list_nodes', {}),
  dockerAddNode: (name, endpoint) => invoke('docker_add_node', { name, endpoint }),
  dockerRemoveNode: (nodeId) => invoke('docker_remove_node', { nodeId }),
  dockerClusterOverview: () => invoke('docker_cluster_overview', {}),


  // 前端热更新
  checkFrontendUpdate: () => invoke('check_frontend_update'),
  downloadFrontendUpdate: (url, expectedHash, version) => invoke('download_frontend_update', { url, expectedHash: expectedHash || '', version: version || '' }),
  rollbackFrontendUpdate: () => invoke('rollback_frontend_update'),
  getUpdateStatus: () => invoke('get_update_status'),

  // 数据目录 & 图片存储
  ensureDataDir: () => invoke('assistant_ensure_data_dir'),
  saveImage: (id, data) => invoke('assistant_save_image', { id, data }),
  loadImage: (id) => invoke('assistant_load_image', { id }),
  deleteImage: (id) => invoke('assistant_delete_image', { id }),

  // 云端媒体生成
  readMediaConfig: () => cachedInvoke('read_media_config', {}, 10000),
  writeMediaConfig: (config) => {
    invalidate('read_media_config')
    return invoke('write_media_config', { config })
  },
  testMediaProvider: (provider = 'volcengine') => invoke('test_media_provider', { provider }),
  fetchMediaModels: (provider = 'volcengine') => invoke('fetch_media_models', { provider }),
  generateImage: (request) => {
    invalidate('list_media_jobs')
    return invoke('generate_image', { request })
  },
  createVideoTask: (request) => {
    invalidate('list_media_jobs')
    return invoke('create_video_task', { request })
  },
  pollVideoTask: (jobId) => {
    invalidate('list_media_jobs')
    return invoke('poll_video_task', { jobId })
  },
  cancelMediaJob: (jobId) => {
    invalidate('list_media_jobs')
    return invoke('cancel_media_job', { jobId })
  },
  listMediaJobs: (filter = {}) => cachedInvoke('list_media_jobs', { filter }, 1000),
  deleteMediaJob: (jobId, deleteAssets = true) => {
    invalidate('list_media_jobs')
    return invoke('delete_media_job', { jobId, deleteAssets })
  },
  revealMediaAsset: (path, root = '') => invoke('reveal_media_asset', { path, root }),
  revealMediaOutputDir: () => invoke('reveal_media_output_dir', {}),
  loadMediaAsset: (path, root = '') => invoke('load_media_asset', { path, root }),

  // Hermes Agent 管理
  checkPython: () => cachedInvoke('check_python', {}, 60000),
  checkHermes: () => cachedInvoke('check_hermes', {}, 30000),
  installHermes: (method = 'uv-tool', extras = []) => invoke('install_hermes', { method, extras }),
  configureHermes: (provider, apiKey, model, baseUrl) => invoke('configure_hermes', { provider, apiKey, model: model || null, baseUrl: baseUrl || null }),
  hermesGatewayAction: (action) => invoke('hermes_gateway_action', { action }),
  hermesHealthCheck: () => invoke('hermes_health_check'),
  hermesProbeGateway: (url) => invoke('hermes_probe_gateway', { url }),
  hermesCapabilities: () => invoke('hermes_capabilities'),
  hermesApiProxy: (method, path, body, headers) => invoke('hermes_api_proxy', { method, path, body: body || null, headers: headers || null }),
  hermesAgentRun: (input, sessionId, conversationHistory, instructions, attachments) => invoke('hermes_agent_run', { input, sessionId: sessionId || null, conversationHistory: conversationHistory || null, instructions: instructions || null, attachments: attachments && attachments.length ? attachments : null }),
  hermesAgentRunStream: (input, sessionId, conversationHistory, instructions, onEvent, options) => webStreamInvoke('hermes_agent_run_stream', { input, sessionId: sessionId || null, conversationHistory: conversationHistory || null, instructions: instructions || null }, onEvent, options),
  // Batch 1 §D + §C-bis: 真正中断 + Approval Flow（用 run_id）
  hermesRunStop: (runId) => invoke('hermes_run_stop', { runId }),
  hermesRunApproval: (runId, choice) => invoke('hermes_run_approval', { runId, choice }),
  // Batch 2 §I: 流恢复 — 查 run 状态
  hermesRunStatus: (runId) => invoke('hermes_run_status', { runId }),
  // Batch 1 §E: 会话消息导出（走 dashboard /api/sessions/{id}/messages）
  hermesSessionExport: (sessionId) => invoke('hermes_session_export', { sessionId }),
  // Batch 2 §H 基础设施: 通用 Dashboard 9119 HTTP 代理
  hermesDashboardApi: (method, path, body, headers) => invoke('hermes_dashboard_api_proxy', {
    method, path,
    body: body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: headers || null,
  }),
  // Batch 2 §G: 多 Gateway 看板
  hermesMultiGatewayList: () => invoke('hermes_multi_gateway_list'),
  hermesMultiGatewayAdd: (name, profile) => invoke('hermes_multi_gateway_add', { name, profile }),
  hermesMultiGatewayRemove: (name) => invoke('hermes_multi_gateway_remove', { name }),
  hermesMultiGatewayStart: (name) => invoke('hermes_multi_gateway_start', { name }),
  hermesMultiGatewayStop: (name) => invoke('hermes_multi_gateway_stop', { name }),
  // Batch 3 §L: 文件管理器（限定在 hermes_home 子树内）
  hermesFsList: (path = '') => invoke('hermes_fs_list', { path }),
  hermesFsRead: (path) => invoke('hermes_fs_read', { path }),
  hermesFsWrite: (path, content) => invoke('hermes_fs_write', { path, content }),
  hermesReadConfig: () => invoke('hermes_read_config'),
  hermesReadConfigFull: () => invoke('hermes_read_config_full'),
  hermesChannelConfigRead: () => invoke('hermes_channel_config_read'),
  hermesChannelConfigSave: (platform, form) => invoke('hermes_channel_config_save', { platform, form }),
  hermesSessionRuntimeConfigRead: () => invoke('hermes_session_runtime_config_read'),
  hermesSessionRuntimeConfigSave: (form) => invoke('hermes_session_runtime_config_save', { form }),
  hermesCompressionConfigRead: () => invoke('hermes_compression_config_read'),
  hermesCompressionConfigSave: (form) => invoke('hermes_compression_config_save', { form }),
  hermesPromptCachingConfigRead: () => invoke('hermes_prompt_caching_config_read'),
  hermesPromptCachingConfigSave: (form) => invoke('hermes_prompt_caching_config_save', { form }),
  hermesOpenrouterCacheConfigRead: () => invoke('hermes_openrouter_cache_config_read'),
  hermesOpenrouterCacheConfigSave: (form) => invoke('hermes_openrouter_cache_config_save', { form }),
  hermesProviderRoutingConfigRead: () => invoke('hermes_provider_routing_config_read'),
  hermesProviderRoutingConfigSave: (form) => invoke('hermes_provider_routing_config_save', { form }),
  hermesAuxiliaryConfigRead: () => invoke('hermes_auxiliary_config_read'),
  hermesAuxiliaryConfigSave: (form) => invoke('hermes_auxiliary_config_save', { form }),
  hermesToolLoopGuardrailsConfigRead: () => invoke('hermes_tool_loop_guardrails_config_read'),
  hermesToolLoopGuardrailsConfigSave: (form) => invoke('hermes_tool_loop_guardrails_config_save', { form }),
  hermesMemoryConfigRead: () => invoke('hermes_memory_config_read'),
  hermesMemoryConfigSave: (form) => invoke('hermes_memory_config_save', { form }),
  hermesSkillsConfigRead: () => invoke('hermes_skills_config_read'),
  hermesSkillsConfigSave: (form) => invoke('hermes_skills_config_save', { form }),
  hermesCuratorConfigRead: () => invoke('hermes_curator_config_read'),
  hermesCuratorConfigSave: (form) => invoke('hermes_curator_config_save', { form }),
  hermesQuickCommandsConfigRead: () => invoke('hermes_quick_commands_config_read'),
  hermesQuickCommandsConfigSave: (form) => invoke('hermes_quick_commands_config_save', { form }),
  hermesModelConfigRead: () => invoke('hermes_model_config_read'),
  hermesModelConfigSave: (form) => invoke('hermes_model_config_save', { form }),
  hermesModelAliasesConfigRead: () => invoke('hermes_model_aliases_config_read'),
  hermesModelAliasesConfigSave: (form) => invoke('hermes_model_aliases_config_save', { form }),
  hermesHooksConfigRead: () => invoke('hermes_hooks_config_read'),
  hermesHooksConfigSave: (form) => invoke('hermes_hooks_config_save', { form }),
  hermesProviderOverridesConfigRead: () => invoke('hermes_provider_overrides_config_read'),
  hermesProviderOverridesConfigSave: (form) => invoke('hermes_provider_overrides_config_save', { form }),
  hermesMcpServersConfigRead: () => invoke('hermes_mcp_servers_config_read'),
  hermesMcpServersConfigSave: (form) => invoke('hermes_mcp_servers_config_save', { form }),
  hermesAgentToolsetsConfigRead: () => invoke('hermes_agent_toolsets_config_read'),
  hermesAgentToolsetsConfigSave: (form) => invoke('hermes_agent_toolsets_config_save', { form }),
  hermesPlatformToolsetsConfigRead: () => invoke('hermes_platform_toolsets_config_read'),
  hermesPlatformToolsetsConfigSave: (form) => invoke('hermes_platform_toolsets_config_save', { form }),
  hermesAgentRuntimeConfigRead: () => invoke('hermes_agent_runtime_config_read'),
  hermesAgentRuntimeConfigSave: (form) => invoke('hermes_agent_runtime_config_save', { form }),
  hermesUnauthorizedDmConfigRead: () => invoke('hermes_unauthorized_dm_config_read'),
  hermesUnauthorizedDmConfigSave: (form) => invoke('hermes_unauthorized_dm_config_save', { form }),
  hermesSecurityConfigRead: () => invoke('hermes_security_config_read'),
  hermesSecurityConfigSave: (form) => invoke('hermes_security_config_save', { form }),
  hermesDisplayConfigRead: () => invoke('hermes_display_config_read'),
  hermesDisplayConfigSave: (form) => invoke('hermes_display_config_save', { form }),
  hermesKanbanConfigRead: () => invoke('hermes_kanban_config_read'),
  hermesKanbanConfigSave: (form) => invoke('hermes_kanban_config_save', { form }),
  hermesHumanDelayConfigRead: () => invoke('hermes_human_delay_config_read'),
  hermesHumanDelayConfigSave: (form) => invoke('hermes_human_delay_config_save', { form }),
  hermesStreamingConfigRead: () => invoke('hermes_streaming_config_read'),
  hermesStreamingConfigSave: (form) => invoke('hermes_streaming_config_save', { form }),
  hermesExecutionLimitsConfigRead: () => invoke('hermes_execution_limits_config_read'),
  hermesExecutionLimitsConfigSave: (form) => invoke('hermes_execution_limits_config_save', { form }),
  hermesIoSafetyConfigRead: () => invoke('hermes_io_safety_config_read'),
  hermesIoSafetyConfigSave: (form) => invoke('hermes_io_safety_config_save', { form }),
  hermesCheckpointsConfigRead: () => invoke('hermes_checkpoints_config_read'),
  hermesCheckpointsConfigSave: (form) => invoke('hermes_checkpoints_config_save', { form }),
  hermesCronConfigRead: () => invoke('hermes_cron_config_read'),
  hermesCronConfigSave: (form) => invoke('hermes_cron_config_save', { form }),
  hermesSessionsMaintenanceConfigRead: () => invoke('hermes_sessions_maintenance_config_read'),
  hermesSessionsMaintenanceConfigSave: (form) => invoke('hermes_sessions_maintenance_config_save', { form }),
  hermesUpdatesConfigRead: () => invoke('hermes_updates_config_read'),
  hermesUpdatesConfigSave: (form) => invoke('hermes_updates_config_save', { form }),
  hermesLoggingConfigRead: () => invoke('hermes_logging_config_read'),
  hermesLoggingConfigSave: (form) => invoke('hermes_logging_config_save', { form }),
  hermesApprovalsConfigRead: () => invoke('hermes_approvals_config_read'),
  hermesApprovalsConfigSave: (form) => invoke('hermes_approvals_config_save', { form }),
  hermesPrivacyConfigRead: () => invoke('hermes_privacy_config_read'),
  hermesPrivacyConfigSave: (form) => invoke('hermes_privacy_config_save', { form }),
  hermesBrowserConfigRead: () => invoke('hermes_browser_config_read'),
  hermesBrowserConfigSave: (form) => invoke('hermes_browser_config_save', { form }),
  hermesWebConfigRead: () => invoke('hermes_web_config_read'),
  hermesWebConfigSave: (form) => invoke('hermes_web_config_save', { form }),
  hermesLspConfigRead: () => invoke('hermes_lsp_config_read'),
  hermesLspConfigSave: (form) => invoke('hermes_lsp_config_save', { form }),
  hermesModelCatalogConfigRead: () => invoke('hermes_model_catalog_config_read'),
  hermesModelCatalogConfigSave: (form) => invoke('hermes_model_catalog_config_save', { form }),
  hermesXSearchConfigRead: () => invoke('hermes_x_search_config_read'),
  hermesXSearchConfigSave: (form) => invoke('hermes_x_search_config_save', { form }),
  hermesContextConfigRead: () => invoke('hermes_context_config_read'),
  hermesContextConfigSave: (form) => invoke('hermes_context_config_save', { form }),
  hermesSttConfigRead: () => invoke('hermes_stt_config_read'),
  hermesSttConfigSave: (form) => invoke('hermes_stt_config_save', { form }),
  hermesTtsVoiceConfigRead: () => invoke('hermes_tts_voice_config_read'),
  hermesTtsVoiceConfigSave: (form) => invoke('hermes_tts_voice_config_save', { form }),
  hermesTerminalConfigRead: () => invoke('hermes_terminal_config_read'),
  hermesTerminalConfigSave: (form) => invoke('hermes_terminal_config_save', { form }),
  hermesLazyDepsFeatures: () => cachedInvoke('hermes_lazy_deps_features', {}, 600000),
  hermesLazyDepsStatus: (features) => invoke('hermes_lazy_deps_status', { features }),
  hermesLazyDepsEnsure: (feature) => invoke('hermes_lazy_deps_ensure', { feature }),
  hermesFetchModels: (baseUrl, apiKey, apiType, provider) => invoke('hermes_fetch_models', { baseUrl, apiKey, apiType: apiType || null, provider: provider || null }),
  hermesUpdateModel: (model, provider) => invoke('hermes_update_model', { model, provider: provider || null }),
  hermesListProviders: () => cachedInvoke('hermes_list_providers', {}, 600000),
  hermesEnvReadUnmanaged: () => invoke('hermes_env_read_unmanaged'),
  hermesEnvSet: (key, value) => invoke('hermes_env_set', { key, value }),
  hermesSyncProvider: ({ provider, apiKey, baseUrl = '', model = '', setDefault = false }) => {
    invalidate('switch_apps_status')
    return invoke('hermes_sync_provider', {
      provider,
      apiKey,
      baseUrl: baseUrl || null,
      model: model || null,
      setDefault,
    })
  },
  hermesEnvDelete: (key) => invoke('hermes_env_delete', { key }),
  hermesEnvReveal: (key) => invoke('hermes_env_reveal', { key }),
  hermesConfigRawRead: () => invoke('hermes_config_raw_read'),
  hermesConfigRawWrite: (yamlText) => invoke('hermes_config_raw_write', { yamlText }),
  hermesDetectEnvironments: () => invoke('hermes_detect_environments'),
  hermesSetGatewayUrl: (url) => invoke('hermes_set_gateway_url', { url: url || null }),
  updateHermes: () => invoke('update_hermes'),
  uninstallHermes: (cleanConfig = false) => invoke('uninstall_hermes', { cleanConfig }),

  // Hermes Sessions / Logs / Skills / Memory
  hermesSessionsList: (source, limit, profile) => invoke('hermes_sessions_list', { source: source || null, limit: limit || null, profile: profile || null }),
  hermesSessionsSummaryList: (source, limit, profile) => invoke('hermes_sessions_summary_list', { source: source || null, limit: limit || null, profile: profile || null }),
  hermesUsageAnalytics: (days, profile) => invoke('hermes_usage_analytics', { days: days || 30, profile: profile || null }),
  hermesSessionDetail: (sessionId, profile) => invoke('hermes_session_detail', { sessionId, profile: profile || null }),
  hermesSessionDelete: (sessionId, profile) => invoke('hermes_session_delete', { sessionId, profile: profile || null }),
  hermesSessionRename: (sessionId, title, profile) => invoke('hermes_session_rename', { sessionId, title, profile: profile || null }),
  hermesProfilesList: () => invoke('hermes_profiles_list'),
  hermesProfileUse: (name) => invoke('hermes_profile_use', { name }),
  hermesLogsList: () => invoke('hermes_logs_list'),
  hermesLogsRead: (name, lines, level) => invoke('hermes_logs_read', { name, lines: lines || 200, level: level || null }),
  hermesLogsDownload: (name, saveToDisk = isTauriRuntime()) => invoke('hermes_logs_download', { name, saveToDisk }),
  hermesDashboardThemes: () => invoke('hermes_dashboard_themes'),
  hermesDashboardThemeSet: (name) => invoke('hermes_dashboard_theme_set', { name }),
  hermesDashboardPlugins: () => invoke('hermes_dashboard_plugins'),
  hermesDashboardPluginsRescan: () => invoke('hermes_dashboard_plugins_rescan'),
  hermesDashboardProbe: () => invoke('hermes_dashboard_probe'),
  hermesDashboardStart: () => invoke('hermes_dashboard_start'),
  hermesDashboardStop: () => invoke('hermes_dashboard_stop'),
  hermesToolsetsList: () => invoke('hermes_toolsets_list'),
  hermesCronJobsList: () => invoke('hermes_cron_jobs_list'),
  hermesSkillsList: () => invoke('hermes_skills_list'),
  hermesSkillDetail: (filePath) => invoke('hermes_skill_detail', { filePath }),
  hermesSkillToggle: (name, enabled) => invoke('hermes_skill_toggle', { name, enabled }),
  hermesSkillFiles: (category, skill) => invoke('hermes_skill_files', { category, skill }),
  hermesSkillWrite: (filePath, content) => invoke('hermes_skill_write', { filePath, content }),
  hermesMemoryRead: (type) => invoke('hermes_memory_read', { type: type || 'memory' }),
  hermesMemoryWrite: (type, content) => invoke('hermes_memory_write', { type: type || 'memory', content }),
  hermesMemoryReadAll: () => invoke('hermes_memory_read_all'),
}
