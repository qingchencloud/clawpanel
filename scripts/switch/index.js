/**
 * Switch Web 端命令集合入口（挂载至 scripts/dev-api.js，仅需极少量胶水代码）
 */
import { openSwitchStore, normalizeProviderInput, sanitizeProviderForRead } from './db.js'
import { LocalRouter } from './router.js'
import { probeProviders } from './probe.js'
import { detectAllApps, planAppApply, applyAppPlan, installCliApp } from './adapters.js'
import { restoreSnapshot } from './snapshot.js'

export function createSwitchRuntime({ getOpenclawDir, getNpmRegistry } = {}) {
  let storePromise = null
  let storeInstance = null
  let routerInstance = null

  async function ensureReady() {
    if (storeInstance && routerInstance) return { store: storeInstance, router: routerInstance }
    if (!storePromise) {
      storePromise = (async () => {
        const dir = typeof getOpenclawDir === 'function' ? getOpenclawDir() : undefined
        const store = await openSwitchStore(dir)
        const router = new LocalRouter(store)
        storeInstance = store
        routerInstance = router
        return { store, router }
      })().catch(err => {
        storePromise = null
        throw err
      })
    }
    return storePromise
  }

  async function init() {
    try {
      const { store, router } = await ensureReady()
      const settings = store.getRouterSettings()
      if (settings.autoStart) {
        await router.start().catch(err => console.warn('[switch/router] 自动启动失败:', err.message))
      }
    } catch (err) {
      console.warn('[switch] 初始化失败:', err.message)
    }
  }

  async function dispose() {
    try {
      if (routerInstance) await routerInstance.stop()
    } catch {}
    try {
      if (storeInstance) storeInstance.close()
    } catch {}
    routerInstance = null
    storeInstance = null
    storePromise = null
  }

  const handlers = {
    async switch_providers_list() {
      const { store, router } = await ensureReady()
      const breakers = router.breakers.snapshot()
      const providers = store.listProvidersPrivate().map(p => ({
        ...sanitizeProviderForRead(p),
        health: breakers[p.id] || { state: 'closed', consecutiveFailures: 0, cooldownRemainingSecs: 0, lastError: '' },
      }))
      return { providers }
    },

    async switch_provider_save({ provider } = {}) {
      const { store, router } = await ensureReady()
      const existing = provider?.id ? store.getProviderPrivate(provider.id) : null
      const normalized = normalizeProviderInput(provider, existing, (store.listProvidersPrivate().length + 1) * 10)
      store.upsertProvider(normalized)
      router.breakers.reset(normalized.id)
      return { provider: sanitizeProviderForRead(normalized) }
    },

    async switch_provider_delete({ id } = {}) {
      const { store, router } = await ensureReady()
      const deleted = store.deleteProvider(id)
      router.breakers.reset(id)
      return { deleted }
    },

    async switch_providers_probe({ ids = null } = {}) {
      const { store } = await ensureReady()
      let providers = store.listProvidersPrivate().filter(p => p.enabled)
      if (Array.isArray(ids) && ids.length) {
        const set = new Set(ids)
        providers = providers.filter(p => set.has(p.id))
      }
      const results = await probeProviders(providers)
      return { results }
    },

    async switch_router_status() {
      const { router } = await ensureReady()
      return router.getStatus()
    },

    async switch_router_control({ action = 'status', port = null, autoStart = null, failoverThreshold = null, cooldownSecs = null } = {}) {
      const { store, router } = await ensureReady()
      const cur = store.getRouterSettings()
      let dirty = false
      if (Number.isInteger(Number(port)) && Number(port) >= 1024 && Number(port) <= 65535) {
        cur.port = Number(port)
        dirty = true
      }
      if (typeof autoStart === 'boolean') { cur.autoStart = autoStart; dirty = true }
      if (Number.isInteger(Number(failoverThreshold)) && Number(failoverThreshold) >= 1) {
        cur.failoverThreshold = Number(failoverThreshold)
        dirty = true
      }
      if (Number.isInteger(Number(cooldownSecs)) && Number(cooldownSecs) >= 5) {
        cur.cooldownSecs = Number(cooldownSecs)
        dirty = true
      }
      if (dirty) {
        store.saveRouterSettings(cur)
        router.reloadSettings()
      }
      if (action === 'start') return router.start(cur.port)
      if (action === 'stop') return router.stop()
      if (action === 'restart') {
        await router.stop()
        return router.start(cur.port)
      }
      return router.getStatus()
    },

    async switch_apps_status() {
      const { store, router } = await ensureReady()
      return {
        apps: detectAllApps(store),
        router: router.getStatus(),
      }
    },

    async switch_app_plan_apply(args = {}) {
      const { store, router } = await ensureReady()
      const plan = planAppApply(store, args, {
        activeRouterPort: router.running ? router.port : undefined,
      })
      return {
        appId: plan.appId,
        routeMode: plan.routeMode,
        providerId: plan.providerId,
        modelId: plan.modelId,
        warnings: plan.warnings,
        files: plan.files.map(f => ({
          path: f.path,
          exists: f.exists,
          changed: f.changed,
          diff: f.diff,
          summary: f.summary,
        })),
      }
    },

    async switch_app_apply(args = {}) {
      const { store, router } = await ensureReady()
      if (args?.routeMode === 'router' && !router.running) {
        await router.start()
      }
      return applyAppPlan(store, args, {
        activeRouterPort: router.running ? router.port : undefined,
      })
    },

    async switch_app_update_routing({ appId, activeProviderId, activeModelId, tierModels, failoverChain, failoverEnabled, officialFallback } = {}) {
      const { store } = await ensureReady()
      const id = String(appId || '').trim()
      if (!id) throw new Error('appId 不能为空')
      const prev = store.getAppBinding(id) || {
        appId: id,
        routeMode: 'router',
        activeProviderId: '',
        activeModelId: '',
        tierModels: {},
        failoverChain: [],
        failoverEnabled: true,
        officialFallback: false,
        lastSyncedHash: '',
      }
      const next = {
        ...prev,
        appId: id,
        activeProviderId: activeProviderId !== undefined ? String(activeProviderId || '') : prev.activeProviderId,
        activeModelId: activeModelId !== undefined ? String(activeModelId || '') : prev.activeModelId,
        tierModels: tierModels !== undefined ? tierModels : prev.tierModels,
        failoverChain: Array.isArray(failoverChain) ? failoverChain : prev.failoverChain,
        failoverEnabled: typeof failoverEnabled === 'boolean' ? failoverEnabled : prev.failoverEnabled,
        officialFallback: typeof officialFallback === 'boolean' ? officialFallback : prev.officialFallback,
        updatedAt: new Date().toISOString(),
      }
      store.upsertAppBinding(next)
      return { ok: true, binding: next }
    },

    async switch_app_install({ appId } = {}) {
      const registry = typeof getNpmRegistry === 'function' ? getNpmRegistry() : ''
      return installCliApp(appId, { npmRegistry: registry })
    },

    async switch_traffic_query(args = {}) {
      const { store } = await ensureReady()
      return store.queryTraffic(args || {})
    },

    async switch_snapshots_list({ appId = '', limit = 50 } = {}) {
      const { store } = await ensureReady()
      return { snapshots: store.listSnapshots(appId, limit) }
    },

    async switch_snapshot_restore({ snapshotId } = {}) {
      const { store } = await ensureReady()
      const snap = restoreSnapshot(store, snapshotId)
      return { ok: true, snapshot: snap }
    },
  }

  return { init, dispose, ensureReady, handlers }
}
