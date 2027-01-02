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
import crypto from 'node:crypto'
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
  const trimmedRaw = String(raw || '').trim()
  const cleaned = trimmedRaw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (cleaned) return cleaned
  const hex = crypto.createHash('sha256').update(trimmedRaw, 'utf8').digest('hex').slice(0, 6)
  return `mcp-${hex}`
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

const JSON_MANAGED_KEYS = ['command', 'args', 'env', 'url', 'httpUrl', 'serverUrl', 'type', 'headers']
const OPENCODE_MANAGED_KEYS = ['type', 'command', 'environment', 'url', 'headers']
const YAML_MANAGED_KEYS = ['command', 'args', 'env', 'url', 'httpUrl', 'serverUrl', 'headers', 'type']

function encodeJsonMcpEntry(rec, geminiStyle, existing = null) {
  const out = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...existing }
    : {}
  for (const k of JSON_MANAGED_KEYS) delete out[k]
  if (rec.transport === 'stdio') {
    out.command = rec.command
    if (rec.args?.length) out.args = rec.args
    if (rec.env && Object.keys(rec.env).length) out.env = rec.env
    return out
  }
  if (geminiStyle) {
    if (rec.transport === 'http') out.httpUrl = rec.url
    else out.url = rec.url
    if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
    return out
  }
  out.type = rec.transport
  out.url = rec.url
  if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
  return out
}

function encodeOpencodeMcpEntry(rec, existing = null) {
  const out = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...existing }
    : {}
  for (const k of OPENCODE_MANAGED_KEYS) delete out[k]
  if (rec.transport === 'stdio') {
    out.type = 'local'
    out.command = [rec.command, ...(rec.args || [])]
    if (rec.env && Object.keys(rec.env).length) out.environment = rec.env
  } else {
    out.type = 'remote'
    out.url = rec.url
    if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
  }
  // 保留既有的 enabled（如 enabled: false），仅缺省时默认设为 true
  if (!Object.hasOwn(out, 'enabled')) out.enabled = true
  return out
}

function encodeZedMcpEntry(rec, existing = null) {
  const out = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? { ...existing }
    : {}
  for (const k of ['command', 'args', 'env', 'url', 'headers', 'source']) delete out[k]
  out.source = 'custom'
  if (rec.transport === 'stdio') {
    const cmdObj = { path: rec.command }
    if (rec.args?.length) cmdObj.args = rec.args
    if (rec.env && Object.keys(rec.env).length) cmdObj.env = rec.env
    out.command = cmdObj
  } else {
    out.url = rec.url
    if (rec.headers && Object.keys(rec.headers).length) out.headers = rec.headers
  }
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

/** 从纯文本 YAML 行中提取顶级键值并严格校验基础语法，同时保留非托管条目原文行与未知扩展属性行（无 `yaml` 包时的等价回退） */
function parseHermesYamlFallback(source) {
  const clean = String(source || '').replace(/^\uFEFF/, '')
  const lines = clean.split(/\r?\n/)
  const out = []
  let inMcp = false
  let cur = null
  let srvIndent = -1
  let propIndent = -1
  let subMode = null // 'args' | 'env' | 'headers'
  let subIndent = -1
  let curExtraProp = false
  let mcpLineIdx = -1
  let mcpEndIdx = -1

  const flush = () => {
    if (!cur) return
    const cmd = String(cur.command || '').trim()
    const url = String(cur.url || cur.httpUrl || cur.serverUrl || '').trim()
    if (cmd || url) {
      out.push({
        id: sanitizeMcpId(cur.id),
        name: cur.id,
        transport: cmd ? 'stdio' : inferRemoteTransport(cur.type, url, cur.httpUrl !== undefined),
        command: cmd,
        args: cur.args || [],
        env: cur.env || {},
        url,
        headers: cur.headers || {},
        enabledApps: [],
        description: '',
        tags: ['imported'],
        updatedAt: new Date().toISOString(),
        _rawLines: cur.rawLines,
        _extraLines: cur.extraLines,
      })
    }
    cur = null
    propIndent = -1
    subMode = null
    subIndent = -1
    curExtraProp = false
  }

  let hasTopMapping = false
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]
    if (/^\t+/.test(rawLine)) {
      throw new Error(`Hermes config.yaml 第 ${idx + 1} 行包含非法制表符缩进`)
    }
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') {
      if (inMcp && cur) cur.rawLines.push(rawLine)
      continue
    }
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
      const mSrv = rawLine.match(/^\s+([A-Za-z0-9_.-]+|"[^"]+"|'[^']+'|[^:\s][^:]*)\s*:(?:\s*(.*))?$/)
      if (!mSrv) throw new Error(`Hermes config.yaml 第 ${idx + 1} 行语法无效: ${trimmed}`)
      flush()
      srvIndent = indent
      const rawId = String(parseYamlScalarFallback(mSrv[1]))
      cur = { id: rawId, args: [], env: {}, headers: {}, rawLines: [rawLine], extraLines: [] }
      const rest = String(mSrv[2] || '').replace(/\s+#.*$/, '').trim()
      if (rest && rest !== '{}' && rest !== 'null' && rest !== '~') {
        throw new Error(`Hermes config.yaml 第 ${idx + 1} 行服务配置格式无效`)
      }
      continue
    }

    if (!cur) continue
    cur.rawLines.push(rawLine)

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

      if (YAML_MANAGED_KEYS.includes(k)) {
        curExtraProp = false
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
        if (k === 'command' || k === 'url' || k === 'httpUrl' || k === 'serverUrl' || k === 'type') {
          cur[k] = String(parseYamlScalarFallback(valNoComment))
        }
      } else {
        // 记录未管理扩展字段（如 timeout / disabled / autoApprove / 嵌套块），回写时原样保留
        curExtraProp = true
        cur.extraLines.push({ indent, rawLine })
      }
      continue
    }

    if (curExtraProp) {
      cur.extraLines.push({ indent, rawLine })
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

function buildHermesEntryPlain(rec, existingObj = null) {
  const obj = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)
    ? { ...existingObj }
    : {}
  for (const k of YAML_MANAGED_KEYS) delete obj[k]
  if (rec.transport === 'stdio') {
    obj.command = rec.command
    if (rec.args?.length) obj.args = [...rec.args]
    if (rec.env && Object.keys(rec.env).length) obj.env = { ...rec.env }
  } else {
    obj.url = rec.url
    if (rec.headers && Object.keys(rec.headers).length) obj.headers = { ...rec.headers }
  }
  return obj
}

function parseHermesMcpYamlStrict(source) {
  const clean = String(source || '').replace(/^\uFEFF/, '')
  if (!clean.trim()) return []
  const YAML = getYamlPackage()
  if (!YAML) {
    return parseHermesYamlFallback(clean).entries.map(({ _rawLines, _extraLines, ...rest }) => rest)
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
      name: String(rawId || ''),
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

/** 渲染 Hermes YAML（优先使用 `yaml` AST 保留注释与扩展字段；无包时亦原样保留非托管键与扩展字段） */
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

    // 仅针对精确出现在 managedIds 中的原键/显式别名删除，绝不按 sanitizeMcpId 碰撞误删
    const aliasOriginals = new Map()
    if (Array.isArray(serversNode.items)) {
      const existingKeys = serversNode.items
        .map(pair => String(pair?.key?.value ?? pair?.key ?? ''))
        .filter(Boolean)
      for (const key of existingKeys) {
        if (managedIds.has(key) && !desiredIds.has(key)) {
          const sid = sanitizeMcpId(key)
          if (desiredIds.has(sid) && !aliasOriginals.has(sid)) {
            const oldNode = serversNode.get(key, true)
            if (oldNode && YAML.isMap(oldNode)) aliasOriginals.set(sid, oldNode)
          }
          serversNode.delete(key)
        }
      }
    }

    for (const rec of desired) {
      let targetNode = serversNode.get(rec.id, true)
      if (!targetNode || !YAML.isMap(targetNode)) {
        const migrated = aliasOriginals.get(rec.id)
        if (migrated && YAML.isMap(migrated)) {
          targetNode = migrated
        } else {
          targetNode = doc.createNode({})
        }
        serversNode.set(rec.id, targetNode)
      }
      targetNode.flow = false
      // 就地更新托管字段，完整保留 timeout / disabled / autoApprove 等未管理字段及行内注释
      for (const mk of YAML_MANAGED_KEYS) {
        if (mk === 'command' || mk === 'args' || mk === 'env' || mk === 'url' || mk === 'headers') continue
        targetNode.delete(mk)
      }
      if (rec.transport === 'stdio') {
        targetNode.delete('url')
        targetNode.delete('headers')
        targetNode.set('command', rec.command)
        if (rec.args?.length) {
          const argsNode = doc.createNode([...rec.args])
          argsNode.flow = false
          targetNode.set('args', argsNode)
        } else {
          targetNode.delete('args')
        }
        if (rec.env && Object.keys(rec.env).length) {
          const envNode = doc.createNode({ ...rec.env })
          envNode.flow = false
          targetNode.set('env', envNode)
        } else {
          targetNode.delete('env')
        }
      } else {
        targetNode.delete('command')
        targetNode.delete('args')
        targetNode.delete('env')
        targetNode.set('url', rec.url)
        if (rec.headers && Object.keys(rec.headers).length) {
          const hdrNode = doc.createNode({ ...rec.headers })
          hdrNode.flow = false
          targetNode.set('headers', hdrNode)
        } else {
          targetNode.delete('headers')
        }
      }
    }
    if (!serversNode.items || serversNode.items.length === 0) {
      doc.delete('mcp_servers')
    }
    let out = doc.toString({ lineWidth: 0 })
    if (eol === '\r\n') out = out.replace(/\r?\n/g, '\r\n')
    if (out && !out.endsWith(eol)) out += eol
    return out
  }

  // 纯 JS 无依赖回退路径：原样保留未纳管条目原键、注释与扩展字段
  const parsed = parseHermesYamlFallback(clean)
  const preservedUnmanaged = []
  const existingByIdOrAlias = new Map()
  for (const item of parsed.entries) {
    const isManaged = managedIds.has(item.name)
    if (isManaged && !desiredIds.has(item.name)) {
      const sid = sanitizeMcpId(item.name)
      if (desiredIds.has(sid) && !existingByIdOrAlias.has(sid)) {
        existingByIdOrAlias.set(sid, item)
      }
      continue
    }
    if (desiredIds.has(item.name)) {
      existingByIdOrAlias.set(item.name, item)
      continue
    }
    preservedUnmanaged.push(item)
  }

  const lines = clean ? clean.split(/\r?\n/) : []
  const kept = parsed.mcpLineIdx >= 0
    ? [...lines.slice(0, parsed.mcpLineIdx), ...lines.slice(parsed.mcpEndIdx)]
    : [...lines]
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop()

  if (preservedUnmanaged.length > 0 || desired.length > 0) {
    if (kept.length) kept.push('')
    kept.push('mcp_servers:')
    for (const unm of preservedUnmanaged) {
      for (const rl of (unm._rawLines || [])) kept.push(rl)
    }
    for (const rec of desired) {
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
      const prev = existingByIdOrAlias.get(rec.id)
      if (prev?._extraLines?.length) {
        const basePropIndent = prev._extraLines[0].indent
        for (const ex of prev._extraLines) {
          const delta = Math.max(0, ex.indent - basePropIndent)
          kept.push(`${' '.repeat(4 + delta)}${ex.rawLine.trimStart()}`)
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
      name: String(idRaw || ''),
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
  } else if (format === 'zed-json') {
    const doc = parseJsoncObjectStrict(raw, 'Zed settings.json')
    if (doc.context_servers !== undefined && doc.context_servers !== null) {
      if (typeof doc.context_servers !== 'object' || Array.isArray(doc.context_servers)) {
        throw new Error('Zed settings.json 中 context_servers 必须是对象')
      }
      for (const [k, v] of Object.entries(doc.context_servers)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue
        let cmd = ''
        let args = []
        let env = {}
        if (v.command && typeof v.command === 'object' && !Array.isArray(v.command)) {
          cmd = String(v.command.path || '').trim()
          args = Array.isArray(v.command.args) ? v.command.args.filter(x => x !== undefined && x !== null).map(scalarToEnvString) : []
          env = cleanStringMap(v.command.env)
        } else if (typeof v.command === 'string') {
          cmd = v.command.trim()
          args = Array.isArray(v.args) ? v.args.filter(x => x !== undefined && x !== null).map(scalarToEnvString) : []
          env = cleanStringMap(v.env)
        }
        const url = String(v.url || v.serverUrl || '').trim()
        if (!cmd && !url) continue
        out.push({
          id: sanitizeMcpId(k),
          name: k,
          transport: cmd ? 'stdio' : inferRemoteTransport(v.type, url, false),
          command: cmd,
          args,
          env,
          url,
          headers: cleanStringMap(v.headers),
          enabledApps: [],
          description: '',
          tags: ['imported'],
          updatedAt: now,
        })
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

    // 兼容根级内联表 `mcp_servers = { a = { command = "npx" } }`
    if (parsed.root && Object.hasOwn(parsed.root, 'mcp_servers')) {
      const rootMcp = parsed.root.mcp_servers
      if (rootMcp !== null && (typeof rootMcp !== 'object' || Array.isArray(rootMcp))) {
        throw new Error('config.toml 中 mcp_servers 不是有效表')
      }
      for (const [k, v] of Object.entries(rootMcp || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const slot = ensureSec(k)
          Object.assign(slot.sec, v)
          if (v.env && typeof v.env === 'object' && !Array.isArray(v.env)) Object.assign(slot.env, v.env)
          if (v.http_headers && typeof v.http_headers === 'object' && !Array.isArray(v.http_headers)) Object.assign(slot.headers, v.http_headers)
        }
      }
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

function skipWsAndJsoncComments(src, idx) {
  let i = idx
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i = Math.min(src.length, i + 2)
      continue
    }
    break
  }
  return i
}

function scanJsonStringEnd(src, start) {
  if (src[start] !== '"') return -1
  let i = start + 1
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue }
    if (src[i] === '"') return i + 1
    i++
  }
  return -1
}

function scanJsoncValueEnd(src, start) {
  if (start >= src.length) return -1
  const ch = src[start]
  if (ch === '"') return scanJsonStringEnd(src, start)
  if (ch === '{' || ch === '[') {
    let i = start
    let depth = 0
    while (i < src.length) {
      const c = src[i]
      if (c === '"') {
        const end = scanJsonStringEnd(src, i)
        if (end < 0) return -1
        i = end
        continue
      }
      if (c === '/' && src[i + 1] === '/') {
        i += 2
        while (i < src.length && src[i] !== '\n') i++
        continue
      }
      if (c === '/' && src[i + 1] === '*') {
        i += 2
        while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
        i = Math.min(src.length, i + 2)
        continue
      }
      if (c === '{' || c === '[') depth++
      else if (c === '}' || c === ']') {
        depth--
        if (depth === 0) return i + 1
      }
      i++
    }
    return -1
  }
  let i = start
  while (i < src.length) {
    const c = src[i]
    if (/\s/.test(c) || c === ',' || c === '}' || c === ']' || c === '/') break
    i++
  }
  return i > start ? i : -1
}

function scanJsoncObjectProps(src, objStart, objEnd) {
  if (objStart >= objEnd || src[objStart] !== '{') return null
  const props = []
  let i = skipWsAndJsoncComments(src, objStart + 1)
  while (i < objEnd - 1) {
    if (src[i] === '}') break
    if (src[i] !== '"') return null
    const keyStart = i
    const keyEnd = scanJsonStringEnd(src, keyStart)
    if (keyEnd < 0) return null
    let key
    try { key = JSON.parse(src.slice(keyStart, keyEnd)) } catch { return null }
    const colon = skipWsAndJsoncComments(src, keyEnd)
    if (src[colon] !== ':') return null
    const valStart = skipWsAndJsoncComments(src, colon + 1)
    const valEnd = scanJsoncValueEnd(src, valStart)
    if (valEnd < 0) return null
    const afterVal = skipWsAndJsoncComments(src, valEnd)
    let commaPos = -1
    let nextPos = afterVal
    if (src[afterVal] === ',') {
      commaPos = afterVal
      nextPos = skipWsAndJsoncComments(src, afterVal + 1)
    }
    props.push({ key, keyStart, valStart, valEnd, commaPos })
    i = nextPos
  }
  return props
}

function formatIndentedJson(val, indent, eol) {
  const lines = JSON.stringify(val, null, 2).split('\n')
  return lines.map((line, idx) => (idx === 0 ? line : (line ? indent + line : ''))).join(eol)
}

function lineIndentAt(src, pos) {
  const lineStart = src.lastIndexOf('\n', pos - 1) + 1
  const m = src.slice(lineStart, pos).match(/^[ \t]*/)
  return m ? m[0] : ''
}

function lineSpanIfIsolated(src, start, end) {
  const lineStart = src.lastIndexOf('\n', start - 1) + 1
  const prefixWs = /^[ \t]*$/.test(src.slice(lineStart, start))
  let delEnd = end
  while (delEnd < src.length && (src[delEnd] === ' ' || src[delEnd] === '\t')) delEnd++
  let suffixWs = true
  if (src[delEnd] === '\r') delEnd++
  if (src[delEnd] === '\n') delEnd++
  else if (delEnd < src.length) suffixWs = false
  return prefixWs && suffixWs ? [lineStart, delEnd] : [start, end]
}

function applyStringEdits(src, edits) {
  const sorted = [...edits].sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]))
  let out = src
  for (const [s, e, rep] of sorted) {
    if (s <= e && e <= out.length) {
      out = out.slice(0, s) + rep + out.slice(e)
    }
  }
  return out
}

function deepJsonEqual(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => deepJsonEqual(v, b[i]))
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && deepJsonEqual(a[k], b[k]))
}

function verifyPatchedJsonOrJsonc(candidate, expectedDoc, wasStrictJson, label) {
  try {
    const clean = candidate.replace(/^\uFEFF/, '')
    const parsed = wasStrictJson ? JSON.parse(clean) : parseJsoncObjectStrict(clean, label)
    return deepJsonEqual(parsed, expectedDoc)
  } catch {
    return false
  }
}

/** 尽可能减少 JSONC 无关键扰动：优先局部修补目标容器键，完整保留注释与其余键格式 */
function patchJsoncContainerSurgical(source, containerKey, targetMap, expectedDoc, label) {
  const cleanNoBom = String(source || '').replace(/^\uFEFF/, '')
  if (!cleanNoBom.trim()) return JSON.stringify(expectedDoc, null, 2) + '\n'
  let wasStrictJson = false
  try { JSON.parse(cleanNoBom); wasStrictJson = true } catch {}
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const bomOffset = source.startsWith('\uFEFF') ? 1 : 0
  const rootStart = skipWsAndJsoncComments(source, bomOffset)
  const rootEnd = scanJsoncValueEnd(source, rootStart)
  const rootProps = rootEnd > rootStart ? scanJsoncObjectProps(source, rootStart, rootEnd) : null

  if (rootProps) {
    const targetProp = rootProps.find(p => p.key === containerKey)
    if (targetProp) {
      const outerIndent = lineIndentAt(source, targetProp.keyStart)
      if (source[targetProp.valStart] === '{') {
        const innerProps = scanJsoncObjectProps(source, targetProp.valStart, targetProp.valEnd)
        if (innerProps) {
          const existingKeys = new Set(innerProps.map(p => p.key))
          const addedEntries = Object.entries(targetMap).filter(([k]) => !existingKeys.has(k))
          const keptCount = innerProps.filter(p => Object.hasOwn(targetMap, p.key)).length

          let candidateInner
          if (keptCount === 0) {
            const formatted = formatIndentedJson(targetMap, outerIndent, eol)
            candidateInner = applyStringEdits(source, [[targetProp.valStart, targetProp.valEnd, formatted]])
          } else {
            const entryIndent = (innerProps[0] && lineIndentAt(source, innerProps[0].keyStart)) || `${outerIndent}  `
            const edits = []
            let lastKept = null
            for (const prop of innerProps) {
              if (Object.hasOwn(targetMap, prop.key)) {
                lastKept = prop
                let unchanged = false
                try {
                  const oldVal = JSON.parse(stripJsonc(source.slice(prop.valStart, prop.valEnd)))
                  unchanged = deepJsonEqual(oldVal, targetMap[prop.key])
                } catch {}
                if (!unchanged) {
                  edits.push([prop.valStart, prop.valEnd, formatIndentedJson(targetMap[prop.key], entryIndent, eol)])
                }
              } else {
                const end = prop.commaPos >= 0 ? prop.commaPos + 1 : prop.valEnd
                const [ds, de] = lineSpanIfIsolated(source, prop.keyStart, end)
                edits.push([ds, de, ''])
              }
            }
            if (lastKept) {
              if (!addedEntries.length) {
                if (wasStrictJson && lastKept.commaPos >= 0) {
                  edits.push([lastKept.commaPos, lastKept.commaPos + 1, ''])
                }
              } else {
                const addedBlocks = addedEntries.map(([k, v]) => `${entryIndent}${JSON.stringify(k)}: ${formatIndentedJson(v, entryIndent, eol)}`)
                const joined = addedBlocks.join(`,${eol}`)
                if (lastKept.commaPos >= 0) {
                  edits.push([lastKept.commaPos + 1, lastKept.commaPos + 1, `${eol}${joined}`])
                } else {
                  edits.push([lastKept.valEnd, lastKept.valEnd, `,${eol}${joined}`])
                }
              }
            }
            candidateInner = applyStringEdits(source, edits)
          }
          if (verifyPatchedJsonOrJsonc(candidateInner, expectedDoc, wasStrictJson, label)) {
            return candidateInner
          }
        }
      }
      const formatted = formatIndentedJson(targetMap, outerIndent, eol)
      const candidateOuter = applyStringEdits(source, [[targetProp.valStart, targetProp.valEnd, formatted]])
      if (verifyPatchedJsonOrJsonc(candidateOuter, expectedDoc, wasStrictJson, label)) {
        return candidateOuter
      }
    } else {
      const rootIndent = lineIndentAt(source, rootStart)
      const propIndent = (rootProps[0] && lineIndentAt(source, rootProps[0].keyStart)) || `${rootIndent}  `
      const insertion = `${propIndent}${JSON.stringify(containerKey)}: ${formatIndentedJson(targetMap, propIndent, eol)}`
      let candidate
      if (rootProps.length) {
        const last = rootProps[rootProps.length - 1]
        if (last.commaPos >= 0) {
          candidate = applyStringEdits(source, [[last.commaPos + 1, last.commaPos + 1, `${eol}${insertion}`]])
        } else {
          candidate = applyStringEdits(source, [[last.valEnd, last.valEnd, `,${eol}${insertion}`]])
        }
      } else {
        candidate = `${rootIndent}{${eol}${insertion}${eol}${rootIndent}}${eol}`
      }
      if (verifyPatchedJsonOrJsonc(candidate, expectedDoc, wasStrictJson, label)) {
        return candidate
      }
    }
  }
  return JSON.stringify(expectedDoc, null, 2) + '\n'
}

export function renderMcpForFormat(format, source, desired, managedIds) {
  const srcText = String(source || '')
  // 先严格校验输入文件，确保任何 JSON/YAML/TOML 语法错误绝不回落为空白覆盖原有配置
  const existingEntries = parseMcpFromFormatStrict(format, srcText)
  const desiredIds = new Set(desired.map(s => s.id))

  // 无目标 MCP 且文件中不存在任何精确匹配的托管原键时，逐字节保留原文件
  if (!desired.length) {
    const hasManagedToRemove = existingEntries.some(entry => entry.name && managedIds.has(entry.name))
    if (!hasManagedToRemove) return srcText
  }

  if (format === 'json-mcp-servers' || format === 'gemini-json') {
    const doc = parseJsoncObjectStrict(srcText, format)
    const map = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {}
    const aliasOriginals = new Map()
    for (const key of Object.keys(map)) {
      if (managedIds.has(key) && !desiredIds.has(key)) {
        const sid = sanitizeMcpId(key)
        if (desiredIds.has(sid) && !aliasOriginals.has(sid)) {
          aliasOriginals.set(sid, map[key])
        }
        delete map[key]
      }
    }
    const geminiStyle = format === 'gemini-json'
    for (const rec of desired) {
      const existingObj = Object.hasOwn(map, rec.id) ? map[rec.id] : aliasOriginals.get(rec.id)
      map[rec.id] = encodeJsonMcpEntry(rec, geminiStyle, existingObj)
    }
    const expectedDoc = { ...doc, mcpServers: map }
    return patchJsoncContainerSurgical(srcText, 'mcpServers', map, expectedDoc, format)
  }
  if (format === 'opencode-json') {
    const doc = parseJsoncObjectStrict(srcText, 'OpenCode opencode.json')
    const map = doc.mcp && typeof doc.mcp === 'object' && !Array.isArray(doc.mcp)
      ? { ...doc.mcp }
      : {}
    const aliasOriginals = new Map()
    for (const key of Object.keys(map)) {
      if (managedIds.has(key) && !desiredIds.has(key)) {
        const sid = sanitizeMcpId(key)
        if (desiredIds.has(sid) && !aliasOriginals.has(sid)) {
          aliasOriginals.set(sid, map[key])
        }
        delete map[key]
      }
    }
    for (const rec of desired) {
      const existingObj = Object.hasOwn(map, rec.id) ? map[rec.id] : aliasOriginals.get(rec.id)
      map[rec.id] = encodeOpencodeMcpEntry(rec, existingObj)
    }
    const expectedDoc = { ...doc, mcp: map }
    return patchJsoncContainerSurgical(srcText, 'mcp', map, expectedDoc, 'OpenCode opencode.json')
  }
  if (format === 'zed-json') {
    const doc = parseJsoncObjectStrict(srcText, 'Zed settings.json')
    const map = doc.context_servers && typeof doc.context_servers === 'object' && !Array.isArray(doc.context_servers)
      ? { ...doc.context_servers }
      : {}
    const aliasOriginals = new Map()
    for (const key of Object.keys(map)) {
      if (managedIds.has(key) && !desiredIds.has(key)) {
        const sid = sanitizeMcpId(key)
        if (desiredIds.has(sid) && !aliasOriginals.has(sid)) {
          aliasOriginals.set(sid, map[key])
        }
        delete map[key]
      }
    }
    for (const rec of desired) {
      const existingObj = Object.hasOwn(map, rec.id) ? map[rec.id] : aliasOriginals.get(rec.id)
      map[rec.id] = encodeZedMcpEntry(rec, existingObj)
    }
    const expectedDoc = { ...doc, context_servers: map }
    return patchJsoncContainerSurgical(srcText, 'context_servers', map, expectedDoc, 'Zed settings.json')
  }
  if (format === 'codex-toml') {
    let workingText = srcText
    const parsed = readSimpleToml(workingText, { strict: true })

    // 若存在根级内联表 `mcp_servers = { ... }`，先升级为标准 `[mcp_servers.<k>]` 表，保留全部未管理条目及扩展字段
    if (parsed.root && Object.hasOwn(parsed.root, 'mcp_servers')) {
      const rootMcp = parsed.root.mcp_servers
      if (rootMcp !== null && (typeof rootMcp !== 'object' || Array.isArray(rootMcp))) {
        throw new Error('config.toml 中 mcp_servers 不是有效表')
      }
      const upgradeSections = {}
      for (const [k, v] of Object.entries(rootMcp || {})) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue
        const qk = formatTomlKey(k)
        const base = `mcp_servers.${qk}`
        const topVals = {}
        for (const [fk, fv] of Object.entries(v)) {
          if (fk === 'env' && fv && typeof fv === 'object' && !Array.isArray(fv)) {
            upgradeSections[`${base}.env`] = { ...fv }
          } else if (fk === 'http_headers' && fv && typeof fv === 'object' && !Array.isArray(fv)) {
            upgradeSections[`${base}.http_headers`] = { ...fv }
          } else {
            topVals[fk] = fv
          }
        }
        upgradeSections[base] = topVals
      }
      workingText = patchTomlDocument(workingText, { root: { mcp_servers: null }, sections: upgradeSections })
    }

    const refreshed = readSimpleToml(workingText, { strict: true })
    const removeSegs = []
    const migratedExtras = new Map()
    const inlineSectionKeys = new Set()

    const collectTomlExtras = (srcObj, targetId) => {
      if (!srcObj || typeof srcObj !== 'object' || Array.isArray(srcObj)) return
      const extras = {}
      for (const [fk, fv] of Object.entries(srcObj)) {
        if (!['command', 'args', 'env', 'url', 'http_headers', 'type'].includes(fk)) {
          extras[fk] = fv
        }
      }
      if (Object.keys(extras).length && !migratedExtras.has(targetId)) {
        migratedExtras.set(targetId, extras)
      }
    }

    for (const entry of (refreshed.sectionEntries || [])) {
      const segs = entry.segments
      if (segs[0] !== 'mcp_servers') continue
      if (segs.length === 1) {
        for (const [k, v] of Object.entries(entry.values || {})) {
          if (managedIds.has(k) && !desiredIds.has(k)) {
            const sid = sanitizeMcpId(k)
            if (desiredIds.has(sid)) collectTomlExtras(v, sid)
            removeSegs.push(['mcp_servers', k])
          } else if (desiredIds.has(k)) {
            collectTomlExtras(v, k)
            inlineSectionKeys.add(k)
            removeSegs.push(['mcp_servers', k])
          }
        }
      } else if (segs.length === 2) {
        const key = segs[1]
        if (managedIds.has(key) && !desiredIds.has(key)) {
          const sid = sanitizeMcpId(key)
          if (desiredIds.has(sid)) collectTomlExtras(entry.values, sid)
          removeSegs.push(['mcp_servers', key])
        }
      }
    }

    // 清理将被新写入服务器替换的 env / http_headers 子表，保留其主表上的 startup_timeout_sec / env_vars 等未知字段
    for (const rec of desired) {
      removeSegs.push(['mcp_servers', rec.id, 'env'])
      removeSegs.push(['mcp_servers', rec.id, 'http_headers'])
    }

    let next = removeSegs.length ? removeTomlSections(workingText, removeSegs) : workingText
    const sections = {}
    for (const rec of desired) {
      const quotedId = formatTomlKey(rec.id)
      const basePath = `mcp_servers.${quotedId}`
      const preserved = migratedExtras.get(rec.id) || {}
      if (rec.transport === 'stdio') {
        sections[basePath] = {
          ...preserved,
          command: rec.command,
          args: rec.args?.length ? rec.args : null,
          env: null,
          url: null,
          http_headers: null,
          type: null,
        }
        if (rec.env && Object.keys(rec.env).length) {
          sections[`${basePath}.env`] = { ...rec.env }
        }
      } else {
        const urlPathSse = String(rec.url || '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase().endsWith('/sse')
        sections[basePath] = {
          ...preserved,
          url: rec.url,
          command: null,
          args: null,
          env: null,
          http_headers: null,
          type: (rec.transport === 'sse' && !urlPathSse) ? 'sse' : null,
        }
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
    const aliasSnap = readRawAliasMap(store)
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
        for (const rec of parseMcpFromFormatStrict(meta.mcpFormat, raw)) {
          if (rec.name && candidates.has(rec.name)) {
            stillOnDisk.add(rec.name)
            for (const [mainId, rawList] of Object.entries(aliasSnap)) {
              if (Array.isArray(rawList) && rawList.includes(rec.name) && candidates.has(mainId)) {
                stillOnDisk.add(mainId)
              }
            }
          }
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

function buildMcpPathToSiblings(prefs, { homeDir, openclawDir }) {
  const map = new Map()
  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.mcpFile) continue
    const key = canonicalPathKey(paths.mcpFile)
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(meta.id)
  }
  return map
}

function syncMcpSharedSiblings(store, enabledApps, prevEnabledApps, { homeDir, openclawDir }) {
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const siblingsMap = buildMcpPathToSiblings(prefs, { homeDir, openclawDir })
  const prevSet = new Set(Array.isArray(prevEnabledApps) ? prevEnabledApps : [])
  const rawSet = new Set(enabledApps || [])
  const nextSet = new Set(rawSet)
  const warnings = []

  for (const siblings of siblingsMap.values()) {
    if (siblings.length <= 1) continue
    const anyRemoved = Array.isArray(prevEnabledApps) && siblings.some(s => prevSet.has(s) && !rawSet.has(s))
    const anyAdded = siblings.some(s => !prevSet.has(s) && rawSet.has(s))
    const anyPresent = siblings.some(s => rawSet.has(s))
    if (anyRemoved && !anyAdded) {
      for (const s of siblings) nextSet.delete(s)
      if (anyPresent) warnings.push(`${siblings.join(' / ')} 共享同一 MCP 配置文件，已同步取消勾选`)
    } else if (anyPresent) {
      const missingSome = siblings.some(s => !rawSet.has(s))
      for (const s of siblings) nextSet.add(s)
      if (missingSome) warnings.push(`${siblings.join(' / ')} 共享同一 MCP 配置文件，已同步启用`)
    }
  }
  return { enabledApps: Array.from(nextSet).sort(), warnings }
}

export function saveMcpServer(store, { server, autoSync = false, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const existing = server?.id ? store.getMcpServer(server.id) : null
  const rec = normalizeMcpInput(server, existing)
  const linked = syncMcpSharedSiblings(store, rec.enabledApps, existing ? existing.enabledApps : null, { homeDir, openclawDir })
  rec.enabledApps = linked.enabledApps
  store.upsertMcpServer(rec)
  clearTombstoneId(store, rec.id)
  writeMetaStringList(store, META_MCP_KNOWN_IDS, [...readMetaStringList(store, META_MCP_KNOWN_IDS), rec.id])
  const sync = autoSync ? applyMcpSync(store, { homeDir, openclawDir }) : null
  return { server: rec, sync, warnings: linked.warnings }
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
    const warnings = []
    if (g.appIds.length > 1) {
      const partial = desired.filter(s => !g.appIds.every(a => (s.enabledApps || []).includes(a))).map(s => s.id)
      if (partial.length) {
        warnings.push(`${g.appIds.join(' 与 ')} 共用配置文件 ${g.path}：${partial.join(', ')} 启用状态将同步影响上述全部共享应用`)
      }
    }
    planned.push({
      appIds: g.appIds,
      path: g.path,
      format: g.format,
      exists,
      changed: before !== after,
      after,
      diff: unifiedDiff(path.basename(g.path), before, after),
      serverCount: desired.length,
      warnings,
    })
  }
  return planned
}

export function applyMcpSync(store, opts = {}) {
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir
  const plan = planMcpSync(store, { ...opts, homeDir, openclawDir })
  const snapshots = []
  const rollbackSnaps = []
  const filesWritten = []
  const warnings = []
  try {
    for (const item of plan) {
      if (Array.isArray(item.warnings)) warnings.push(...item.warnings)
      if (!item.changed) continue
      let firstSnap = true
      // 为共享同一物理配置文件的所有关联应用均登记快照所属权
      for (const owner of (item.appIds?.length ? item.appIds : ['mcp'])) {
        const snap = captureSnapshot(store, owner, item.path, 'mcp:sync')
        if (firstSnap) {
          rollbackSnaps.push(snap)
          firstSnap = false
        }
        snapshots.push(snap)
      }
      // MCP 配置常含 API Key / Bearer Token，Unix 下强制保持 0600 敏感权限
      writeTextAtomic(item.path, item.after, { sensitive: true })
      const readback = fs.readFileSync(item.path, 'utf8')
      if (readback !== item.after) throw new Error(`MCP 写入回读不一致: ${item.path}`)
      filesWritten.push(item.path)
    }
  } catch (err) {
    for (const snap of rollbackSnaps.reverse()) {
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
    warnings,
    plan: plan.map(({ after, ...rest }) => rest),
  }
}

export function importMcpFromApps(store, { appIds = null, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const filter = Array.isArray(appIds) && appIds.length ? new Set(appIds) : null
  const siblingsMap = buildMcpPathToSiblings(prefs, { homeDir, openclawDir })
  let imported = 0
  let merged = 0
  const scannedApps = []
  const visitedFiles = new Set()
  const aliasMap = readRawAliasMap(store)
  let aliasChanged = false
  const importedIds = []

  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
    if (filter && !filter.has(meta.id)) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.mcpFile || !fs.existsSync(paths.mcpFile)) continue
    const pkey = canonicalPathKey(paths.mcpFile)
    if (visitedFiles.has(pkey)) continue
    visitedFiles.add(pkey)
    const raw = fs.readFileSync(paths.mcpFile, 'utf8')
    const found = parseMcpFromFormatStrict(meta.mcpFormat, raw)
    if (!found.length) continue
    const fileOwners = siblingsMap.get(pkey) || [meta.id]
    for (const owner of fileOwners) {
      if (!scannedApps.includes(owner)) scannedApps.push(owner)
    }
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
        for (const owner of fileOwners) {
          if (!existing.enabledApps.includes(owner)) {
            existing.enabledApps = Array.from(new Set([...existing.enabledApps, owner])).sort()
            changed = true
          }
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
        rec.enabledApps = Array.from(new Set(fileOwners)).sort()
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
