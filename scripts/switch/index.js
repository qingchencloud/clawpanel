/**
 * Switch Web 端命令集合入口（挂载至 scripts/dev-api.js，仅需极少量胶水代码）
 */
import { openSwitchStore, normalizeProviderInput, sanitizeProviderForRead } from './db.js'
import { LocalRouter } from './router.js'
import { probeProviders, streamCheckProvider } from './probe.js'
import {
  detectAllApps,
  planAppApply,
  applyAppPlan,
  checkAppUpdate,
  launchApp,
  appCompatCheck,
  getCommonConfig,
  saveCommonConfig,
} from './adapters.js'
import { findCatalogApp } from './catalog.js'
import { getLifecycleProgress, runAppLifecycle } from './lifecycle.js'
import {
  listMcpOverview,
  saveMcpServer,
  deleteMcpServer,
  planMcpSync,
  applyMcpSync,
  importMcpFromApps,
} from './mcp.js'
import {
  listPromptsOverview,
  savePromptPreset,
  applyPromptPreset,
  importPromptFromApp,
} from './prompts.js'
import {
  listSkillsOverview,
  scanImportSkill,
  toggleSkillApps,
  installSkill,
  deleteSkill,
  listSkillRepos,
  saveSkillRepos,
  browseSkillRepo,
  installRepoSkill,
  installZipSkills,
} from './skills-hub.js'
import { normalizeRectifierConfig } from './rectifier.js'
import { scanEnvConflicts, commentShellEnvLine } from './env-check.js'
import {
  listSessions,
  readSessionDetail,
  deleteSession,
  refreshSessionUsageRollup,
} from './sessions.js'
import { parseDeeplink, applyDeeplinkAsync } from './deeplink.js'
import {
  exportBundle,
  importBundle,
  getWebdavConfigPublic,
  saveWebdavConfig,
  webdavPush,
  webdavPull,
  testWebdavConnection,
} from './sync.js'
import {
  providerPresetsDoc,
  fetchProviderModels,
  testProviderEndpoints,
  detectProviderProtocol,
  queryProviderBalance,
  getOutboundProxy,
  saveOutboundProxy,
} from './presets-net.js'
import { listTerminals, openTerminal, savePreferredTerminal } from './terminal.js'
import {
  listInstances,
  saveInstance,
  deleteInstance,
  launchInstance,
  stopInstance,
  instanceStatus,
} from './instances.js'
import { wslListDistros, wslPlanSync, wslApplySync } from './wsl.js'
import {
  listAccounts,
  captureCurrentAccount,
  saveAccount,
  activateAccount,
  updateAccountMeta,
  deleteAccount,
} from './accounts.js'
import { refreshAccountQuota } from './quota.js'
import { getCliIntegrationStatus, installCliIntegration } from './cli-bridge.js'
import { restoreSnapshot } from './snapshot.js'

export function createSwitchRuntime({ getOpenclawDir, getNpmRegistry } = {}) {
  let storePromise = null
  let storeInstance = null
  let routerInstance = null
  let activeDir = ''
  let lastPlatformWeb = null

  function resolveDesiredDir() {
    const raw = typeof getOpenclawDir === 'function' ? getOpenclawDir() : ''
    return String(raw || '').trim()
  }

  async function ensureReady() {
    const desiredDir = resolveDesiredDir()
    if (storeInstance && routerInstance && activeDir === desiredDir) {
      return { store: storeInstance, router: routerInstance }
    }
    if (storeInstance && routerInstance && activeDir !== desiredDir) {
      if (routerInstance.platformWeb) lastPlatformWeb = routerInstance.platformWeb
      await dispose()
    }
    if (!storePromise) {
      const targetDir = resolveDesiredDir()
      storePromise = (async () => {
        const store = await openSwitchStore(targetDir || undefined)
        const router = new LocalRouter(store)
        if (lastPlatformWeb && typeof router.setPlatformWeb === 'function') {
          router.setPlatformWeb(lastPlatformWeb)
        }
        activeDir = targetDir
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
    if (routerInstance?.platformWeb) lastPlatformWeb = routerInstance.platformWeb
    try {
      if (routerInstance) await routerInstance.stop()
    } catch {}
    try {
      if (storeInstance) storeInstance.close()
    } catch {}
    routerInstance = null
    storeInstance = null
    storePromise = null
    activeDir = ''
  }

  function getRouterTokenSync() {
    try {
      return String(storeInstance?.getRouterSettings?.()?.token || '').trim()
    } catch {
      return ''
    }
  }

  // 生命周期命令共用入口：镜像源每次实时读取（由 lifecycle.js 校验），包名只来自静态目录
  async function runLifecycleCommand(args, action) {
    const appId = typeof args === 'string' ? args : args?.appId
    const registry = typeof getNpmRegistry === 'function' ? getNpmRegistry() : ''
    const { store } = await ensureReady()
    return runAppLifecycle(appId, action, { npmRegistry: registry, store })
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
      const results = await probeProviders(providers, { store })
      return { results }
    },

    async switch_stream_check_provider({ providerId, modelId = '' } = {}) {
      const { store } = await ensureReady()
      return streamCheckProvider(store, { providerId, modelId })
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
      const mode = args?.routeMode === 'router'
        ? 'router'
        : (args?.routeMode === 'aggregate' ? 'aggregate' : 'direct')
      const pid = String(args?.providerId || '').trim()
      const needsRouter = mode === 'router'
        || mode === 'aggregate'
        || (mode === 'direct' && pid === 'clawpanel-official')
      if (needsRouter && !router.running) {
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

    // 应用生命周期四件套：同一执行器、同一串行队列，兼容 { appId } 与裸 appId 字符串
    async switch_app_install(args = {}) {
      return runLifecycleCommand(args, 'install')
    },

    async switch_app_upgrade(args = {}) {
      return runLifecycleCommand(args, 'upgrade')
    },

    async switch_app_reinstall(args = {}) {
      return runLifecycleCommand(args, 'reinstall')
    },

    async switch_app_uninstall(args = {}) {
      return runLifecycleCommand(args, 'uninstall')
    },

    async switch_app_lifecycle_progress() {
      return getLifecycleProgress()
    },

    async switch_apps_reorder({ orderedAppIds } = {}) {
      const { store } = await ensureReady()
      const count = store.reorderAppPreferences(orderedAppIds)
      return { ok: true, count }
    },

    async switch_app_check_update({ appId } = {}) {
      const { store } = await ensureReady()
      const registry = typeof getNpmRegistry === 'function' ? getNpmRegistry() : ''
      return checkAppUpdate(store, { appId }, { npmRegistry: registry })
    },

    async switch_app_launch({ appId } = {}) {
      const { store } = await ensureReady()
      return launchApp(store, { appId })
    },

    async switch_app_compat_check({ appId, providerId = '', modelId = '', routeMode = '' } = {}) {
      const { store } = await ensureReady()
      return appCompatCheck(store, { appId, providerId, modelId, routeMode })
    },

    async switch_get_common_config({ appId = '' } = {}) {
      const { store } = await ensureReady()
      return getCommonConfig(store, appId)
    },

    async switch_save_common_config({ appId = '', snippet, global, apps } = {}) {
      const { store } = await ensureReady()
      return saveCommonConfig(store, { appId, snippet, global, apps })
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

    async switch_app_prefs_save({ appId, visible, pinned, customConfigDir, edition, sortOrder } = {}) {
      const { store } = await ensureReady()
      const id = String(appId || '').trim()
      if (!findCatalogApp(id)) throw new Error(`未知工具: ${id}`)
      const prev = store.getAppPreference(id) || {
        appId: id,
        visible: true,
        pinned: false,
        customConfigDir: '',
        edition: '',
        sortOrder: 100,
        installedAt: '',
      }
      const next = {
        appId: id,
        visible: typeof visible === 'boolean' ? visible : prev.visible,
        pinned: typeof pinned === 'boolean' ? pinned : prev.pinned,
        customConfigDir: customConfigDir !== undefined ? String(customConfigDir || '').trim() : prev.customConfigDir,
        edition: edition !== undefined ? String(edition || '').trim() : prev.edition,
        sortOrder: Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : prev.sortOrder,
        installedAt: prev.installedAt || '',
        updatedAt: new Date().toISOString(),
      }
      store.upsertAppPreference(next)
      return { ok: true, preference: next }
    },

    async switch_mcp_list() {
      const { store } = await ensureReady()
      return listMcpOverview(store)
    },

    async switch_mcp_save({ server, autoSync = false } = {}) {
      const { store } = await ensureReady()
      return saveMcpServer(store, { server, autoSync })
    },

    async switch_mcp_delete({ id, autoSync = false } = {}) {
      const { store } = await ensureReady()
      return deleteMcpServer(store, { id, autoSync })
    },

    async switch_mcp_plan_sync({ appIds = null } = {}) {
      const { store } = await ensureReady()
      const files = planMcpSync(store, { appIds }).map(({ after: _a, ...rest }) => rest)
      return { files }
    },

    async switch_mcp_sync({ appIds = null } = {}) {
      const { store } = await ensureReady()
      return applyMcpSync(store, { appIds })
    },

    async switch_mcp_import_from_apps({ appIds = null } = {}) {
      const { store } = await ensureReady()
      return importMcpFromApps(store, { appIds })
    },

    async switch_prompts_list() {
      const { store } = await ensureReady()
      return listPromptsOverview(store)
    },

    async switch_prompts_save({ preset } = {}) {
      const { store } = await ensureReady()
      return savePromptPreset(store, preset)
    },

    async switch_prompts_delete({ id } = {}) {
      const { store } = await ensureReady()
      return { deleted: store.deletePromptPreset(id) }
    },

    async switch_prompts_apply({ presetId, appIds = [], dryRun = false } = {}) {
      const { store } = await ensureReady()
      return applyPromptPreset(store, { presetId, appIds, dryRun })
    },

    async switch_prompts_import_from_app({ appId, name = '' } = {}) {
      const { store } = await ensureReady()
      return importPromptFromApp(store, { appId, name })
    },

    async switch_skills_list() {
      const { store } = await ensureReady()
      return listSkillsOverview(store)
    },

    async switch_skills_scan_import({ sourcePath, sourceAppId = '', installMode = '' } = {}) {
      const { store } = await ensureReady()
      return scanImportSkill(store, { sourcePath, sourceAppId, installMode })
    },

    async switch_skills_toggle({ slug, enabledApps = [], installMode = '' } = {}) {
      const { store } = await ensureReady()
      return toggleSkillApps(store, { slug, enabledApps, installMode })
    },

    async switch_skills_install({ payload } = {}) {
      const { store } = await ensureReady()
      return installSkill(store, payload)
    },

    async switch_skills_delete({ slug } = {}) {
      const { store } = await ensureReady()
      return deleteSkill(store, { slug })
    },

    // === Milestone 3 ===
    async switch_rectifier_get() {
      const { store } = await ensureReady()
      return normalizeRectifierConfig(store.getMetaJson('router_rectifier'))
    },

    async switch_rectifier_save({ config } = {}) {
      const { store } = await ensureReady()
      const next = normalizeRectifierConfig(config)
      store.setMetaJson('router_rectifier', next)
      return next
    },

    async switch_pricing_list() {
      const { store } = await ensureReady()
      return {
        rules: store.listModelPricing(),
        prefs: store.getMetaJson('pricing_prefs') || { currency: 'USD', cnyRate: 7.25 },
      }
    },

    async switch_pricing_save({
      modelPattern,
      inputPerMtok,
      outputPerMtok,
      cacheReadPerMtok,
      cacheWritePerMtok,
      currency,
      cnyRate,
    } = {}) {
      const { store } = await ensureReady()
      if (modelPattern && String(modelPattern).trim()) {
        store.upsertModelPricing({
          modelPattern,
          inputPerMtok,
          outputPerMtok,
          cacheReadPerMtok,
          cacheWritePerMtok,
        })
      }
      if (currency !== undefined || cnyRate !== undefined) {
        const prev = store.getMetaJson('pricing_prefs') || { currency: 'USD', cnyRate: 7.25 }
        const nextCur = currency === 'CNY' || currency === 'USD' ? currency : (prev.currency || 'USD')
        const nRate = Number(cnyRate)
        const nextRate = Number.isFinite(nRate) && nRate > 0.1 && nRate < 100 ? nRate : (Number(prev.cnyRate) || 7.25)
        store.setMetaJson('pricing_prefs', { currency: nextCur, cnyRate: nextRate })
      }
      return {
        rules: store.listModelPricing(),
        prefs: store.getMetaJson('pricing_prefs') || { currency: 'USD', cnyRate: 7.25 },
      }
    },

    async switch_pricing_delete({ modelPattern } = {}) {
      const { store } = await ensureReady()
      return { deleted: store.deleteModelPricing(modelPattern) }
    },

    async switch_traffic_analytics({ days = 14 } = {}) {
      const { store } = await ensureReady()
      return store.queryTrafficAnalytics(days)
    },

    async switch_usage_rollup_query({ source = 'auto', days = 14, appId = '' } = {}) {
      const { store } = await ensureReady()
      return store.queryUsageRollup({ days, source, appId })
    },

    async switch_usage_rollup_refresh({ force = false } = {}) {
      const { store } = await ensureReady()
      return refreshSessionUsageRollup(store, { force: Boolean(force) })
    },

    async switch_env_scan() {
      return scanEnvConflicts()
    },

    async switch_env_comment_line({ filePath, lineNumber, varName } = {}) {
      const { store } = await ensureReady()
      return commentShellEnvLine(store, { filePath, lineNumber, varName })
    },

    async switch_sessions_list({ appId = '', query = '', limit = 60 } = {}) {
      return listSessions({ appId, query, limit })
    },

    async switch_sessions_detail({ filePath } = {}) {
      return readSessionDetail({ filePath })
    },

    async switch_sessions_delete({ filePath } = {}) {
      return deleteSession({ filePath })
    },

    // === Milestone 4 ===
    async switch_deeplink_parse({ url } = {}) {
      return parseDeeplink(url)
    },

    async switch_deeplink_apply({ url } = {}) {
      const { store } = await ensureReady()
      return applyDeeplinkAsync(store, url)
    },

    async switch_bundle_export({ passphrase = '', includeSecrets = false } = {}) {
      const { store } = await ensureReady()
      const bundle = exportBundle(store, { passphrase, includeSecrets })
      return { bundle, bundleText: JSON.stringify(bundle, null, 2) }
    },

    async switch_bundle_import({ bundleText = '', passphrase = '' } = {}) {
      const { store } = await ensureReady()
      return importBundle(store, { bundleText, passphrase })
    },

    async switch_webdav_config_get() {
      const { store } = await ensureReady()
      return getWebdavConfigPublic(store)
    },

    async switch_webdav_config_save({ config } = {}) {
      const { store } = await ensureReady()
      return saveWebdavConfig(store, config)
    },

    async switch_webdav_push() {
      const { store } = await ensureReady()
      return webdavPush(store)
    },

    async switch_webdav_pull() {
      const { store } = await ensureReady()
      return webdavPull(store)
    },

    async switch_test_webdav({ config } = {}) {
      const { store } = await ensureReady()
      return testWebdavConnection(store, config || null)
    },

    // === Milestone 5 ===
    async switch_list_provider_presets() {
      return providerPresetsDoc()
    },

    async switch_fetch_provider_models({ request } = {}) {
      const { store } = await ensureReady()
      return fetchProviderModels(store, request || {})
    },

    async switch_test_provider_endpoints({ request } = {}) {
      const { store } = await ensureReady()
      return testProviderEndpoints(store, request || {})
    },

    async switch_detect_provider_protocol({ baseUrl = '', apiKey = '', providerId = '' } = {}) {
      const { store } = await ensureReady()
      return detectProviderProtocol(store, { baseUrl, apiKey, providerId })
    },

    async switch_query_provider_balance({ request } = {}) {
      const { store } = await ensureReady()
      return queryProviderBalance(store, request || {})
    },

    async switch_get_outbound_proxy() {
      const { store } = await ensureReady()
      return getOutboundProxy(store)
    },

    async switch_save_outbound_proxy({ config } = {}) {
      const { store } = await ensureReady()
      return saveOutboundProxy(store, config || {})
    },

    async switch_list_terminals() {
      const { store } = await ensureReady()
      return listTerminals(store)
    },

    async switch_open_terminal({ terminalId = '', command = '', cwd = '' } = {}) {
      const { store } = await ensureReady()
      return openTerminal(store, { terminalId, command, cwd })
    },

    async switch_save_preferred_terminal({ terminalId = '' } = {}) {
      const { store } = await ensureReady()
      return savePreferredTerminal(store, { terminalId })
    },

    async switch_skills_list_repos() {
      const { store } = await ensureReady()
      return listSkillRepos(store)
    },

    async switch_skills_save_repos({ repos } = {}) {
      const { store } = await ensureReady()
      return saveSkillRepos(store, repos)
    },

    async switch_skills_browse_repo({ owner, repo, branch = 'main', subpath = '' } = {}) {
      const { store } = await ensureReady()
      return browseSkillRepo(store, { owner, repo, branch, subpath })
    },

    async switch_skills_install_repo_skill({ owner, repo, branch = 'main', skillDir = '', enabledApps = [] } = {}) {
      const { store } = await ensureReady()
      return installRepoSkill(store, { owner, repo, branch, skillDir, enabledApps })
    },

    async switch_skills_install_zip({ filename = 'skill.zip', zipBase64 = '', enabledApps = [] } = {}) {
      const { store } = await ensureReady()
      return installZipSkills(store, { filename, zipBase64, enabledApps })
    },

    async switch_accounts_list({ service = '' } = {}) {
      const { store } = await ensureReady()
      return listAccounts(store, { service })
    },

    async switch_accounts_capture({ service, label = '', notes = '' } = {}) {
      const { store } = await ensureReady()
      return captureCurrentAccount(store, { service, label, notes })
    },

    async switch_accounts_save({ account } = {}) {
      const { store } = await ensureReady()
      return saveAccount(store, account || {})
    },

    async switch_accounts_activate({ id } = {}) {
      const { store } = await ensureReady()
      return activateAccount(store, { id })
    },

    async switch_accounts_delete({ id } = {}) {
      const { store } = await ensureReady()
      return deleteAccount(store, { id })
    },

    async switch_get_lightweight_mode() {
      return { enabled: false, supported: false }
    },

    async switch_set_lightweight_mode() {
      return { enabled: false, supported: false }
    },

    async switch_instances_list({ appId = '' } = {}) {
      const { store } = await ensureReady()
      return listInstances(store, { appId })
    },

    async switch_instance_save({ input } = {}) {
      const { store } = await ensureReady()
      return saveInstance(store, input || {})
    },

    async switch_instance_delete({ id, deleteProfileDir = false } = {}) {
      const { store } = await ensureReady()
      return deleteInstance(store, { id, deleteProfileDir })
    },

    async switch_instance_launch({ id } = {}) {
      const { store } = await ensureReady()
      return launchInstance(store, { id })
    },

    async switch_instance_stop({ id } = {}) {
      const { store } = await ensureReady()
      return stopInstance(store, { id })
    },

    async switch_instance_status({ id } = {}) {
      const { store } = await ensureReady()
      return instanceStatus(store, { id })
    },

    async switch_wsl_list_distros() {
      return wslListDistros()
    },

    async switch_wsl_plan_sync({ distro = '', appIds = [] } = {}) {
      const { store } = await ensureReady()
      return wslPlanSync(store, { distro, appIds })
    },

    async switch_wsl_apply_sync({ distro = '', appIds = [] } = {}) {
      const { store } = await ensureReady()
      return wslApplySync(store, { distro, appIds })
    },

    async switch_accounts_refresh_quota({ id } = {}) {
      const { store } = await ensureReady()
      return refreshAccountQuota(store, { id })
    },

    async switch_accounts_update_meta({ payload = {} } = {}) {
      const { store } = await ensureReady()
      return updateAccountMeta(store, payload)
    },

    async switch_recycle_list() {
      const { store } = await ensureReady()
      return { items: store.listRecycleBin() }
    },

    async switch_recycle_restore({ id } = {}) {
      const { store } = await ensureReady()
      return store.restoreRecycleItem(id)
    },

    async switch_recycle_purge({ id = '', expiredOnly = false, all = false } = {}) {
      const { store } = await ensureReady()
      return store.purgeRecycleBin({ id, expiredOnly, all })
    },

    async switch_cli_integration_status() {
      const { store } = await ensureReady()
      return getCliIntegrationStatus(store)
    },

    async switch_cli_install_integration({ appIds = null, allowWrites = null } = {}) {
      const { store } = await ensureReady()
      return installCliIntegration(store, { appIds, allowWrites })
    },
  }

  return { init, dispose, ensureReady, getRouterTokenSync, handlers }
}
