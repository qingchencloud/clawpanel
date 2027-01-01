/**
 * 跨工具统一 MCP 矩阵引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/mcp.rs` 共享完全一致的 5 种格式编解码器：
 * - 严格 JSONC（注释/尾逗号剥离，语法错误绝不回落为空白覆盖原配置）
 * - Hermes YAML 优先使用 `yaml` AST 无损编辑（保留注释，无 `node_modules` 时自动启用等价纯 JS 无损回退）
 * - Codex TOML 支持引号带点表头（`[mcp_servers."my.server"]`）、内联表与多行数组
 * - 物理路径合并先于 `appIds` 过滤（防止单独同步 Codex 误删 ChatGPT 的共享配置）
 * - `meta["mcp_tombstones"]` 持久化删除墓碑，写入强制 `sensitive: true`（Unix `0600`）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { APP_CATALOG, findCatalogApp, resolveAppPaths } from './catalog.js'
import { captureSnapshot, restoreSnapshot, unifiedDiff, writeTextAtomic } from './snapshot.js'
import { formatTomlKey, patchTomlDocument, readSimpleToml, removeTomlSections } from './toml-patch.js'

const require = createRequire(import.meta.url)
let _yamlPkg = undefined
function getYamlPackage() {
  if (_yamlPkg !== undefined) return _yamlPkg
  try {
    _yamlPkg = require('yaml')
  } catch {
    _yamlPkg = null
  }
  return _yamlPkg
}

const META_MCP_TOMBSTONES = 'mcp_tombstones'
const META_MCP_KNOWN_IDS = 'mcp_known_ids'
const META_MCP_RAW_ALIASES = 'mcp_raw_aliases'

export const BUILTIN_MCP_TEMPLATES = [
  {
    id: 'context7',
    name: 'Context7 文档检索',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    env: {},
    description: '实时查询主流库与框架最新官方文档',
    tags: ['docs', 'coding'],
  },
  {
    id: 'filesystem',
    name: 'Filesystem 文件系统',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    env: {},
    description: '授权读写指定目录内的本地文件',
    tags: ['files', 'official'],
  },
  {
    id: 'fetch',
    name: 'Fetch 网页抓取',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-fetch'],
    env: {},
    description: '抓取并转换网页正文为 Markdown',
    tags: ['web', 'official'],
  },
  {
    id: 'playwright',
    name: 'Playwright 浏览器自动化',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: {},
    description: '驱动浏览器进行页面调试、截图与端到端测试',
    tags: ['browser', 'qa'],
  },
  {
    id: 'github',
    name: 'GitHub 仓库与 PR',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
    description: '读取与操作 GitHub Issues、PR 与代码检索',
    tags: ['git', 'official'],
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking 结构化推理',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    env: {},
    description: '分步反思与复杂问题拆解工具',
    tags: ['reasoning', 'official'],
  },
  {
    id: 'memory',
    name: 'Memory 知识图谱记忆',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    env: {},
    description: '跨会话持久化本地知识图谱',
    tags: ['memory', 'official'],
  },
]

function canonicalPathKey(p) {
  const s = String(p || '').replace(/\\/g, '/')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

export function sanitizeMcpId(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'mcp-server'
}

function scalarToEnvString(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v)
  return JSON.stringify(v)
}

function cleanStringMap(obj) {
  const out = {}
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim()
    if (key) out[key] = scalarToEnvString(v)
  }
  return out
}

/** 统一推断省略 `type` 时的远程 MCP 传输协议：URL 以 `/sse` 结尾判为 `sse`，其余默认 `http` */
function inferRemoteTransport(typeVal, url, hasHttpUrl = false) {
  const t = String(typeVal || '').trim().toLowerCase()
  if (t === 'sse') return 'sse'
  if (t === 'http' || t === 'streamable-http' || t === 'streamable_http') return 'http'
  if (hasHttpUrl) return 'http'
  const cleanPath = String(url || '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase()
  return cleanPath.endsWith('/sse') ? 'sse' : 'http'
}

export function normalizeMcpInput(input, existing = null) {
  const name = String(input?.name ?? existing?.name ?? '').trim()
  if (!name) throw new Error('MCP 服务器名称不能为空')
  const id = sanitizeMcpId(input?.id || existing?.id || name)
  const rawTransport = String(input?.transport ?? existing?.transport ?? 'stdio').trim().toLowerCase()
  const transport = ['http', 'streamable-http', 'streamable_http'].includes(rawTransport)
    ? 'http'
    : (rawTransport === 'sse' ? 'sse' : 'stdio')

  const command = String(input?.command ?? existing?.command ?? '').trim()
  const url = String(input?.url ?? existing?.url ?? '').trim()
  if (transport === 'stdio' && !command) throw new Error('stdio 模式必须填写启动命令（command）')
  if (transport !== 'stdio' && !url.startsWith('http://') && !url.startsWith('https://')) {
    throw new Error('HTTP / SSE 模式必须填写有效的 http(s):// 地址')
  }

  const args = Array.isArray(input?.args)
    ? input.args.filter(x => x !== undefined && x !== null).map(scalarToEnvString)
    : (existing?.args ? [...existing.args] : [])
  const env = input?.env !== undefined ? cleanStringMap(input.env) : { ...(existing?.env || {}) }
  const headers = input?.headers !== undefined ? cleanStringMap(input.headers) : { ...(existing?.headers || {}) }

  const enabledAppsSet = new Set()
  const srcApps = Array.isArray(input?.enabledApps) ? input.enabledApps : (existing?.enabledApps || [])
  for (const appId of srcApps) {
    const trimmed = String(appId || '').trim()
    if (trimmed && findCatalogApp(trimmed)?.capabilities?.mcp) enabledAppsSet.add(trimmed)
  }

  const description = String(input?.description ?? existing?.description ?? '').trim()
  const tags = Array.isArray(input?.tags)
    ? input.tags.map(s => String(s || '').trim()).filter(Boolean)
    : (existing?.tags ? [...existing.tags] : [])

  return {
    id,
    name,
    transport,
    command,
    args,
    env,
    url,
    headers,
    enabledApps: Array.from(enabledAppsSet).sort(),
    description,
    tags,
    updatedAt: new Date().toISOString(),
  }
}

function encodeJsonMcpEntry(rec, geminiStyle) {
  if (rec.transport === 'stdio') {
    const out = { command: rec.command }
    if (rec.args?.length) out.args = rec.args
    if (rec.env && Object.keys(rec.env).length) out.env = rec.env
    return out
  }
  if (geminiStyle) {
    const out = rec.transport === 'http' ? { httpUrl: rec.url } : { url: rec.url }
    if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
    return out
  }
  const out = { type: rec.transport, url: rec.url }
  if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
  return out
}

function encodeOpencodeMcpEntry(rec) {
  if (rec.transport === 'stdio') {
    const out = {
      type: 'local',
      command: [rec.command, ...(rec.args || [])],
      enabled: true,
    }
    if (rec.env && Object.keys(rec.env).length) out.environment = rec.env
    return out
  }
  const out = { type: 'remote', url: rec.url, enabled: true }
  if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
  return out
}

/** 剥离 JSONC 行注释、块注释与尾随逗号（严格保留字符串字面量，不闭合注释直接报错） */
export function stripJsonc(raw) {
  const src = String(raw || '').replace(/^\uFEFF/, '')
  let noComments = ''
  let inStr = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      noComments += ch
      if (ch === '\\' && i + 1 < src.length) {
        noComments += src[++i]
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      noComments += ch
    } else if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i++
      if (i < src.length) noComments += '\n'
    } else if (ch === '/' && src[i + 1] === '*') {
      i += 2
      let closed = false
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          closed = true
          i++
          break
        }
        if (src[i] === '\n') noComments += '\n'
        i++
      }
      if (!closed) throw new Error('JSONC 多行注释 /* ... */ 未闭合')
    } else {
      noComments += ch
    }
  }

  let out = ''
  inStr = false
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]
    if (inStr) {
      out += ch
      if (ch === '\\' && i + 1 < noComments.length) {
        out += noComments[++i]
        continue
      }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
    } else if (ch === ',') {
      let j = i + 1
      while (j < noComments.length && /\s/.test(noComments[j])) j++
      if (noComments[j] === '}' || noComments[j] === ']') continue
      out += ch
    } else {
      out += ch
    }
  }
  return out
}

function parseJsoncObjectStrict(source, label = 'MCP JSON 配置') {
  const trimmed = String(source || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) return {}
  let cleaned
  let parsed
  try {
    cleaned = stripJsonc(trimmed)
    parsed = JSON.parse(cleaned)
  } catch (err) {
    throw new Error(`解析 ${label} 失败（已阻止写入以防止清空原有配置）: ${err.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 根节点必须是 JSON 对象（已阻止覆盖原有配置）`)
  }
  return parsed
}

/** 将普通 YAML 标量文本还原为 JS 字符串/值（纯 JS 回退用） */
function parseYamlScalarFallback(raw) {
  const s = String(raw || '').trim()
  if (!s || s === '~' || s === 'null') return ''
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  // 剥离无引号值后面的行尾注释
  let end = s.length
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      end = i
      break
    }
  }
  return s.slice(0, end).trim()
}

function parseYamlInlineArrayFallback(raw) {
  const s = String(raw || '').trim()
  if (!s.startsWith('[') || !s.endsWith(']')) throw new Error(`无效 YAML 数组: ${s}`)
  const inner = s.slice(1, -1).trim()
  if (!inner) return []
  const out = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      cur += ch
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) { cur += inner[++i]; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch }
    else if (ch === ',') { out.push(String(parseYamlScalarFallback(cur))); cur = '' }
    else cur += ch
  }
  if (quote) throw new Error('YAML 内联数组存在未闭合引号')
  if (cur.trim()) out.push(String(parseYamlScalarFallback(cur)))
  return out
}

function parseYamlInlineMapFallback(raw) {
  const s = String(raw || '').trim()
  if (s === '{}') return {}
  if (!s.startsWith('{') || !s.endsWith('}')) throw new Error(`无效 YAML 内联映射: ${s}`)
  const inner = s.slice(1, -1).trim()
  if (!inner) return {}
  const out = {}
  let cur = ''
  let quote = ''
  for (let i = 0; i <= inner.length; i++) {
    const ch = i < inner.length ? inner[i] : ','
    if (quote && i < inner.length) {
      cur += ch
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) { cur += inner[++i]; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (i < inner.length && (ch === '"' || ch === "'")) { quote = ch; cur += ch; continue }
    if (ch === ',' || i === inner.length) {
      const part = cur.trim()
      cur = ''
      if (!part) continue
      const colon = part.indexOf(':')
      if (colon <= 0) throw new Error(`YAML 内联映射项无效: ${part}`)
      const k = String(parseYamlScalarFallback(part.slice(0, colon))).trim()
      const v = String(parseYamlScalarFallback(part.slice(colon + 1)))
      if (k) out[k] = v
      continue
    }
    cur += ch
  }
  if (quote) throw new Error('YAML 内联映射存在未闭合引号')
  return out
}

/** 从纯文本 YAML 行中提取顶级键值并严格校验基础语法（无 `yaml` 包时的等价回退） */
function parseHermesYamlFallback(source) {
  const clean = String(source || '').replace(/^\uFEFF/, '')
  const lines = clean.split(/\r?\n/)
  const out = []
  let inMcp = false
  let mcpIndent = -1
  let cur = null
  let srvIndent = -1
  let propIndent = -1
  let subMode = null // 'args' | 'env' | 'headers'
  let subIndent = -1
  let mcpLineIdx = -1
  let mcpEndIdx = -1

  const flush = () => {
    if (!cur) return
    const cmd = String(cur.command || '').trim()
    const url = String(cur.url || '').trim()
    if (cmd || url) {
      out.push({
        id: sanitizeMcpId(cur.id),
        name: cur.id,
        transport: cmd ? 'stdio' : inferRemoteTransport(cur.type, url, false),
        command: cmd,
        args: cur.args || [],
        env: cur.env || {},
        url,
        headers: cur.headers || {},
        enabledApps: [],
        description: '',
        tags: ['imported'],
        updatedAt: new Date().toISOString(),
      })
    }
    cur = null
    propIndent = -1
    subMode = null
    subIndent = -1
  }

  let hasTopMapping = false
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]
    if (/^\t+/.test(rawLine)) {
      throw new Error(`Hermes config.yaml 第 ${idx + 1} 行包含非法制表符缩进`)
    }
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue
    const indent = rawLine.match(/^(\s*)/)[1].length

    if (indent === 0) {
      if (inMcp) {
        flush()
        inMcp = false
        mcpEndIdx = idx
      }
      if (/^[\[{]/.test(trimmed)) {
        throw new Error('Hermes config.yaml 根节点必须是块级 YAML 映射对象')
      }
      if (trimmed.startsWith('-')) {
        throw new Error('Hermes config.yaml 根节点不能是 YAML 数组')
      }
      const mTop = rawLine.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(?:\s*(.*))?$/)
      if (!mTop) {
        throw new Error(`Hermes config.yaml 第 ${idx + 1} 行 YAML 语法无效: ${trimmed}`)
      }
      hasTopMapping = true
      const topKey = String(parseYamlScalarFallback(mTop[1])).trim()
      if (topKey === 'mcp_servers') {
        inMcp = true
        mcpIndent = 0
        mcpLineIdx = idx
        const rest = String(mTop[2] || '').replace(/\s+#.*$/, '').trim()
        if (rest && rest !== '{}' && rest !== 'null' && rest !== '~') {
          if (rest.startsWith('{') && rest.endsWith('}')) {
            const parsedInline = parseYamlInlineMapFallback(rest)
            if (Object.keys(parsedInline).length > 0) {
              throw new Error('Hermes config.yaml 不支持在单行花括号中嵌套复杂 mcp_servers')
            }
          } else {
            throw new Error('Hermes config.yaml 中 mcp_servers 必须是 YAML 映射对象')
          }
        }
      }
      continue
    }

    if (!hasTopMapping) {
      throw new Error('Hermes config.yaml 存在无父节点的缩进行')
    }
    if (!inMcp) continue
    mcpEndIdx = idx + 1

    if (srvIndent < 0 || indent <= srvIndent) {
      if (trimmed.startsWith('-')) {
        throw new Error('Hermes config.yaml 中 mcp_servers 必须是映射而非数组')
      }
      const mSrv = rawLine.match(/^\s+([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(?:\s*(.*))?$/)
      if (!mSrv) throw new Error(`Hermes config.yaml 第 ${idx + 1} 行语法无效: ${trimmed}`)
      flush()
      srvIndent = indent
      const rawId = String(parseYamlScalarFallback(mSrv[1])).trim()
      cur = { id: rawId, args: [], env: {}, headers: {} }
      const rest = String(mSrv[2] || '').replace(/\s+#.*$/, '').trim()
      if (rest && rest !== '{}' && rest !== 'null' && rest !== '~') {
        throw new Error(`Hermes config.yaml 第 ${idx + 1} 行服务配置格式无效`)
      }
      continue
    }

    if (!cur) continue
    if (subMode && trimmed.startsWith('- ') && (subIndent < 0 || indent >= propIndent)) {
      if (subMode !== 'args') {
        throw new Error(`Hermes config.yaml 第 ${idx + 1} 行 ${subMode} 不能是列表`)
      }
      subIndent = indent
      const itemVal = parseYamlScalarFallback(trimmed.slice(2))
      cur.args.push(String(itemVal))
      continue
    }

    if (propIndent < 0 || indent <= propIndent) {
      const mProp = rawLine.match(/^\s+([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(?:\s*(.*))?$/)
      if (!mProp) throw new Error(`Hermes config.yaml 第 ${idx + 1} 行属性语法无效: ${trimmed}`)
      propIndent = indent
      subMode = null
      subIndent = -1
      const k = String(parseYamlScalarFallback(mProp[1])).trim()
      const rawVal = String(mProp[2] || '').trim()
      const valNoComment = rawVal.startsWith('"') || rawVal.startsWith("'") || rawVal.startsWith('[') || rawVal.startsWith('{')
        ? rawVal
        : rawVal.replace(/\s+#.*$/, '').trim()

      if ((k === 'env' || k === 'headers') && (!valNoComment || valNoComment === '{}' || valNoComment === 'null' || valNoComment === '~')) {
        if (valNoComment !== '{}') subMode = k
        continue
      }
      if ((k === 'env' || k === 'headers') && valNoComment.startsWith('{')) {
        cur[k] = parseYamlInlineMapFallback(valNoComment)
        continue
      }
      if (k === 'args' && (!valNoComment || valNoComment === 'null' || valNoComment === '~')) {
        subMode = 'args'
        continue
      }
      if (k === 'args' && valNoComment.startsWith('[')) {
        cur.args = parseYamlInlineArrayFallback(valNoComment)
        continue
      }
      if (k === 'command' || k === 'url' || k === 'type') {
        cur[k] = String(parseYamlScalarFallback(valNoComment))
      }
      continue
    }

    if (subMode === 'env' || subMode === 'headers') {
      const mSub = rawLine.match(/^\s+([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:(?:\s*(.*))?$/)
      if (!mSub) throw new Error(`Hermes config.yaml 第 ${idx + 1} 行 ${subMode} 键值无效: ${trimmed}`)
      const sk = String(parseYamlScalarFallback(mSub[1])).trim()
      const sv = parseYamlScalarFallback(mSub[2] || '')
      if (sk) cur[subMode][sk] = scalarToEnvString(sv)
    }
  }
  flush()
  if (inMcp && mcpEndIdx < 0) mcpEndIdx = lines.length
  return { entries: out, mcpLineIdx, mcpEndIdx, lines }
}

function buildHermesEntryPlain(rec) {
  if (rec.transport === 'stdio') {
    const obj = { command: rec.command }
    if (rec.args?.length) obj.args = [...rec.args]
    if (rec.env && Object.keys(rec.env).length) obj.env = { ...rec.env }
    return obj
  }
  const obj = { url: rec.url }
  if (rec.headers && Object.keys(rec.headers).length) obj.headers = { ...rec.headers }
  return obj
}

function parseHermesMcpYamlStrict(source) {
  const clean = String(source || '').replace(/^\uFEFF/, '')
  if (!clean.trim()) return []
  const YAML = getYamlPackage()
  if (!YAML) {
    return parseHermesYamlFallback(clean).entries
  }
  const doc = YAML.parseDocument(clean)
  if (doc.errors?.length) {
    throw new Error(`解析 Hermes config.yaml 失败（已阻止写入以防清空配置）: ${doc.errors[0].message}`)
  }
  if (doc.contents && !YAML.isMap(doc.contents)) {
    throw new Error('Hermes config.yaml 根节点必须是 YAML 映射对象（已阻止覆盖原有配置）')
  }
  const serversNode = doc.get('mcp_servers', true)
  if (serversNode && !YAML.isMap(serversNode)) {
    const plainVal = doc.get('mcp_servers')
    if (plainVal !== null && plainVal !== undefined) {
      throw new Error('Hermes config.yaml 中 mcp_servers 必须是 YAML 映射对象')
    }
  }
  const parsed = doc.toJS() || {}
  const servers = parsed.mcp_servers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
  const now = new Date().toISOString()
  const out = []
  for (const [rawId, val] of Object.entries(servers)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue
    const cmd = String(val.command ?? '').trim()
    const url = String(val.url ?? val.httpUrl ?? val.serverUrl ?? '').trim()
    if (!cmd && !url) continue
    out.push({
      id: sanitizeMcpId(rawId),
      name: String(rawId || '').trim(),
      transport: cmd ? 'stdio' : inferRemoteTransport(val.type, url, val.httpUrl !== undefined),
      command: cmd,
      args: Array.isArray(val.args) ? val.args.filter(x => x !== undefined && x !== null).map(scalarToEnvString) : [],
      env: cleanStringMap(val.env),
      url,
      headers: cleanStringMap(val.headers),
      enabledApps: [],
      description: '',
      tags: ['imported'],
      updatedAt: now,
    })
  }
  return out
}

function renderYamlScalar(val) {
  const s = String(val ?? '')
  if (s === '' || /^[\s#\-?:,\[\]{}&*!|>'"%@`]|[:#]\s|\s$|^true$|^false$|^null$|^~$|^[+-]?\d/.test(s)) {
    return JSON.stringify(s)
  }
  return s
}

/** 渲染 Hermes YAML（优先使用 `yaml` AST 保留全部注释与缩进，无包时走纯 JS 等价无损块替换） */
function renderHermesMcpYaml(source, desired, managedIds) {
  const clean = String(source || '').replace(/^\uFEFF/, '')
  const eol = clean.includes('\r\n') ? '\r\n' : '\n'
  const desiredIds = new Set(desired.map(s => s.id))
  const YAML = getYamlPackage()

  if (YAML) {
    const doc = clean.trim() ? YAML.parseDocument(clean) : new YAML.Document({})
    if (doc.errors?.length) {
      throw new Error(`解析 Hermes config.yaml 失败（已阻止写入以防清空配置）: ${doc.errors[0].message}`)
    }
    if (doc.contents && !YAML.isMap(doc.contents)) {
      throw new Error('Hermes config.yaml 根节点必须是 YAML 映射对象（已阻止覆盖原有配置）')
    }
    if (!doc.contents) doc.contents = doc.createNode({})

    let serversNode = doc.get('mcp_servers', true)
    if (serversNode && !YAML.isMap(serversNode)) {
      const plain = doc.get('mcp_servers')
      if (plain !== null && plain !== undefined) {
        throw new Error('Hermes config.yaml 中 mcp_servers 必须是 YAML 映射对象')
      }
      doc.delete('mcp_servers')
      serversNode = null
    }
    if (!serversNode) {
      if (!desired.length) return clean
      serversNode = doc.createNode({})
      doc.set('mcp_servers', serversNode)
    }
    serversNode.flow = false

    for (const mid of managedIds) {
      if (!desiredIds.has(mid)) {
        serversNode.delete(mid)
      }
    }
    // 清理被规范化前的原始大小写/特殊字符键名，防导入后产生双份重复项
    if (Array.isArray(serversNode.items)) {
      const toDeleteRaw = []
      for (const pair of serversNode.items) {
        const k = String(pair?.key?.value ?? pair?.key ?? '')
        if (!k) continue
        const sid = sanitizeMcpId(k)
        if (k !== sid && (desiredIds.has(sid) || managedIds.has(sid))) {
          toDeleteRaw.push(k)
        }
      }
      for (const rawKey of toDeleteRaw) serversNode.delete(rawKey)
    }
    for (const rec of desired) {
      const node = doc.createNode(buildHermesEntryPlain(rec))
      node.flow = false
      serversNode.set(rec.id, node)
    }
    if (!serversNode.items || serversNode.items.length === 0) {
      doc.delete('mcp_servers')
    }
    let out = doc.toString({ lineWidth: 0 })
    if (eol === '\r\n') out = out.replace(/\r?\n/g, '\r\n')
    if (out && !out.endsWith(eol)) out += eol
    return out
  }

  // 纯 JS 无依赖回退路径（保持注释、多行 block args、支持 `mcp_servers: {}` 且不产生重复键）
  const parsed = parseHermesYamlFallback(clean)
  const merged = new Map()
  for (const item of parsed.entries) {
    const isManaged = managedIds.has(item.id) || (item.name && managedIds.has(item.name))
    const rawCollidesWithDesired = item.name !== item.id && desiredIds.has(item.id)
    if (!isManaged && !rawCollidesWithDesired) merged.set(item.id, item)
  }
  for (const item of desired) merged.set(item.id, item)

  const lines = clean ? clean.split(/\r?\n/) : []
  const kept = parsed.mcpLineIdx >= 0
    ? [...lines.slice(0, parsed.mcpLineIdx), ...lines.slice(parsed.mcpEndIdx)]
    : [...lines]
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop()

  if (merged.size > 0) {
    if (kept.length) kept.push('')
    kept.push('mcp_servers:')
    for (const rec of merged.values()) {
      kept.push(`  ${renderYamlScalar(rec.id)}:`)
      if (rec.transport === 'stdio') {
        kept.push(`    command: ${renderYamlScalar(rec.command)}`)
        if (rec.args?.length) {
          kept.push('    args:')
          for (const arg of rec.args) kept.push(`      - ${renderYamlScalar(arg)}`)
        }
        if (rec.env && Object.keys(rec.env).length) {
          kept.push('    env:')
          for (const [k, v] of Object.entries(rec.env)) {
            kept.push(`      ${renderYamlScalar(k)}: ${renderYamlScalar(v)}`)
          }
        }
      } else {
        kept.push(`    url: ${renderYamlScalar(rec.url)}`)
        if (rec.headers && Object.keys(rec.headers).length) {
          kept.push('    headers:')
          for (const [k, v] of Object.entries(rec.headers)) {
            kept.push(`      ${renderYamlScalar(k)}: ${renderYamlScalar(v)}`)
          }
        }
      }
    }
  }
  const joined = kept.join(eol)
  return joined ? joined + eol : ''
}

/** 严格解析并返回指定格式中的 MCP 列表；若源文件存在语法错误则抛出描述性异常 */
export function parseMcpFromFormatStrict(format, source) {
  const out = []
  const now = new Date().toISOString()
  const raw = String(source || '')

  const parseJsonEntry = (idRaw, obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    const cmd = String(obj.command || '').trim()
    const url = String(obj.url || obj.httpUrl || obj.serverUrl || '').trim()
    if (!cmd && !url) return null
    const transport = cmd
      ? 'stdio'
      : inferRemoteTransport(obj.type, url, obj.httpUrl !== undefined)
    return {
      id: sanitizeMcpId(idRaw),
      name: String(idRaw || '').trim(),
      transport,
      command: cmd,
      args: Array.isArray(obj.args) ? obj.args.filter(x => x !== undefined && x !== null).map(scalarToEnvString) : [],
      env: cleanStringMap(obj.env),
      url,
      headers: cleanStringMap(obj.headers),
      enabledApps: [],
      description: '',
      tags: ['imported'],
      updatedAt: now,
    }
  }

  if (format === 'json-mcp-servers' || format === 'gemini-json') {
    const doc = parseJsoncObjectStrict(raw, format)
    if (doc.mcpServers !== undefined && doc.mcpServers !== null) {
      if (typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
        throw new Error(`${format} 中 mcpServers 必须是对象`)
      }
      for (const [k, v] of Object.entries(doc.mcpServers)) {
        const rec = parseJsonEntry(k, v)
        if (rec) out.push(rec)
      }
    }
  } else if (format === 'opencode-json') {
    const doc = parseJsoncObjectStrict(raw, 'OpenCode opencode.json')
    if (doc.mcp !== undefined && doc.mcp !== null) {
      if (typeof doc.mcp !== 'object' || Array.isArray(doc.mcp)) {
        throw new Error('opencode.json 中 mcp 必须是对象')
      }
      for (const [k, v] of Object.entries(doc.mcp)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue
        if (v.type === 'remote' && v.url) {
          const url = String(v.url).trim()
          out.push({
            id: sanitizeMcpId(k),
            name: k,
            transport: inferRemoteTransport('', url, false),
            command: '',
            args: [],
            env: {},
            url,
            headers: cleanStringMap(v.headers),
            enabledApps: [],
            description: '',
            tags: ['imported'],
            updatedAt: now,
          })
        } else if (Array.isArray(v.command) && v.command.length) {
          out.push({
            id: sanitizeMcpId(k),
            name: k,
            transport: 'stdio',
            command: scalarToEnvString(v.command[0]),
            args: v.command.slice(1).filter(x => x !== undefined && x !== null).map(scalarToEnvString),
            env: cleanStringMap(v.environment),
            url: '',
            headers: {},
            enabledApps: [],
            description: '',
            tags: ['imported'],
            updatedAt: now,
          })
        }
      }
    }
  } else if (format === 'codex-toml') {
    const parsed = readSimpleToml(raw, { strict: true })
    const serverMap = new Map()
    const ensureSec = rawId => {
      if (!serverMap.has(rawId)) serverMap.set(rawId, { sec: {}, env: {}, headers: {} })
      return serverMap.get(rawId)
    }

    for (const entry of (parsed.sectionEntries || [])) {
      const segs = entry.segments
      if (segs[0] !== 'mcp_servers') continue
      if (segs.length === 1) {
        for (const [k, v] of Object.entries(entry.values || {})) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            const slot = ensureSec(k)
            Object.assign(slot.sec, v)
            if (v.env && typeof v.env === 'object') Object.assign(slot.env, v.env)
            if (v.http_headers && typeof v.http_headers === 'object') Object.assign(slot.headers, v.http_headers)
          }
        }
      } else if (segs.length === 2) {
        const slot = ensureSec(segs[1])
        Object.assign(slot.sec, entry.values || {})
        if (entry.values?.env && typeof entry.values.env === 'object' && !Array.isArray(entry.values.env)) {
          Object.assign(slot.env, entry.values.env)
        }
        if (entry.values?.http_headers && typeof entry.values.http_headers === 'object' && !Array.isArray(entry.values.http_headers)) {
          Object.assign(slot.headers, entry.values.http_headers)
        }
      } else if (segs.length === 3 && segs[2] === 'env') {
        Object.assign(ensureSec(segs[1]).env, entry.values || {})
      } else if (segs.length === 3 && segs[2] === 'http_headers') {
        Object.assign(ensureSec(segs[1]).headers, entry.values || {})
      }
    }

    for (const [rawId, slot] of serverMap.entries()) {
      const cmd = String(slot.sec.command || '').trim()
      const url = String(slot.sec.url || '').trim()
      if (!cmd && !url) continue
      out.push({
        id: sanitizeMcpId(rawId),
        name: rawId,
        transport: cmd ? 'stdio' : inferRemoteTransport(slot.sec.type, url, false),
        command: cmd,
        args: Array.isArray(slot.sec.args) ? slot.sec.args.filter(x => x !== undefined && x !== null).map(scalarToEnvString) : [],
        env: cleanStringMap(slot.env),
        url,
        headers: cleanStringMap(slot.headers),
        enabledApps: [],
        description: '',
        tags: ['imported'],
        updatedAt: now,
      })
    }
  } else if (format === 'hermes-yaml') {
    return parseHermesMcpYamlStrict(raw)
  } else {
    throw new Error(`不支持的 MCP 配置格式: ${format}`)
  }
  return out
}

export function parseMcpFromFormat(format, source) {
  try {
    return parseMcpFromFormatStrict(format, source)
  } catch {
    return []
  }
}

export function renderMcpForFormat(format, source, desired, managedIds) {
  const srcText = String(source || '')
  // 先严格校验输入文件，确保任何 JSON/YAML/TOML 语法错误绝不回落为空白覆盖原有配置
  const existingEntries = parseMcpFromFormatStrict(format, srcText)
  const desiredIds = new Set(desired.map(s => s.id))

  // 无目标 MCP 且文件中不存在任何托管条目（含原始大小写别名）时，逐字节保留原文件
  if (!desired.length) {
    let hasManagedToRemove = false
    for (const entry of existingEntries) {
      if (managedIds.has(entry.id) || (entry.name && managedIds.has(entry.name))) {
        hasManagedToRemove = true
        break
      }
    }
    if (!hasManagedToRemove) return srcText
  }

  if (format === 'json-mcp-servers' || format === 'gemini-json') {
    const doc = parseJsoncObjectStrict(srcText, format)
    const map = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {}
    for (const key of Object.keys(map)) {
      const sid = sanitizeMcpId(key)
      if (managedIds.has(key) || (managedIds.has(sid) && !desiredIds.has(key)) || (key !== sid && desiredIds.has(sid))) {
        if (!desiredIds.has(key)) delete map[key]
      }
    }
    const geminiStyle = format === 'gemini-json'
    for (const rec of desired) map[rec.id] = encodeJsonMcpEntry(rec, geminiStyle)
    return JSON.stringify({ ...doc, mcpServers: map }, null, 2) + '\n'
  }
  if (format === 'opencode-json') {
    const doc = parseJsoncObjectStrict(srcText, 'OpenCode opencode.json')
    const map = doc.mcp && typeof doc.mcp === 'object' && !Array.isArray(doc.mcp)
      ? { ...doc.mcp }
      : {}
    for (const key of Object.keys(map)) {
      const sid = sanitizeMcpId(key)
      if (managedIds.has(key) || (managedIds.has(sid) && !desiredIds.has(key)) || (key !== sid && desiredIds.has(sid))) {
        if (!desiredIds.has(key)) delete map[key]
      }
    }
    for (const rec of desired) map[rec.id] = encodeOpencodeMcpEntry(rec)
    return JSON.stringify({ ...doc, mcp: map }, null, 2) + '\n'
  }
  if (format === 'codex-toml') {
    // 收集被托管 ID 及同名规范化原始键名（如导入前为 "My.Server" 规范化为 "my-server"）
    const removeSegs = []
    for (const mid of managedIds) removeSegs.push(['mcp_servers', mid])
    for (const entry of existingEntries) {
      if (entry.name && (managedIds.has(entry.id) || desiredIds.has(entry.id)) && entry.name !== entry.id) {
        removeSegs.push(['mcp_servers', entry.name])
      }
    }
    let next = removeTomlSections(srcText, removeSegs)
    const sections = {}
    for (const rec of desired) {
      const quotedId = formatTomlKey(rec.id)
      const basePath = `mcp_servers.${quotedId}`
      if (rec.transport === 'stdio') {
        sections[basePath] = {
          command: rec.command,
          ...(rec.args?.length ? { args: rec.args } : {}),
        }
        if (rec.env && Object.keys(rec.env).length) {
          sections[`${basePath}.env`] = { ...rec.env }
        }
      } else {
        sections[basePath] = { url: rec.url }
        if (rec.headers && Object.keys(rec.headers).length) {
          sections[`${basePath}.http_headers`] = { ...rec.headers }
        }
      }
    }
    if (Object.keys(sections).length) {
      next = patchTomlDocument(next, { sections })
    }
    return next
  }
  if (format === 'hermes-yaml') {
    return renderHermesMcpYaml(srcText, desired, managedIds)
  }
  throw new Error(`不支持的 MCP 配置格式: ${format}`)
}

function readMetaStringList(store, key) {
  const val = store.getMetaJson(key)
  if (!Array.isArray(val)) return []
  return val.map(x => String(x || '').trim()).filter(Boolean)
}

function writeMetaStringList(store, key, list) {
  const sorted = Array.from(new Set(list.map(x => String(x || '').trim()).filter(Boolean))).sort()
  store.setMetaJson(key, sorted)
}

function readRawAliasMap(store) {
  const val = store.getMetaJson(META_MCP_RAW_ALIASES)
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {}
  return val
}

function writeRawAliasMap(store, map) {
  store.setMetaJson(META_MCP_RAW_ALIASES, map)
}

function recordTombstoneIds(store, ids) {
  const next = new Set(readMetaStringList(store, META_MCP_TOMBSTONES))
  for (const id of ids) {
    const trimmed = String(id || '').trim()
    if (trimmed) next.add(trimmed)
  }
  writeMetaStringList(store, META_MCP_TOMBSTONES, Array.from(next))
}

function clearTombstoneId(store, id) {
  const trimmed = String(id || '').trim()
  if (!trimmed) return
  const prev = readMetaStringList(store, META_MCP_TOMBSTONES)
  if (!prev.includes(trimmed)) return
  writeMetaStringList(store, META_MCP_TOMBSTONES, prev.filter(x => x !== trimmed))
}

/** 收集所有纳入托管范围的 ID（当前库中 ID + 删除墓碑 + 已消失的曾托管 ID + 原始键别名） */
function buildManagedIdsSet(store, servers, extraRemovedIds = null) {
  const managedIds = new Set(servers.map(s => s.id))
  const currentIds = new Set(managedIds)
  for (const t of readMetaStringList(store, META_MCP_TOMBSTONES)) managedIds.add(t)
  for (const k of readMetaStringList(store, META_MCP_KNOWN_IDS)) {
    if (!currentIds.has(k)) managedIds.add(k)
  }
  const aliasMap = readRawAliasMap(store)
  for (const id of Array.from(managedIds)) {
    const aliases = aliasMap[id]
    if (Array.isArray(aliases)) {
      for (const a of aliases) {
        if (a && !currentIds.has(a)) managedIds.add(a)
      }
    }
  }
  if (Array.isArray(extraRemovedIds)) {
    for (const r of extraRemovedIds) {
      if (String(r || '').trim()) managedIds.add(String(r).trim())
    }
  }
  return managedIds
}

/** 清理已确认在所有工具配置文件中均已移除的墓碑与过期别名 */
function pruneResolvedTombstones(store, servers, { homeDir, openclawDir } = {}) {
  const currentIds = new Set(servers.map(s => s.id))
  const tombstones = readMetaStringList(store, META_MCP_TOMBSTONES).filter(id => !currentIds.has(id))
  const known = readMetaStringList(store, META_MCP_KNOWN_IDS)
  const missingKnown = known.filter(id => !currentIds.has(id))
  const candidates = new Set([...tombstones, ...missingKnown])

  const stillOnDisk = new Set()
  if (candidates.size > 0) {
    const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
    const visited = new Set()
    for (const meta of APP_CATALOG) {
      if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
      const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
      if (!paths.mcpFile || !fs.existsSync(paths.mcpFile)) continue
      const key = canonicalPathKey(paths.mcpFile)
      if (visited.has(key)) continue
      visited.add(key)
      try {
        const raw = fs.readFileSync(paths.mcpFile, 'utf8')
        for (const rec of parseMcpFromFormat(meta.mcpFormat, raw)) {
          if (candidates.has(rec.id)) stillOnDisk.add(rec.id)
          if (rec.name && candidates.has(rec.name)) stillOnDisk.add(rec.name)
        }
      } catch {
        // 无法读取时保守保留对应墓碑
        for (const c of candidates) stillOnDisk.add(c)
      }
    }
  }

  writeMetaStringList(
    store,
    META_MCP_TOMBSTONES,
    tombstones.filter(id => stillOnDisk.has(id))
  )
  writeMetaStringList(
    store,
    META_MCP_KNOWN_IDS,
    [...currentIds, ...missingKnown.filter(id => stillOnDisk.has(id))]
  )
  const aliasMap = readRawAliasMap(store)
  let aliasChanged = false
  for (const key of Object.keys(aliasMap)) {
    if (!currentIds.has(key) && !stillOnDisk.has(key)) {
      delete aliasMap[key]
      aliasChanged = true
    }
  }
  if (aliasChanged) writeRawAliasMap(store, aliasMap)
}

export function saveMcpServer(store, { server, autoSync = false, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const existing = server?.id ? store.getMcpServer(server.id) : null
  const rec = normalizeMcpInput(server, existing)
  store.upsertMcpServer(rec)
  clearTombstoneId(store, rec.id)
  writeMetaStringList(store, META_MCP_KNOWN_IDS, [...readMetaStringList(store, META_MCP_KNOWN_IDS), rec.id])
  const sync = autoSync ? applyMcpSync(store, { homeDir, openclawDir }) : null
  return { server: rec, sync }
}

export function deleteMcpServer(store, { id, autoSync = false, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const trimmed = String(id || '').trim()
  const sanitized = sanitizeMcpId(trimmed)
  const deleted = store.deleteMcpServer(trimmed)
  const aliasMap = readRawAliasMap(store)
  const aliases = Array.isArray(aliasMap[trimmed])
    ? aliasMap[trimmed]
    : (Array.isArray(aliasMap[sanitized]) ? aliasMap[sanitized] : [])
  const removedList = [trimmed, sanitized, ...aliases].filter(Boolean)
  if (deleted) {
    recordTombstoneIds(store, removedList)
  }
  const sync = deleted && autoSync
    ? applyMcpSync(store, { extraRemovedIds: removedList, homeDir, openclawDir })
    : null
  return { deleted, sync }
}

export function planMcpSync(store, { appIds = null, extraRemovedIds = null, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const servers = store.listMcpServers()
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const managedIds = buildManagedIdsSet(store, servers, extraRemovedIds)
  const filter = Array.isArray(appIds) && appIds.length ? new Set(appIds) : null
  const groups = new Map()

  // 关键不变量：必须先按物理文件路径合并全部 MCP 应用的启用并集，再按 appIds 过滤要写入的文件组，
  // 否则仅同步 codex 时会把共享 ~/.codex/config.toml 中 chatgpt 的 MCP 误删！
  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
    const pref = prefs.get(meta.id) || null
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref })
    if (!paths.mcpFile) continue
    const enabledHere = servers.filter(s => Array.isArray(s.enabledApps) && s.enabledApps.includes(meta.id))

    const key = canonicalPathKey(paths.mcpFile)
    if (!groups.has(key)) {
      groups.set(key, {
        path: paths.mcpFile,
        format: meta.mcpFormat,
        appIds: [],
        desiredIds: new Set(),
        matchedFilter: !filter,
      })
    }
    const g = groups.get(key)
    g.appIds.push(meta.id)
    if (filter && filter.has(meta.id)) g.matchedFilter = true
    for (const s of enabledHere) g.desiredIds.add(s.id)
  }

  const serverMap = new Map(servers.map(s => [s.id, s]))
  const planned = []
  for (const g of groups.values()) {
    if (!g.matchedFilter) continue
    const exists = fs.existsSync(g.path)
    if (!exists && g.desiredIds.size === 0) continue
    let before = ''
    if (exists) before = fs.readFileSync(g.path, 'utf8')
    const desired = Array.from(g.desiredIds).map(id => serverMap.get(id)).filter(Boolean)
    const after = renderMcpForFormat(g.format, before, desired, managedIds)
    planned.push({
      appIds: g.appIds,
      path: g.path,
      format: g.format,
      exists,
      changed: before !== after,
      after,
      diff: unifiedDiff(path.basename(g.path), before, after),
      serverCount: desired.length,
    })
  }
  return planned
}

export function applyMcpSync(store, opts = {}) {
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir
  const plan = planMcpSync(store, { ...opts, homeDir, openclawDir })
  const snapshots = []
  const filesWritten = []
  try {
    for (const item of plan) {
      if (!item.changed) continue
      const snap = captureSnapshot(store, item.appIds[0] || 'mcp', item.path, 'mcp:sync')
      snapshots.push(snap)
      // MCP 配置常含 API Key / Bearer Token，Unix 下强制保持 0600 敏感权限
      writeTextAtomic(item.path, item.after, { sensitive: true })
      const readback = fs.readFileSync(item.path, 'utf8')
      if (readback !== item.after) throw new Error(`MCP 写入回读不一致: ${item.path}`)
      filesWritten.push(item.path)
    }
  } catch (err) {
    for (const snap of snapshots.reverse()) {
      try { restoreSnapshot(store, snap.id) } catch {}
    }
    throw err
  }

  const servers = store.listMcpServers()
  pruneResolvedTombstones(store, servers, { homeDir, openclawDir })

  return {
    ok: true,
    filesWritten,
    snapshots,
    plan: plan.map(({ after, ...rest }) => rest),
  }
}

export function importMcpFromApps(store, { appIds = null, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const filter = Array.isArray(appIds) && appIds.length ? new Set(appIds) : null
  let imported = 0
  let merged = 0
  const scannedApps = []
  const aliasMap = readRawAliasMap(store)
  let aliasChanged = false
  const importedIds = []

  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
    if (filter && !filter.has(meta.id)) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.mcpFile || !fs.existsSync(paths.mcpFile)) continue
    const raw = fs.readFileSync(paths.mcpFile, 'utf8')
    const found = parseMcpFromFormatStrict(meta.mcpFormat, raw)
    if (!found.length) continue
    scannedApps.push(meta.id)
    for (const rec of found) {
      if (rec.name && rec.name !== rec.id) {
        const list = Array.isArray(aliasMap[rec.id]) ? aliasMap[rec.id] : []
        if (!list.includes(rec.name)) {
          aliasMap[rec.id] = [...list, rec.name]
          aliasChanged = true
        }
      }
      importedIds.push(rec.id)
      clearTombstoneId(store, rec.id)

      const existing = store.getMcpServer(rec.id)
      if (existing) {
        let changed = false
        if (!existing.enabledApps.includes(meta.id)) {
          existing.enabledApps = Array.from(new Set([...existing.enabledApps, meta.id])).sort()
          changed = true
        }
        for (const [ek, ev] of Object.entries(rec.env || {})) {
          if (ev && !existing.env?.[ek]) {
            existing.env = { ...(existing.env || {}), [ek]: ev }
            changed = true
          }
        }
        for (const [hk, hv] of Object.entries(rec.headers || {})) {
          if (hv && !existing.headers?.[hk]) {
            existing.headers = { ...(existing.headers || {}), [hk]: hv }
            changed = true
          }
        }
        if (changed) {
          store.upsertMcpServer(existing)
          merged++
        }
      } else {
        rec.enabledApps = [meta.id]
        store.upsertMcpServer(rec)
        imported++
      }
    }
  }

  if (aliasChanged) writeRawAliasMap(store, aliasMap)
  if (importedIds.length) {
    writeMetaStringList(store, META_MCP_KNOWN_IDS, [...readMetaStringList(store, META_MCP_KNOWN_IDS), ...importedIds])
  }

  return {
    ok: true,
    imported,
    merged,
    scannedApps,
    servers: store.listMcpServers(),
  }
}

export function listMcpOverview(store) {
  return {
    servers: store.listMcpServers(),
    supportedApps: APP_CATALOG.filter(a => a.capabilities?.mcp).map(a => ({
      id: a.id,
      name: a.name,
      glyph: a.glyph,
      mcpFormat: a.mcpFormat,
    })),
    templates: BUILTIN_MCP_TEMPLATES,
  }
}
