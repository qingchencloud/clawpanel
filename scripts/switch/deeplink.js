/**
 * DeepLink 安全解析与确认导入器（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/deeplink.rs` 共用
 * `tests/fixtures/switch/deeplink-cases.json` 黄金用例。
 */
import os from 'node:os'
import { apiKeyMask, normalizeProviderInput, sanitizeProviderForRead } from './db.js'
import { normalizeMcpInput } from './mcp.js'
import { savePromptPreset } from './prompts.js'
import { installSkill } from './skills-hub.js'

function splitCsv(raw) {
  return String(raw || '').split(',').map(s => s.trim()).filter(Boolean)
}

export function parseDeeplink(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  if (trimmed.length > 32 * 1024) throw new Error('深链接长度超过 32KB 安全上限')
  const idx = trimmed.indexOf('://')
  if (idx <= 0) throw new Error('无效的深链接格式')
  const scheme = trimmed.slice(0, idx).toLowerCase()
  if (scheme !== 'clawpanel' && scheme !== 'ccswitch') {
    throw new Error(`不支持的协议头 \`${scheme}\`，仅允许 clawpanel:// 或 ccswitch://`)
  }
  const rest = trimmed.slice(idx + 3)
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
      },
      payload: {
        name,
        baseUrl,
        protocol,
        apiKey,
        defaultModel: model,
        models: model ? [{ id: model }] : [],
        presetKey: String(params.get('preset') || ''),
      },
    }
  }

  if (resource === 'mcp') {
    const name = String(params.get('name') || params.get('id') || '').trim()
    if (!name) throw new Error('缺少 MCP 名称或 ID')
    const payload = {
      id: String(params.get('id') || name),
      name,
      transport: String(params.get('transport') || 'stdio'),
      command: String(params.get('command') || ''),
      args: splitCsv(params.get('args')),
      url: String(params.get('url') || ''),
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
        enabledApps: normalized.enabledApps,
      },
      payload,
    }
  }

  if (resource === 'prompt') {
    const name = String(params.get('name') || '').trim()
    if (!name) throw new Error('缺少 Prompt 名称')
    const b64 = String(params.get('contentB64') || '').trim()
    const content = b64 ? Buffer.from(b64, 'base64').toString('utf8') : String(params.get('content') || '')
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
    const slug = String(params.get('slug') || params.get('name') || '').trim()
    if (!slug) throw new Error('缺少 Skill 标识 (slug)')
    const name = String(params.get('name') || slug)
    const apps = splitCsv(params.get('apps'))
    return {
      scheme,
      resource: 'skill',
      summary: `导入 Skill「${name}」(${slug})`,
      preview: { slug, name, enabledApps: apps },
      payload: {
        sourceType: 'custom',
        slug,
        name,
        description: String(params.get('description') || ''),
        content: String(params.get('content') || ''),
        enabledApps: apps,
      },
    }
  }

  throw new Error(`不支持的导入资源类型: ${resource}`)
}

export function applyDeeplink(store, rawUrl, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const parsed = parseDeeplink(rawUrl)
  const { resource, payload } = parsed
  if (resource === 'provider') {
    const rec = normalizeProviderInput(payload, null, (store.listProvidersPrivate().length + 1) * 10)
    store.upsertProvider(rec)
    return { ok: true, resource: 'provider', result: sanitizeProviderForRead(rec) }
  }
  if (resource === 'mcp') {
    const rec = normalizeMcpInput(payload)
    store.upsertMcpServer(rec)
    return { ok: true, resource: 'mcp', result: { server: rec } }
  }
  if (resource === 'prompt') {
    const res = savePromptPreset(store, payload)
    return { ok: true, resource: 'prompt', result: res }
  }
  if (resource === 'skill') {
    const res = installSkill(store, payload, { homeDir, openclawDir })
    return { ok: true, resource: 'skill', result: res }
  }
  throw new Error(`不支持的资源类型: ${resource}`)
}
