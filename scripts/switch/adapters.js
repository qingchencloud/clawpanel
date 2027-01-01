/**
 * 17 大 AI CLI / IDE / 受管引擎统一适配器（Node Web 端）
 *
 * 元数据与跨平台路径统一由 `catalog.js`（读取 `scripts/switch/app-catalog.json`）驱动，
 * 严格遵循「Dry-run Diff 预览 -> 原子快照备份 -> 精准 Patch -> 回读校验 -> 失败自动回滚」闭环。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { captureSnapshot, restoreSnapshot, unifiedDiff, writeTextAtomic } from './snapshot.js'
import { patchTomlDocument, readSimpleToml } from './toml-patch.js'
import {
  APP_CATALOG,
  detectDesktopAppInstalled,
  findCatalogApp,
  resolveAppPaths,
} from './catalog.js'

export { APP_CATALOG, resolveAppPaths }

function findBinaryInPath(binName) {
  if (!binName) return null
  const cmd = process.platform === 'win32' ? 'where' : 'which'
  try {
    const out = execFileSync(cmd, [binName], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean)
    return first || null
  } catch {
    return null
  }
}

function readVersionFast(binPath, args = ['--version']) {
  if (!binPath) return ''
  try {
    const out = execFileSync(binPath, args, {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const first = String(out || '').trim().split(/\r?\n/)[0] || ''
    return first.slice(0, 64)
  } catch {
    return ''
  }
}

function readTextOrEmpty(filePath) {
  try { return fs.readFileSync(filePath, 'utf8') } catch { return '' }
}

function readJsonOrEmpty(filePath) {
  const raw = readTextOrEmpty(filePath).replace(/^\uFEFF/, '').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 保留注释与无关行的 .env 精准补丁 */
export function patchEnvFile(source, updates = {}) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []
  const remaining = new Map(Object.entries(updates))

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/)
    if (!m) continue
    const key = m[2]
    if (!remaining.has(key)) continue
    const val = remaining.get(key)
    remaining.delete(key)
    if (val === null || val === undefined || val === '') {
      lines[i] = null
    } else {
      const formatted = /[\s#"'`]/.test(String(val)) ? JSON.stringify(String(val)) : String(val)
      lines[i] = `${m[1]}${key}=${formatted}`
    }
  }
  const filtered = lines.filter(l => l !== null)
  for (const [key, val] of remaining.entries()) {
    if (val === null || val === undefined || val === '') continue
    const formatted = /[\s#"'`]/.test(String(val)) ? JSON.stringify(String(val)) : String(val)
    filtered.push(`${key}=${formatted}`)
  }
  const joined = filtered.join(eol)
  return joined && !joined.endsWith(eol) ? joined + eol : joined
}

function readSimpleEnv(source) {
  const out = {}
  for (const line of String(source || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out
}

function slugifyProvider(provider) {
  const preset = String(provider?.presetKey || '').trim()
  if (preset) return preset
  const slug = String(provider?.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || provider?.id || 'provider'
}

/** 轻量 YAML 顶级区块精准补丁（面向 Hermes `model:` 与 MiniMax `custom_provider:`） */
function patchYamlSection(source, sectionName, pairs = {}) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []
  const reHeader = new RegExp(`^${sectionName}:\\s*(#.*)?$`)
  let headerIdx = -1
  let endIdx = lines.length
  for (let i = 0; i < lines.length; i++) {
    if (reHeader.test(lines[i])) {
      headerIdx = i
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && !/^\s+/.test(lines[j]) && !lines[j].trim().startsWith('#')) {
          endIdx = j
          break
        }
      }
      break
    }
  }
  const updates = new Map()
  for (const [k, v] of Object.entries(pairs)) {
    if (v) updates.set(k, v)
  }
  if (headerIdx < 0) {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('')
    lines.push(`${sectionName}:`)
    for (const [k, v] of updates.entries()) lines.push(`  ${k}: ${JSON.stringify(v)}`)
  } else {
    for (let i = headerIdx + 1; i < endIdx; i++) {
      const m = lines[i].match(/^(\s+)([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (m && updates.has(m[2])) {
        lines[i] = `${m[1]}${m[2]}: ${JSON.stringify(updates.get(m[2]))}`
        updates.delete(m[2])
      }
    }
    let insertAt = endIdx
    while (insertAt > headerIdx + 1 && lines[insertAt - 1].trim() === '') insertAt--
    for (const [k, v] of updates.entries()) {
      lines.splice(insertAt, 0, `  ${k}: ${JSON.stringify(v)}`)
      insertAt++
    }
  }
  const joined = lines.join(eol)
  return joined && !joined.endsWith(eol) ? joined + eol : joined
}

function patchHermesModelYaml(source, { provider, model }) {
  return patchYamlSection(source, 'model', { provider, default: model })
}

function readYamlSimpleValue(source, sectionName, key) {
  let inSection = false
  const reHeader = new RegExp(`^${sectionName}:\\s*(#.*)?$`)
  for (const line of String(source || '').split(/\r?\n/)) {
    if (reHeader.test(line)) { inSection = true; continue }
    if (inSection) {
      if (line.trim() && !/^\s+/.test(line) && !line.trim().startsWith('#')) break
      const m = line.match(/^\s+([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (m && m[1] === key) {
        let v = m[2].trim()
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1)
        }
        return v
      }
    }
  }
  return ''
}

export function detectAllApps(store, opts = {}) {
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir
  const routerSettings = store.getRouterSettings()
  const bindings = new Map(store.listAppBindings().map(b => [b.appId, b]))
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const providers = new Map(store.listProvidersPrivate().map(p => [p.id, p]))
  const mcpList = store.listMcpServers()
  const skillList = store.listSkillRegistry()
  const detectBins = opts.detectBinaries !== false

  return APP_CATALOG.map((meta, idx) => {
    const pref = prefs.get(meta.id) || {
      appId: meta.id,
      visible: meta.defaultVisible !== false,
      pinned: false,
      customConfigDir: '',
      edition: '',
      sortOrder: (idx + 1) * 10,
      updatedAt: '',
    }
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref })
    const binPath = detectBins && meta.binary ? findBinaryInPath(meta.binary) : null
    let installed = Boolean(binPath) || (detectBins && detectDesktopAppInstalled(meta.id, homeDir))
    let configExists = false
    let detectedBaseUrl = ''
    let detectedModel = ''
    let liveMode = 'unmanaged'

    if (meta.id === 'claude-code') {
      configExists = fs.existsSync(paths.settings) || (paths.mcpFile && fs.existsSync(paths.mcpFile))
      const cfg = readJsonOrEmpty(paths.settings)
      detectedBaseUrl = String(cfg?.env?.ANTHROPIC_BASE_URL || '')
      detectedModel = String(cfg?.env?.ANTHROPIC_MODEL || '')
    } else if (meta.id === 'codex' || meta.id === 'chatgpt') {
      configExists = fs.existsSync(paths.configToml)
      if (meta.id === 'chatgpt' && configExists) installed = true
      const toml = readSimpleToml(readTextOrEmpty(paths.configToml))
      const mp = String(toml.root.model_provider || '')
      detectedModel = String(toml.root.model || '')
      detectedBaseUrl = String(toml.sections[`model_providers.${mp}`]?.base_url || '')
    } else if (meta.id === 'gemini-cli') {
      configExists = fs.existsSync(paths.envFile) || fs.existsSync(paths.settings)
      const env = readSimpleEnv(readTextOrEmpty(paths.envFile))
      detectedBaseUrl = String(env.GOOGLE_GEMINI_BASE_URL || '')
      detectedModel = String(env.GEMINI_MODEL || '')
    } else if (meta.id === 'qwen-code') {
      configExists = fs.existsSync(paths.envFile) || fs.existsSync(paths.settings)
      const env = readSimpleEnv(readTextOrEmpty(paths.envFile))
      detectedBaseUrl = String(env.OPENAI_BASE_URL || '')
      detectedModel = String(env.OPENAI_MODEL || '')
    } else if (meta.id === 'kimi-code') {
      configExists = fs.existsSync(paths.configToml) || (paths.mcpFile && fs.existsSync(paths.mcpFile))
      const toml = readSimpleToml(readTextOrEmpty(paths.configToml))
      detectedModel = String(toml.root.default_model || '')
      const provKey = String(toml.sections[`models.${detectedModel}`]?.provider || '')
      if (provKey) detectedBaseUrl = String(toml.sections[`providers.${provKey}`]?.base_url || '')
    } else if (meta.id === 'minimax-code') {
      configExists = fs.existsSync(paths.configYaml) || (paths.mcpFile && fs.existsSync(paths.mcpFile))
      const yaml = readTextOrEmpty(paths.configYaml)
      detectedBaseUrl = readYamlSimpleValue(yaml, 'custom_provider', 'base_url')
      detectedModel = readYamlSimpleValue(yaml, 'custom_provider', 'model')
    } else if (meta.id === 'qoder-cli') {
      configExists = fs.existsSync(paths.settings) || fs.existsSync(paths.configDir)
      const cfg = readJsonOrEmpty(paths.settings)
      detectedBaseUrl = String(cfg?.baseUrl || cfg?.provider?.baseUrl || '')
      detectedModel = String(cfg?.model || cfg?.provider?.model || '')
    } else if ([
      'antigravity', 'cursor', 'claude-desktop', 'copilot-cli',
      'windsurf', 'cline', 'roo-code', 'kiro', 'codebuddy', 'factory-droid', 'grok-build',
    ].includes(meta.id)) {
      configExists = Boolean(
        (paths.mcpFile && fs.existsSync(paths.mcpFile))
        || (paths.promptFile && fs.existsSync(paths.promptFile))
        || fs.existsSync(paths.configDir)
      )
      if (configExists) installed = true
    } else if (meta.id === 'aider') {
      configExists = fs.existsSync(paths.primaryConfig)
      const yaml = readTextOrEmpty(paths.primaryConfig)
      const mBase = yaml.match(/^openai-api-base:\s*(.+)$/m)
      const mModel = yaml.match(/^model:\s*(.+)$/m)
      detectedBaseUrl = mBase ? mBase[1].trim().replace(/^['"]|['"]$/g, '') : ''
      detectedModel = mModel ? mModel[1].trim().replace(/^['"]|['"]$/g, '') : ''
    } else if (meta.id === 'openclaw') {
      configExists = fs.existsSync(paths.config)
      if (configExists) installed = true
      const cfg = readJsonOrEmpty(paths.config)
      const primary = String(cfg?.agents?.defaults?.model?.primary || '')
      detectedModel = primary
      const [provKey] = primary.split('/')
      detectedBaseUrl = String(cfg?.models?.providers?.[provKey]?.baseUrl || '')
    } else if (meta.id === 'hermes') {
      configExists = fs.existsSync(paths.configYaml)
      if (configExists) installed = true
      const env = readSimpleEnv(readTextOrEmpty(paths.envFile))
      detectedBaseUrl = String(env.OPENAI_BASE_URL || '')
    } else if (meta.id === 'opencode') {
      configExists = fs.existsSync(paths.config)
      if (fs.existsSync(path.join(paths.managedRoot, 'runtime')) || configExists) installed = true
      const cfg = readJsonOrEmpty(paths.config)
      detectedModel = String(cfg?.model || '')
      const routerProv = cfg?.provider?.['clawpanel-router']
      detectedBaseUrl = String(routerProv?.options?.baseURL || '')
    } else if (meta.id === 'deepseek-harness') {
      if (fs.existsSync(path.join(paths.managedRoot, 'runtime'))) installed = true
      configExists = installed
    } else if (meta.id === 'pi') {
      configExists = fs.existsSync(paths.modelsJson)
      if (fs.existsSync(path.join(paths.managedRoot, 'runtime')) || configExists) installed = true
    }

    if (detectedBaseUrl.includes(`127.0.0.1:${routerSettings.port}/app/${meta.id}`)) {
      liveMode = 'router'
    } else if (detectedBaseUrl) {
      liveMode = 'direct'
    }

    const version = binPath ? readVersionFast(binPath) : ''
    const binding = bindings.get(meta.id) || {
      appId: meta.id,
      routeMode: liveMode === 'router' ? 'router' : 'direct',
      activeProviderId: '',
      activeModelId: detectedModel,
      tierModels: {},
      failoverChain: [],
      failoverEnabled: true,
      officialFallback: false,
      lastSyncedHash: '',
      updatedAt: '',
    }
    const activeProvider = binding.activeProviderId ? providers.get(binding.activeProviderId) : null
    const mcpEnabledCount = mcpList.filter(m => Array.isArray(m.enabledApps) && m.enabledApps.includes(meta.id)).length
    const skillsEnabledCount = skillList.filter(s => Array.isArray(s.enabledApps) && s.enabledApps.includes(meta.id)).length

    return {
      ...meta,
      installed,
      binaryPath: binPath || '',
      version,
      configExists,
      configDir: paths.configDir || '',
      mcpFile: paths.mcpFile || '',
      promptFile: paths.promptFile || '',
      skillsDir: paths.skillsDir || '',
      liveMode,
      detectedBaseUrl,
      detectedModel,
      binding,
      preference: pref,
      activeProviderName: activeProvider?.name || '',
      mcpEnabledCount,
      skillsEnabledCount,
    }
  })
}

/** 计划写入目标工具的精准文件变更（Dry-run，零磁盘副作用） */
export function planAppApply(store, intent, opts = {}) {
  const appId = String(intent?.appId || '').trim()
  const routeMode = intent?.routeMode === 'router' ? 'router' : 'direct'
  const providerId = String(intent?.providerId || '').trim()
  const tierModels = intent?.tierModels && typeof intent.tierModels === 'object' ? intent.tierModels : {}
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir

  const provider = providerId ? store.getProviderPrivate(providerId) : null
  if (routeMode === 'direct' && !provider) {
    throw new Error('直连模式必须选择一个有效的模型渠道')
  }
  const router = store.getRouterSettings()
  const activePort = Number(opts.activeRouterPort) || router.port
  const modelId = String(intent?.modelId || provider?.defaultModel || '').trim()
  const pref = store.getAppPreference(appId)
  const paths = resolveAppPaths(appId, { homeDir, openclawDir, pref })

  const plannedFiles = []
  const warnings = []

  const pushFile = (filePath, before, after, summary) => {
    plannedFiles.push({
      path: filePath,
      exists: fs.existsSync(filePath),
      changed: before !== after,
      before,
      after,
      diff: unifiedDiff(path.basename(filePath), before, after),
      summary,
    })
  }

  if (appId === 'claude-code') {
    const before = readTextOrEmpty(paths.settings)
    const doc = readJsonOrEmpty(paths.settings)
    const env = doc.env && typeof doc.env === 'object' && !Array.isArray(doc.env) ? { ...doc.env } : {}
    if (routeMode === 'router') {
      env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${activePort}/app/claude-code`
      env.ANTHROPIC_AUTH_TOKEN = router.token
    } else {
      env.ANTHROPIC_BASE_URL = provider.baseUrl
      env.ANTHROPIC_AUTH_TOKEN = provider.apiKey
      if (provider.protocol !== 'anthropic-messages') {
        warnings.push('所选渠道协议非 Anthropic Messages，建议切换为「代理模式」启用自动协议互转')
      }
    }
    if (modelId) env.ANTHROPIC_MODEL = modelId
    if (tierModels.haiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = String(tierModels.haiku)
    if (tierModels.sonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = String(tierModels.sonnet)
    if (tierModels.opus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = String(tierModels.opus)
    const nextDoc = { ...doc, env }
    pushFile(paths.settings, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 Claude Code ${routeMode === 'router' ? '本地路由' : '直连'}配置`)
  } else if (appId === 'codex' || appId === 'chatgpt') {
    const beforeToml = readTextOrEmpty(paths.configToml)
    const providerKey = routeMode === 'router' ? 'clawpanel' : slugifyProvider(provider)
    const baseUrl = routeMode === 'router'
      ? `http://127.0.0.1:${activePort}/app/${appId}/v1`
      : provider.baseUrl
    const wireApi = routeMode === 'router' || provider.protocol === 'openai-responses' ? 'responses' : 'chat'
    const nextToml = patchTomlDocument(beforeToml, {
      root: {
        model_provider: providerKey,
        ...(modelId ? { model: modelId } : {}),
      },
      sections: {
        [`model_providers.${providerKey}`]: {
          name: routeMode === 'router' ? 'ClawPanel Smart Router' : provider.name,
          base_url: baseUrl,
          wire_api: wireApi,
          requires_openai_auth: true,
        },
      },
    })
    pushFile(
      paths.configToml,
      beforeToml,
      nextToml,
      appId === 'chatgpt'
        ? '无损更新 ChatGPT / Codex 桌面端 config.toml（保留全部注释与自定义配置）'
        : '无损更新 Codex config.toml（保留全部注释与自定义配置）'
    )

    const beforeAuth = readTextOrEmpty(paths.authJson)
    const authDoc = readJsonOrEmpty(paths.authJson)
    const nextAuth = {
      ...authDoc,
      OPENAI_API_KEY: routeMode === 'router' ? router.token : provider.apiKey,
    }
    pushFile(paths.authJson, beforeAuth, JSON.stringify(nextAuth, null, 2) + '\n', '更新 Codex auth.json 鉴权密钥（保留其他字段）')
  } else if (appId === 'gemini-cli') {
    const beforeEnv = readTextOrEmpty(paths.envFile)
    const nextEnv = patchEnvFile(beforeEnv, {
      GOOGLE_GEMINI_BASE_URL: routeMode === 'router'
        ? `http://127.0.0.1:${activePort}/app/gemini-cli`
        : provider.baseUrl,
      GEMINI_API_KEY: routeMode === 'router' ? router.token : provider.apiKey,
      ...(modelId ? { GEMINI_MODEL: modelId } : {}),
    })
    pushFile(paths.envFile, beforeEnv, nextEnv, '精准更新 Gemini CLI .env')

    const beforeSettings = readTextOrEmpty(paths.settings)
    const settingsDoc = readJsonOrEmpty(paths.settings)
    const nextSettings = {
      ...settingsDoc,
      security: {
        ...(settingsDoc.security || {}),
        auth: {
          ...(settingsDoc.security?.auth || {}),
          selectedType: 'gemini-api-key',
        },
      },
    }
    pushFile(paths.settings, beforeSettings, JSON.stringify(nextSettings, null, 2) + '\n', '确保 Gemini CLI 使用 API Key 认证模式')
  } else if (appId === 'qwen-code') {
    const beforeEnv = readTextOrEmpty(paths.envFile)
    const nextEnv = patchEnvFile(beforeEnv, {
      OPENAI_BASE_URL: routeMode === 'router'
        ? `http://127.0.0.1:${activePort}/app/qwen-code/v1`
        : provider.baseUrl,
      OPENAI_API_KEY: routeMode === 'router' ? router.token : provider.apiKey,
      ...(modelId ? { OPENAI_MODEL: modelId } : {}),
    })
    pushFile(paths.envFile, beforeEnv, nextEnv, '精准更新 Qwen Code .env')

    const beforeSettings = readTextOrEmpty(paths.settings)
    const settingsDoc = readJsonOrEmpty(paths.settings)
    const nextSettings = {
      ...settingsDoc,
      security: {
        ...(settingsDoc.security || {}),
        auth: {
          ...(settingsDoc.security?.auth || {}),
          selectedType: 'openai',
        },
      },
      ...(modelId ? { model: { ...(settingsDoc.model || {}), name: modelId } } : {}),
    }
    pushFile(paths.settings, beforeSettings, JSON.stringify(nextSettings, null, 2) + '\n', '更新 Qwen Code settings.json 认证与默认模型')
  } else if (appId === 'kimi-code') {
    const beforeToml = readTextOrEmpty(paths.configToml)
    const providerKey = routeMode === 'router' ? 'clawpanel' : slugifyProvider(provider)
    const baseUrl = routeMode === 'router'
      ? `http://127.0.0.1:${activePort}/app/kimi-code/v1`
      : provider.baseUrl
    const apiKey = routeMode === 'router' ? router.token : provider.apiKey
    const effectiveModel = modelId || 'kimi-k2'
    const nextToml = patchTomlDocument(beforeToml, {
      root: { default_model: effectiveModel },
      sections: {
        [`providers.${providerKey}`]: {
          type: 'openai_legacy',
          base_url: baseUrl,
          api_key: apiKey,
        },
        [`models.${effectiveModel}`]: {
          provider: providerKey,
          model: effectiveModel,
        },
      },
    })
    pushFile(paths.configToml, beforeToml, nextToml, '无损更新 Kimi Code config.toml（保留原有注释与模型表）')
  } else if (appId === 'minimax-code') {
    const beforeYaml = readTextOrEmpty(paths.configYaml)
    const baseUrl = routeMode === 'router'
      ? `http://127.0.0.1:${activePort}/app/minimax-code`
      : provider.baseUrl
    const apiKey = routeMode === 'router' ? router.token : provider.apiKey
    const proto = routeMode === 'router' || provider.protocol === 'anthropic-messages' ? 'anthropic' : 'openai'
    const nextYaml = patchYamlSection(beforeYaml, 'custom_provider', {
      base_url: baseUrl,
      api_key: apiKey,
      model: modelId,
      protocol: proto,
    })
    pushFile(paths.configYaml, beforeYaml, nextYaml, '更新 MiniMax Code config.yaml 自定义渠道')
  } else if (appId === 'qoder-cli') {
    const before = readTextOrEmpty(paths.settings)
    const doc = readJsonOrEmpty(paths.settings)
    const baseUrl = routeMode === 'router'
      ? `http://127.0.0.1:${activePort}/app/qoder-cli/v1`
      : provider.baseUrl
    const apiKey = routeMode === 'router' ? router.token : provider.apiKey
    const provName = routeMode === 'router' ? 'ClawPanel Smart Router' : provider.name
    const nextDoc = {
      ...doc,
      baseUrl,
      apiKey,
      ...(modelId ? { model: modelId } : {}),
      provider: {
        ...(doc.provider && typeof doc.provider === 'object' ? doc.provider : {}),
        name: provName,
        baseUrl,
        apiKey,
        ...(modelId ? { model: modelId } : {}),
      },
    }
    pushFile(paths.settings, before, JSON.stringify(nextDoc, null, 2) + '\n', '更新 Qoder CLI settings.json 模型配置')
  } else if (appId === 'aider') {
    const before = readTextOrEmpty(paths.primaryConfig)
    const baseUrl = routeMode === 'router'
      ? `http://127.0.0.1:${activePort}/app/aider/v1`
      : provider.baseUrl
    const apiKey = routeMode === 'router' ? router.token : provider.apiKey
    const lines = before ? before.split(/\r?\n/) : []
    const kv = new Map([
      ['openai-api-base', baseUrl],
      ['openai-api-key', apiKey],
      ...(modelId ? [['model', `openai/${modelId}`]] : []),
    ])
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (m && kv.has(m[1])) {
        lines[i] = `${m[1]}: ${JSON.stringify(kv.get(m[1]))}`
        kv.delete(m[1])
      }
    }
    for (const [k, v] of kv.entries()) lines.push(`${k}: ${JSON.stringify(v)}`)
    const after = lines.filter((l, idx) => idx < lines.length - 1 || l !== '').join('\n') + '\n'
    pushFile(paths.primaryConfig, before, after, '更新 Aider .aider.conf.yml 配置')
  } else if ([
    'antigravity', 'cursor', 'claude-desktop', 'copilot-cli',
    'windsurf', 'cline', 'roo-code', 'kiro', 'codebuddy', 'factory-droid', 'grok-build',
  ].includes(appId)) {
    warnings.push('该应用的模型账号由客户端自身安全管理，ClawPanel 不篡改其登录态；请前往「共享资产」统一管理其 MCP、规则与 Skills')
  } else if (appId === 'openclaw') {
    const before = readTextOrEmpty(paths.config)
    const doc = readJsonOrEmpty(paths.config)
    const providerKey = routeMode === 'router' ? 'clawpanel-router' : slugifyProvider(provider)
    const models = (provider?.models?.length ? provider.models : (modelId ? [{ id: modelId, name: modelId }] : []))
      .map(m => ({ ...m, id: m.id, name: m.name || m.id }))
    const prevProviders = doc.models?.providers && typeof doc.models.providers === 'object' ? doc.models.providers : {}
    const providerEntry = routeMode === 'router'
      ? {
          baseUrl: `http://127.0.0.1:${activePort}/app/openclaw/v1`,
          api: 'openai-completions',
          apiKey: router.token,
          models,
        }
      : {
          ...(prevProviders[providerKey] || {}),
          ...(provider.providerConfig || {}),
          baseUrl: provider.baseUrl,
          api: provider.protocol,
          apiKey: provider.apiKeyRef || provider.apiKey,
          models,
        }
    const nextDoc = {
      ...doc,
      models: {
        ...(doc.models || {}),
        providers: { ...prevProviders, [providerKey]: providerEntry },
      },
    }
    if (modelId) {
      nextDoc.agents = {
        ...(doc.agents || {}),
        defaults: {
          ...(doc.agents?.defaults || {}),
          model: {
            ...(doc.agents?.defaults?.model || {}),
            primary: `${providerKey}/${modelId}`,
          },
        },
      }
    }
    pushFile(paths.config, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 OpenClaw provider「${providerKey}」`)
  } else if (appId === 'hermes') {
    const beforeEnv = readTextOrEmpty(paths.envFile)
    const envUpdates = routeMode === 'router'
      ? {
          OPENAI_BASE_URL: `http://127.0.0.1:${activePort}/app/hermes/v1`,
          OPENAI_API_KEY: router.token,
        }
      : (provider.protocol === 'anthropic-messages'
        ? { ANTHROPIC_API_KEY: provider.apiKey }
        : (provider.protocol === 'google-generative-ai'
          ? { GOOGLE_API_KEY: provider.apiKey }
          : { OPENAI_BASE_URL: provider.baseUrl, OPENAI_API_KEY: provider.apiKey }))
    pushFile(paths.envFile, beforeEnv, patchEnvFile(beforeEnv, envUpdates), '更新 Hermes .env 凭据与地址')

    const beforeYaml = readTextOrEmpty(paths.configYaml)
    const targetProvider = routeMode === 'router'
      ? 'custom'
      : (provider.protocol === 'anthropic-messages' ? 'anthropic' : (provider.protocol === 'google-generative-ai' ? 'gemini' : 'custom'))
    pushFile(paths.configYaml, beforeYaml, patchHermesModelYaml(beforeYaml, { provider: targetProvider, model: modelId }), '更新 Hermes config.yaml 默认模型')
  } else if (appId === 'opencode') {
    const before = readTextOrEmpty(paths.config)
    const doc = readJsonOrEmpty(paths.config)
    const providerKey = routeMode === 'router' ? 'clawpanel-router' : slugifyProvider(provider)
    const modelMap = {}
    for (const m of provider?.models || []) {
      if (m?.id) modelMap[m.id] = { name: m.name || m.id }
    }
    if (modelId && !modelMap[modelId]) modelMap[modelId] = { name: modelId }
    const nextDoc = {
      ...doc,
      provider: {
        ...(doc.provider || {}),
        [providerKey]: {
          npm: '@ai-sdk/openai-compatible',
          name: routeMode === 'router' ? 'ClawPanel Router' : provider.name,
          options: {
            baseURL: routeMode === 'router'
              ? `http://127.0.0.1:${activePort}/app/opencode/v1`
              : provider.baseUrl,
            apiKey: routeMode === 'router' ? router.token : provider.apiKey,
          },
          models: modelMap,
        },
      },
      ...(modelId ? { model: `${providerKey}/${modelId}` } : {}),
    }
    pushFile(paths.config, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 OpenCode 配置「${providerKey}」`)
  } else if (appId === 'pi') {
    const before = readTextOrEmpty(paths.modelsJson)
    const doc = readJsonOrEmpty(paths.modelsJson)
    const providerKey = routeMode === 'router' ? 'clawpanel-router' : slugifyProvider(provider)
    const nextDoc = {
      ...doc,
      providers: {
        ...(doc.providers || {}),
        [providerKey]: {
          baseUrl: routeMode === 'router'
            ? `http://127.0.0.1:${activePort}/app/pi/v1`
            : provider.baseUrl,
          api: routeMode === 'router' ? 'openai-completions' : provider.protocol,
          apiKey: routeMode === 'router' ? router.token : provider.apiKey,
          models: (provider?.models || []).map(m => ({ id: m.id, name: m.name || m.id })),
        },
      },
    }
    pushFile(paths.modelsJson, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 Pi models.json「${providerKey}」`)
  } else if (appId === 'deepseek-harness') {
    warnings.push('DeepSeek Harness 将记录路由绑定；直连同步请在其工作台或路由页完成回环 RPC 同步')
  }

  return {
    appId,
    routeMode,
    providerId,
    modelId,
    files: plannedFiles,
    warnings,
  }
}

/** 原子执行应用：快照 -> 写入 -> 回读校验（失败自动回滚） -> 持久化绑定 */
export function applyAppPlan(store, intent, opts = {}) {
  const plan = planAppApply(store, intent, opts)
  const createdSnapshots = []
  const filesWritten = []

  try {
    for (const file of plan.files) {
      if (!file.changed) continue
      const snap = captureSnapshot(store, plan.appId, file.path, `apply:${plan.routeMode}:${plan.providerId || 'router'}`)
      createdSnapshots.push(snap)
      writeTextAtomic(file.path, file.after, { sensitive: true })
      const readback = fs.readFileSync(file.path, 'utf8')
      if (readback !== file.after) {
        throw new Error(`写入后回读核对不一致: ${file.path}`)
      }
      filesWritten.push(file.path)
    }
  } catch (err) {
    // 发生任意写入错误，立即按逆序恢复本次全部快照
    for (const snap of createdSnapshots.reverse()) {
      try { restoreSnapshot(store, snap.id) } catch {}
    }
    throw err
  }

  const prev = store.getAppBinding(plan.appId) || {}
  const binding = {
    appId: plan.appId,
    routeMode: plan.routeMode,
    activeProviderId: plan.providerId || prev.activeProviderId || '',
    activeModelId: plan.modelId || prev.activeModelId || '',
    tierModels: intent?.tierModels ?? prev.tierModels ?? {},
    failoverChain: Array.isArray(intent?.failoverChain) ? intent.failoverChain : (prev.failoverChain || []),
    failoverEnabled: typeof intent?.failoverEnabled === 'boolean' ? intent.failoverEnabled : (prev.failoverEnabled ?? true),
    officialFallback: typeof intent?.officialFallback === 'boolean' ? intent.officialFallback : (prev.officialFallback ?? false),
    lastSyncedHash: createdSnapshots[0]?.sha256Before || prev.lastSyncedHash || '',
    updatedAt: new Date().toISOString(),
  }
  store.upsertAppBinding(binding)

  return {
    ok: true,
    appId: plan.appId,
    routeMode: plan.routeMode,
    snapshots: createdSnapshots,
    filesWritten,
    warnings: plan.warnings,
    binding,
  }
}

/** 一键安装轻量 CLI 工具（npm 全局安装，自动复用镜像源） */
export function installCliApp(appId, { npmRegistry = '' } = {}) {
  const meta = findCatalogApp(appId)
  if (!meta) throw new Error(`未知工具: ${appId}`)
  if (!meta.installPkg) throw new Error(`${meta.name} 请进入其专属安装向导或官网完成安装`)
  return new Promise((resolve, reject) => {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const args = ['install', '-g', meta.installPkg]
    if (npmRegistry) args.push('--registry', npmRegistry)
    const child = spawn(npmBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32',
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d.toString() })
    child.stderr.on('data', d => { stderr += d.toString() })
    child.on('error', err => reject(new Error(`启动 npm 安装失败: ${err.message}`)))
    child.on('close', code => {
      if (code === 0) {
        resolve({ ok: true, appId, package: meta.installPkg, output: stdout.slice(-2000) })
      } else {
        reject(new Error(`安装 ${meta.installPkg} 失败 (exit ${code}): ${(stderr || stdout).slice(-600)}`))
      }
    })
  })
}
