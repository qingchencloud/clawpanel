/**
 * 引擎管理器
 * 管理多引擎（OpenClaw / Hermes Agent / ...）的注册、切换与 URL 单一事实源状态对齐
 */
import { api, invalidate } from './tauri-api.js'
import { registerRoute } from '../router.js'
import { currentRoutePath, isSwitchHubRoute } from './hub-routes.js'

const _engines = Object.create(null)
let _activeEngine = null
let _listeners = []
let _needsInitialEngineChoice = false
let _engineSetupDeferred = false
const _bootPromises = new Map()

/**
 * 纯函数：由路由路径推导所属受管引擎 ID（URL 单一事实源）
 * - `/h` / `/h/*` -> 'hermes'
 * - `/dsh` / `/dsh/*` -> 'deepseek-harness'
 * - `/opencode` / `/opencode/*` -> 'opencode'
 * - `/pi` / `/pi/*` -> 'pi'
 * - Switch Hub 主路由（`/apps`, `/router`, `/assets`, `/activity`, `/settings`, `/account`, `/about`, `/x/landing` 等）与 `/glossary` -> null
 * - 其余非 Hub 深度管理路由（`/dashboard`, `/services`, `/models`, `/gateway`, `/chat`, `/agents`, `/memory`, `/cron`, `/logs`, `/channels`, `/security`, `/skills`, `/dreaming`, `/communication`, `/setup`, `/config`, `/instances` 等）-> 'openclaw'
 * @param {string} route
 * @returns {string | null}
 */
export function resolveEngineIdByRoute(route) {
  const clean = currentRoutePath(route)
  if (clean === '/h' || clean.startsWith('/h/')) return 'hermes'
  if (clean === '/dsh' || clean.startsWith('/dsh/')) return 'deepseek-harness'
  if (clean === '/opencode' || clean.startsWith('/opencode/')) return 'opencode'
  if (clean === '/pi' || clean.startsWith('/pi/')) return 'pi'
  if (isSwitchHubRoute(clean) || clean === '/glossary') return null
  return 'openclaw'
}

/** 同步设置 body[data-active-engine]，避免 Hub 路由残留其他引擎专属样式（如 Hermes 编辑室侧栏） */
function syncBodyActiveEngine(route, activeEngineId) {
  if (typeof document === 'undefined' || !document.body) return
  const clean = currentRoutePath(route)
  if (isSwitchHubRoute(clean)) {
    document.body.dataset.activeEngine = 'hub'
    return
  }
  document.body.dataset.activeEngine = activeEngineId || 'openclaw'
}

/** 后台启动受管引擎（带去重与 10 秒超时保护，不阻塞页面首帧渲染） */
function bootEngineSafe(engine) {
  if (!engine?.boot) return Promise.resolve()
  if (_bootPromises.has(engine.id)) return _bootPromises.get(engine.id)
  const p = Promise.race([
    Promise.resolve().then(() => engine.boot()),
    new Promise((_, reject) => setTimeout(() => reject(new Error('engine boot timeout')), 10000)),
  ]).catch((e) => {
    console.warn('[engine-manager] boot 失败或超时:', e)
  }).finally(() => {
    _bootPromises.delete(engine.id)
  })
  _bootPromises.set(engine.id, p)
  return p
}

/** 注册引擎 */
export function registerEngine(engine) {
  _engines[engine.id] = engine
}

/** 获取所有已注册引擎 */
export function listEngines() {
  return Object.values(_engines).map(e => ({
    id: e.id,
    name: e.name,
    icon: e.icon || '',
    description: e.description || '',
  }))
}

/** 获取当前激活的引擎 */
export function getActiveEngine() {
  return _activeEngine
}

/** 获取引擎 ID */
export function getActiveEngineId() {
  return _activeEngine?.id || 'openclaw'
}

export function needsInitialEngineChoice() {
  return _needsInitialEngineChoice
}

export function isEngineSetupDeferred() {
  return _engineSetupDeferred
}

/** 按 ID 获取引擎 */
export function getEngine(id) {
  return _engines[id] || null
}

/** 监听引擎切换事件 */
export function onEngineChange(fn) {
  _listeners.push(fn)
  return () => { _listeners = _listeners.filter(cb => cb !== fn) }
}

/**
 * 初始化引擎管理器：优先按当前 URL 推导引擎，其次读取 clawpanel.json 中的 engineMode
 * 在 main.js boot() 中调用
 */
export async function initEngineManager(initialRoute = '') {
  let mode = 'openclaw'
  _engineSetupDeferred = false
  let hasChoice = false
  try {
    const cfg = await api.readPanelConfig()
    hasChoice = !!cfg?.engineSetupChoice
    if (cfg?.engineMode === 'deferred') {
      _engineSetupDeferred = true
    } else if (cfg?.engineMode === 'both') {
      mode = 'openclaw'
    } else if (cfg?.engineMode && _engines[cfg.engineMode]) {
      mode = cfg.engineMode
    }
  } catch {}
  // “是否需要走首次选择”仅取决于用户有没有真正点过 /engine-select 或引擎切换器；
  // 单纯有 engineMode 但没有 engineSetupChoice（旧版本/历史数据）依然视为未选择，
  // 这样 OpenClaw 没装好的情况下能走到选择页，而不是被默认拉到 /setup。
  _needsInitialEngineChoice = !hasChoice

  const route = initialRoute || (typeof window !== 'undefined' ? window.location.hash : '')
  const routeEngineId = resolveEngineIdByRoute(route)
  if (routeEngineId && _engines[routeEngineId]) {
    mode = routeEngineId
  }

  await activateEngine(mode, { boot: false })
  syncBodyActiveEngine(route, mode)
}

export async function applyEngineSelection({ activeEngineId = 'openclaw', enabledEngineIds = [], deferred = false, choice = '', engineMode = '' } = {}) {
  const mode = deferred ? 'openclaw' : activeEngineId
  if (!_engines[mode]) {
    throw new Error(`unknown engine: ${mode}`)
  }
  const enabled = Array.isArray(enabledEngineIds)
    ? enabledEngineIds.filter((id, idx, arr) => _engines[id] && arr.indexOf(id) === idx)
    : []
  const cfg = await api.readPanelConfig().catch(() => ({}))
  cfg.engineMode = deferred ? 'deferred' : (engineMode || mode)
  cfg.enabledEngines = deferred ? [] : (enabled.length ? enabled : [mode])
  if (choice) cfg.engineSetupChoice = choice
  await api.writePanelConfig(cfg)
  _needsInitialEngineChoice = false
  _engineSetupDeferred = !!deferred
  await activateEngine(mode, { boot: true })
}

export async function adoptActiveEngineSelection({ enabledEngineIds = [], choice = '' } = {}) {
  const engine = _activeEngine
  if (!engine) return
  const enabled = Array.isArray(enabledEngineIds)
    ? enabledEngineIds.filter((id, idx, arr) => _engines[id] && arr.indexOf(id) === idx)
    : []
  const cfg = await api.readPanelConfig().catch(() => ({}))
  if (!cfg.engineMode) {
    cfg.engineMode = engine.id
    cfg.enabledEngines = enabled.length ? enabled : [engine.id]
    if (choice) cfg.engineSetupChoice = choice
    await api.writePanelConfig(cfg)
  }
  _needsInitialEngineChoice = false
  _engineSetupDeferred = false
}

/**
 * 激活指定引擎（注册路由 + 同步更新活跃引擎与通知；不篡改全局 defaultRoute，也不写盘 clawpanel.json）
 * @param {string} id 引擎 ID
 * @param {boolean | { boot?: boolean, route?: string }} [options]
 */
export async function activateEngine(id, options = false) {
  const engine = _engines[id]
  if (!engine) {
    console.error(`[engine-manager] 未知引擎: ${id}`)
    return false
  }

  const opts = typeof options === 'object' && options !== null ? options : {}
  const shouldBoot = opts.boot === true || options === true
  const routeHint = opts.route ?? (typeof window !== 'undefined' ? window.location.hash : '')
  const alreadyActive = _activeEngine?.id === id

  if (alreadyActive) {
    syncBodyActiveEngine(routeHint, engine.id)
    return true
  }

  // 清理旧引擎 + 重置 API 缓存与 in-flight，避免旧引擎 pending 请求阻塞新引擎页面
  if (_activeEngine && _activeEngine.id !== id) {
    if (_activeEngine.cleanup) {
      try { _activeEngine.cleanup() } catch {}
    }
    try { invalidate() } catch {}
  }

  _activeEngine = engine

  // 设置 body[data-active-engine]，仅在受管引擎深度视图生效；Switch Hub 视图保持 'hub' 不受引擎样式污染
  syncBodyActiveEngine(routeHint, engine.id)

  // 晴辰助手是全局工作区，进入时不切换当前引擎。
  registerRoute('/assistant', () => import('../pages/assistant.js'))
  // 注册引擎路由（禁止覆盖全局 setDefaultRoute('/apps')）
  const routes = engine.getRoutes()
  for (const r of routes) {
    registerRoute(r.path, r.loader)
  }

  // 先同步通知监听者（立即对齐侧边栏与横幅），再异步探测状态
  _listeners.forEach(fn => { try { fn(engine) } catch {} })

  if (shouldBoot && engine.boot) {
    await bootEngineSafe(engine)
  }

  return true
}

/**
 * 按当前 URL 路由幂等同步激活引擎、body[data-active-engine] 与后台轮询。
 * 供 hashchange / 浏览器前进后退 / 刷新 / 深度向导跳转时统一调用。
 * @param {string} [route]
 */
export function syncEngineByRoute(route) {
  const targetRoute = route ?? (typeof window !== 'undefined' ? window.location.hash : '')
  const targetId = resolveEngineIdByRoute(targetRoute)
  if (!targetId) {
    // Hub 视图与共享页面不篡改当前 _activeEngine（保留 /assistant 等语义上下文），仅同步 body 属性隔离引擎皮肤
    syncBodyActiveEngine(targetRoute, _activeEngine?.id || 'openclaw')
    return _activeEngine
  }
  const engine = _engines[targetId]
  if (!engine) {
    syncBodyActiveEngine(targetRoute, _activeEngine?.id || 'openclaw')
    return _activeEngine
  }
  if (_activeEngine?.id === targetId) {
    syncBodyActiveEngine(targetRoute, targetId)
    return engine
  }
  // activateEngine 会在首个 await 前同步完成 _activeEngine、body 属性、路由与 _listeners 通知
  void activateEngine(targetId, { boot: true, route: targetRoute })
  return engine
}

/**
 * 切换引擎（不写盘 clawpanel.json，避免仅进入深度视图就改动用户配置文件）
 */
export async function switchEngine(id) {
  if (_activeEngine?.id === id) {
    syncBodyActiveEngine(typeof window !== 'undefined' ? window.location.hash : '', id)
    return
  }
  await activateEngine(id, { boot: true })
}
