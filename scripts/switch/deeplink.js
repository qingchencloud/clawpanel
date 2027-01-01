/**
 * DeepLink 安全解析与确认导入器（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/deeplink.rs` 共用
 * `tests/fixtures/switch/deeplink-cases.json` 黄金用例。
 */
import os from 'node:os'
import { apiKeyMask, normalizeProviderInput, sanitizeProviderForRead } from './db.js'
import { applyAppPlan } from './adapters.js'
import { findCatalogApp } from './catalog.js'
import { normalizeMcpInput } from './mcp.js'
import { savePromptPreset } from './prompts.js'
import { installRepoSkill, installSkill } from './skills-hub.js'

function splitCsv(raw) {
  return String(raw || '').split(',').map(s => s.trim()).filter(Boolean)
}

function decodeB64Utf8(raw, fieldName = 'contentB64') {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const normalized = trimmed.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/=]+$/.test(normalized)) {
    throw new Error(`${fieldName} 解码失败`)
  }
  const padLen = normalized.length % 4
  const padded = padLen ? normalized + '='.repeat(4 - padLen) : normalized
  return Buffer.from(padded, 'base64').toString('utf8')
}

function parseJsonObjectParam(params, key, b64Key) {
  const b64 = String(params.get(b64Key) || '').trim()
  const raw = b64 ? decodeB64Utf8(b64, b64Key) : String(params.get(key) || '').trim()
  if (!raw) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`${key} 参数 JSON 格式无效: ${err.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${key} 参数必须是 JSON 对象`)
  }
  return parsed
}

function normalizeAppHintList(raw) {
  const aliases = {
    claude: 'claude-code',
    claudecode: 'claude-code',
    claude_code: 'claude-code',
    gemini: 'gemini-cli',
    geminicli: 'gemini-cli',
    gemini_cli: 'gemini-cli',
    qwen: 'qwen-code',
    qwencode: 'qwen-code',
    qwen_code: 'qwen-code',
    kimi: 'kimi-code',
    kimicode: 'kimi-code',
    kimi_code: 'kimi-code',
    minimax: 'minimax-code',
    minimaxcode: 'minimax-code',
    minimax_code: 'minimax-code',
    qoder: 'qoder-cli',
    qodercli: 'qoder-cli',
    qoder_cli: 'qoder-cli',
    stepcode: 'step-code',
    step_code: 'step-code',
    roo: 'roo-code',
    roocode: 'roo-code',
    roo_code: 'roo-code',
    copilot: 'copilot-cli',
    copilotcli: 'copilot-cli',
    copilot_cli: 'copilot-cli',
    claudedesktop: 'claude-desktop',
    claude_desktop: 'claude-desktop',
    ohmypi: 'oh-my-pi',
    oh_my_pi: 'oh-my-pi',
    deepseek: 'deepseek-harness',
    dsh: 'deepseek-harness',
    deepseek_harness: 'deepseek-harness',
  }
  const out = []
  for (const item of splitCsv(raw)) {
    const low = item.toLowerCase()
    const mapped = aliases[low] || low
    if (findCatalogApp(mapped) && !out.includes(mapped)) out.push(mapped)
  }
  return out
}

function parseBoolFlag(raw) {
  const s = String(raw || '').trim().toLowerCase()
  return s === '1' || s === 'true' || s === 'yes'
}

export function parseDeeplink(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  if (trimmed.length > 32 * 1024) throw new Error('深链接长度超过 32KB 安全上限')
  const noFrag = trimmed.split('#')[0]
  const idx = noFrag.indexOf('://')
  if (idx <= 0) throw new Error('无效的深链接格式')
  const scheme = noFrag.slice(0, idx).toLowerCase()
  if (scheme !== 'clawpanel' && scheme !== 'ccswitch') {
    throw new Error(`不支持的协议头 \`${scheme}\`，仅允许 clawpanel:// 或 ccswitch://`)
  }
  const rest = noFrag.slice(idx + 3)
  const qIdx = rest.indexOf('?')
  if (qIdx < 0) throw new Error('缺少查询参数')
  const pathPart = rest.slice(0, qIdx)
  if (!pathPart.includes('import')) throw new Error('仅支持 v1/import 导入路径')
  const params = new URLSearchParams(rest.slice(qIdx + 1))
  const resource = (params.get('resource') || 'provider').trim().toLowerCase()

  if (resource === 'provider') {
    const name = String(params.get('name') || '').trim()
    if (!name) throw new Error('缺少渠道名称 (name)')
    const baseUrl = String(params.get('endpoint') || params.get('baseUrl') || params.get('url') || '').trim().replace(/\/+$/, '')
    if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
      throw new Error('渠道接口地址必须以 http:// 或 https:// 开头')
    }
    const apiKey = String(params.get('apiKey') || params.get('key') || '')
    const protocol = String(params.get('protocol') || params.get('apiType') || 'openai-completions')
    const model = String(params.get('model') || '')
    const appHint = String(params.get('app') || '')
    const appHints = normalizeAppHintList(appHint)
    const autoApply = parseBoolFlag(params.get('apply')) || parseBoolFlag(params.get('enabled'))
    return {
      scheme,
      resource: 'provider',
      summary: `导入模型渠道「${name}」(${baseUrl})`,
      preview: {
        name,
        baseUrl,
        protocol,
        apiKeyMask: apiKeyMask(apiKey),
        hasApiKey: Boolean(apiKey.trim()),
        model,
        appHint,
        appHints,
        autoApply,
      },
      payload: {
        name,
        baseUrl,
        protocol,
        apiKey,
        defaultModel: model,
        models: model ? [{ id: model }] : [],
        presetKey: String(params.get('preset') || ''),
        appHint,
        appHints,
        autoApply,
      },
    }
  }

  if (resource === 'mcp') {
    const name = String(params.get('name') || params.get('id') || '').trim()
    if (!name) throw new Error('缺少 MCP 名称或 ID')
    const env = parseJsonObjectParam(params, 'env', 'envB64')
    const headers = parseJsonObjectParam(params, 'headers', 'headersB64')
    const payload = {
      id: String(params.get('id') || name),
      name,
      transport: String(params.get('transport') || 'stdio'),
      command: String(params.get('command') || ''),
      args: splitCsv(params.get('args')),
      url: String(params.get('url') || ''),
      ...(env ? { env } : {}),
      ...(headers ? { headers } : {}),
      enabledApps: splitCsv(params.get('apps')),
      description: String(params.get('description') || ''),
    }
    const normalized = normalizeMcpInput(payload)
    return {
      scheme,
      resource: 'mcp',
      summary: `导入 MCP 服务器「${normalized.name}」(${normalized.transport})`,
      preview: {
        id: normalized.id,
        name: normalized.name,
        transport: normalized.transport,
        command: normalized.command,
        args: normalized.args,
        url: normalized.url,
        env: normalized.env,
        headers: normalized.headers,
        enabledApps: normalized.enabledApps,
      },
      payload,
    }
  }

  if (resource === 'prompt') {
    const name = String(params.get('name') || '').trim()
    if (!name) throw new Error('缺少 Prompt 名称')
    const b64 = String(params.get('contentB64') || '').trim()
    const content = b64 ? decodeB64Utf8(b64, 'contentB64') : String(params.get('content') || '')
    const apps = splitCsv(params.get('apps'))
    return {
      scheme,
      resource: 'prompt',
      summary: `导入全局 Prompt 预设「${name}」(${content.length} 字符)`,
      preview: { name, chars: content.length, snippet: content.slice(0, 200), targetApps: apps },
      payload: {
        name,
        description: String(params.get('description') || `通过 ${scheme}:// 导入`),
        content,
        targetApps: apps,
      },
    }
  }

  if (resource === 'skill') {
    const repo = String(params.get('repo') || '').trim()
    const directory = String(params.get('directory') || params.get('subpath') || params.get('skillDir') || '')
      .trim()
      .replace(/^\/+|\/+$/g, '')
    const branch = String(params.get('branch') || '').trim() || 'main'
    const dirTail = directory.split('/').filter(Boolean).pop() || ''
    const repoTail = repo.split('/').filter(Boolean).pop() || ''
    const slug = String(params.get('slug') || params.get('name') || dirTail || repoTail).trim()
    if (!slug) throw new Error('缺少 Skill 标识 (slug)')
    const name = String(params.get('name') || '').trim() || slug
    const b64 = String(params.get('contentB64') || '').trim()
    const content = b64 ? decodeB64Utf8(b64, 'contentB64') : String(params.get('content') || '')
    const apps = splitCsv(params.get('apps'))
    return {
      scheme,
      resource: 'skill',
      summary: `导入 Skill「${name}」(${slug})`,
      preview: { slug, name, repo, directory, branch, enabledApps: apps },
      payload: {
        sourceType: repo ? 'repo' : 'custom',
        slug,
        name,
        description: String(params.get('description') || ''),
        content,
        repo,
        directory,
        branch,
        enabledApps: apps,
      },
    }
  }

  throw new Error(`不支持的导入资源类型: ${resource}`)
}

function applyProviderAppHints(store, payload, rec, { homeDir, openclawDir }) {
  const hints = Array.isArray(payload.appHints) ? payload.appHints : []
  const autoApply = Boolean(payload.autoApply)
  const applied = []
  for (const appId of hints) {
    const prev = store.getAppBinding(appId) || {
      appId,
      routeMode: 'direct',
      activeProviderId: '',
      activeModelId: '',
      tierModels: {},
      failoverChain: [],
      failoverEnabled: true,
      officialFallback: false,
      lastSyncedHash: '',
    }
    const targetModel = String(rec.defaultModel || prev.activeModelId || '').trim()
    if (autoApply) {
      const routeMode = (prev.routeMode === 'router' || prev.routeMode === 'aggregate') ? prev.routeMode : 'direct'
      const receipt = applyAppPlan(store, {
        appId,
        routeMode,
        providerId: rec.id,
        modelId: targetModel,
        tierModels: prev.tierModels || {},
      }, { homeDir, openclawDir })
      applied.push(receipt)
    } else {
      store.upsertAppBinding({
        ...prev,
        activeProviderId: rec.id,
        activeModelId: targetModel,
        updatedAt: new Date().toISOString(),
      })
      applied.push({ appId, bound: true })
    }
  }
  return applied
}

export function applyDeeplink(store, rawUrl, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const parsed = parseDeeplink(rawUrl)
  const { resource, payload } = parsed
  if (resource === 'provider') {
    const rec = normalizeProviderInput(payload, null, (store.listProvidersPrivate().length + 1) * 10)
    store.upsertProvider(rec)
    const appHintsApplied = applyProviderAppHints(store, payload, rec, { homeDir, openclawDir })
    return { ok: true, resource: 'provider', result: sanitizeProviderForRead(rec), appHintsApplied }
  }
  if (resource === 'mcp') {
    const existing = payload.id ? store.getMcpServer(payload.id) : null
    const rec = normalizeMcpInput(payload, existing)
    store.upsertMcpServer(rec)
    return { ok: true, resource: 'mcp', result: { server: rec } }
  }
  if (resource === 'prompt') {
    const res = savePromptPreset(store, payload)
    return { ok: true, resource: 'prompt', result: res }
  }
  if (resource === 'skill') {
    if (payload.repo) {
      throw new Error('包含 GitHub repo 的 Skill 导入请使用 applyDeeplinkAsync')
    }
    const res = installSkill(store, payload, { homeDir, openclawDir })
    return { ok: true, resource: 'skill', result: res }
  }
  throw new Error(`不支持的资源类型: ${resource}`)
}

export async function applyDeeplinkAsync(store, rawUrl, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const parsed = parseDeeplink(rawUrl)
  if (parsed.resource === 'skill' && parsed.payload.repo) {
    const parts = String(parsed.payload.repo).split('/').map(s => s.trim()).filter(Boolean)
    if (parts.length !== 2) throw new Error(`无效的 GitHub 仓库格式: ${parsed.payload.repo}`)
    const res = await installRepoSkill(store, {
      owner: parts[0],
      repo: parts[1],
      branch: parsed.payload.branch || 'main',
      skillDir: parsed.payload.directory || '',
      enabledApps: parsed.payload.enabledApps || [],
      homeDir,
      openclawDir,
    })
    return { ok: true, resource: 'skill', result: res }
  }
  return applyDeeplink(store, rawUrl, { homeDir, openclawDir })
}
