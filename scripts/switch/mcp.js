/**
 * 跨工具统一 MCP 矩阵引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/mcp.rs` 共享完全一致的 5 种格式编解码器、
 * 物理路径合并去重（防 Codex/ChatGPT 共享文件互相覆盖）与 SHA-256 快照原子回滚语义。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APP_CATALOG, findCatalogApp, resolveAppPaths } from './catalog.js'
import { captureSnapshot, restoreSnapshot, unifiedDiff, writeTextAtomic } from './snapshot.js'
import { patchTomlDocument, readSimpleToml, removeTomlSections } from './toml-patch.js'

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

function cleanStringMap(obj) {
  const out = {}
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim()
    if (key) out[key] = v === undefined || v === null ? '' : String(v)
  }
  return out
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
    ? input.args.map(String)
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

function parseJsonSafe(source) {
  const trimmed = String(source || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) return {}
  try {
    const v = JSON.parse(trimmed)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

/** 轻量 YAML `mcp_servers:` 区块替换（保留文件其他顶级区块） */
function renderHermesMcpYaml(source, desired, managedIds) {
  const existing = parseHermesMcpYaml(source)
  const merged = new Map()
  for (const item of existing) {
    if (!managedIds.has(item.id)) merged.set(item.id, item)
  }
  for (const item of desired) merged.set(item.id, item)

  // 剥离旧 mcp_servers: 区块
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []
  const kept = []
  let skipping = false
  for (const line of lines) {
    if (/^mcp_servers:\s*(#.*)?$/.test(line)) {
      skipping = true
      continue
    }
    if (skipping) {
      if (line.trim() && !/^\s+/.test(line) && !line.trim().startsWith('#')) {
        skipping = false
        kept.push(line)
      }
      continue
    }
    kept.push(line)
  }
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop()

  if (merged.size > 0) {
    if (kept.length) kept.push('')
    kept.push('mcp_servers:')
    for (const rec of merged.values()) {
      kept.push(`  ${rec.id}:`)
      if (rec.transport === 'stdio') {
        kept.push(`    command: ${JSON.stringify(rec.command)}`)
        if (rec.args?.length) {
          kept.push(`    args: ${JSON.stringify(rec.args)}`)
        }
        if (rec.env && Object.keys(rec.env).length) {
          kept.push('    env:')
          for (const [k, v] of Object.entries(rec.env)) {
            kept.push(`      ${k}: ${JSON.stringify(v)}`)
          }
        }
      } else {
        kept.push(`    url: ${JSON.stringify(rec.url)}`)
        if (rec.headers && Object.keys(rec.headers).length) {
          kept.push('    headers:')
          for (const [k, v] of Object.entries(rec.headers)) {
            kept.push(`      ${k}: ${JSON.stringify(v)}`)
          }
        }
      }
    }
  }
  const joined = kept.join(eol)
  return joined ? joined + eol : ''
}

function parseHermesMcpYaml(source) {
  const out = []
  const lines = String(source || '').split(/\r?\n/)
  let inBlock = false
  let cur = null
  let subMap = null
  const flush = () => {
    if (!cur) return
    if (cur.command || cur.url) {
      out.push({
        id: sanitizeMcpId(cur.id),
        name: cur.id,
        transport: cur.command ? 'stdio' : 'http',
        command: cur.command || '',
        args: cur.args || [],
        env: cur.env || {},
        url: cur.url || '',
        headers: cur.headers || {},
        enabledApps: [],
        description: '',
        tags: ['imported'],
        updatedAt: new Date().toISOString(),
      })
    }
    cur = null
    subMap = null
  }
  for (const line of lines) {
    if (/^mcp_servers:\s*(#.*)?$/.test(line)) { inBlock = true; continue }
    if (!inBlock) continue
    if (line.trim() && !/^\s+/.test(line) && !line.trim().startsWith('#')) break
    const mName = line.match(/^  ([A-Za-z0-9_.-]+):\s*$/)
    if (mName) {
      flush()
      cur = { id: mName[1], args: [], env: {}, headers: {} }
      continue
    }
    if (!cur) continue
    const mProp = line.match(/^    ([A-Za-z0-9_-]+):\s*(.*)$/)
    if (mProp) {
      subMap = null
      const k = mProp[1]
      const rawVal = mProp[2].trim()
      if ((k === 'env' || k === 'headers') && !rawVal) {
        subMap = k
        continue
      }
      if (k === 'args' && rawVal.startsWith('[')) {
        try { cur.args = JSON.parse(rawVal).map(String) } catch {}
      } else if (k === 'command' || k === 'url') {
        try { cur[k] = JSON.parse(rawVal) } catch { cur[k] = rawVal.replace(/^['"]|['"]$/g, '') }
      }
      continue
    }
    const mSub = line.match(/^      ([A-Za-z0-9_.-]+):\s*(.*)$/)
    if (mSub && subMap) {
      let val = mSub[2].trim()
      try { val = JSON.parse(val) } catch { val = val.replace(/^['"]|['"]$/g, '') }
      cur[subMap][mSub[1]] = String(val)
    }
  }
  flush()
  return out
}

export function renderMcpForFormat(format, source, desired, managedIds) {
  // 无目标 MCP 且文件中不存在任何托管条目时，逐字节保留原文件（不制造无意义的格式化或空块 Diff）
  if (!desired.length) {
    const existingIds = new Set(parseMcpFromFormat(format, source || '').map(r => r.id))
    let hasManagedToRemove = false
    for (const mid of managedIds) {
      if (existingIds.has(mid)) { hasManagedToRemove = true; break }
    }
    if (!hasManagedToRemove) return source || ''
  }
  const desiredIds = new Set(desired.map(s => s.id))
  if (format === 'json-mcp-servers' || format === 'gemini-json') {
    const doc = parseJsonSafe(source)
    const map = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {}
    for (const mid of managedIds) {
      if (!desiredIds.has(mid)) delete map[mid]
    }
    const geminiStyle = format === 'gemini-json'
    for (const rec of desired) map[rec.id] = encodeJsonMcpEntry(rec, geminiStyle)
    return JSON.stringify({ ...doc, mcpServers: map }, null, 2) + '\n'
  }
  if (format === 'opencode-json') {
    const doc = parseJsonSafe(source)
    const map = doc.mcp && typeof doc.mcp === 'object' && !Array.isArray(doc.mcp)
      ? { ...doc.mcp }
      : {}
    for (const mid of managedIds) {
      if (!desiredIds.has(mid)) delete map[mid]
    }
    for (const rec of desired) map[rec.id] = encodeOpencodeMcpEntry(rec)
    return JSON.stringify({ ...doc, mcp: map }, null, 2) + '\n'
  }
  if (format === 'codex-toml') {
    // 先无损移除所有被托管的 mcp_servers.<id> 段落，再按最新 desired 写入（100% 保留手写注释与未纳管段）
    const toRemove = Array.from(managedIds).map(id => `mcp_servers.${id}`)
    let next = removeTomlSections(source || '', toRemove)
    const sections = {}
    for (const rec of desired) {
      if (rec.transport === 'stdio') {
        sections[`mcp_servers.${rec.id}`] = {
          command: rec.command,
          ...(rec.args?.length ? { args: rec.args } : {}),
        }
        if (rec.env && Object.keys(rec.env).length) {
          sections[`mcp_servers.${rec.id}.env`] = { ...rec.env }
        }
      } else {
        sections[`mcp_servers.${rec.id}`] = { url: rec.url }
        if (rec.headers && Object.keys(rec.headers).length) {
          sections[`mcp_servers.${rec.id}.http_headers`] = { ...rec.headers }
        }
      }
    }
    if (Object.keys(sections).length) {
      next = patchTomlDocument(next, { sections })
    }
    return next
  }
  if (format === 'hermes-yaml') {
    return renderHermesMcpYaml(source || '', desired, managedIds)
  }
  throw new Error(`不支持的 MCP 配置格式: ${format}`)
}

export function parseMcpFromFormat(format, source) {
  const out = []
  const now = new Date().toISOString()

  const parseJsonEntry = (idRaw, obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    const cmd = String(obj.command || '').trim()
    const url = String(obj.url || obj.httpUrl || obj.serverUrl || '').trim()
    if (!cmd && !url) return null
    const transport = cmd
      ? 'stdio'
      : (String(obj.type || '').toLowerCase() === 'sse' ? 'sse' : 'http')
    return {
      id: sanitizeMcpId(idRaw),
      name: String(idRaw || '').trim(),
      transport,
      command: cmd,
      args: Array.isArray(obj.args) ? obj.args.map(String) : [],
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
    const doc = parseJsonSafe(source)
    if (doc.mcpServers && typeof doc.mcpServers === 'object') {
      for (const [k, v] of Object.entries(doc.mcpServers)) {
        const rec = parseJsonEntry(k, v)
        if (rec) out.push(rec)
      }
    }
  } else if (format === 'opencode-json') {
    const doc = parseJsonSafe(source)
    if (doc.mcp && typeof doc.mcp === 'object') {
      for (const [k, v] of Object.entries(doc.mcp)) {
        if (!v || typeof v !== 'object') continue
        if (v.type === 'remote' && v.url) {
          out.push({
            id: sanitizeMcpId(k),
            name: k,
            transport: 'http',
            command: '',
            args: [],
            env: {},
            url: String(v.url).trim(),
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
            command: String(v.command[0]),
            args: v.command.slice(1).map(String),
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
    const parsed = readSimpleToml(source || '')
    const ids = new Set()
    for (const secName of Object.keys(parsed.sections)) {
      const m = secName.match(/^mcp_servers\.([^.]+)$/)
      if (m) ids.add(m[1])
    }
    for (const rawId of ids) {
      const sec = parsed.sections[`mcp_servers.${rawId}`] || {}
      const env = cleanStringMap(parsed.sections[`mcp_servers.${rawId}.env`])
      const headers = cleanStringMap(parsed.sections[`mcp_servers.${rawId}.http_headers`])
      const cmd = String(sec.command || '').trim()
      const url = String(sec.url || '').trim()
      if (!cmd && !url) continue
      out.push({
        id: sanitizeMcpId(rawId),
        name: rawId,
        transport: cmd ? 'stdio' : 'http',
        command: cmd,
        args: Array.isArray(sec.args) ? sec.args.map(String) : [],
        env,
        url,
        headers,
        enabledApps: [],
        description: '',
        tags: ['imported'],
        updatedAt: now,
      })
    }
  } else if (format === 'hermes-yaml') {
    return parseHermesMcpYaml(source)
  }
  return out
}

export function planMcpSync(store, { appIds = null, extraRemovedIds = null, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const servers = store.listMcpServers()
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const managedIds = new Set(servers.map(s => s.id))
  if (Array.isArray(extraRemovedIds)) {
    for (const r of extraRemovedIds) {
      if (String(r || '').trim()) managedIds.add(String(r).trim())
    }
  }
  const filter = Array.isArray(appIds) && appIds.length ? new Set(appIds) : null
  const groups = new Map()

  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
    if (filter && !filter.has(meta.id)) continue
    const pref = prefs.get(meta.id) || null
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref })
    if (!paths.mcpFile) continue
    const enabledHere = servers.filter(s => Array.isArray(s.enabledApps) && s.enabledApps.includes(meta.id))
    if (!fs.existsSync(paths.mcpFile) && !enabledHere.length) continue

    const key = canonicalPathKey(paths.mcpFile)
    if (!groups.has(key)) {
      groups.set(key, {
        path: paths.mcpFile,
        format: meta.mcpFormat,
        appIds: [],
        desiredIds: new Set(),
      })
    }
    const g = groups.get(key)
    g.appIds.push(meta.id)
    for (const s of enabledHere) g.desiredIds.add(s.id)
  }

  const serverMap = new Map(servers.map(s => [s.id, s]))
  const planned = []
  for (const g of groups.values()) {
    let before = ''
    try { before = fs.readFileSync(g.path, 'utf8') } catch {}
    const desired = Array.from(g.desiredIds).map(id => serverMap.get(id)).filter(Boolean)
    const after = renderMcpForFormat(g.format, before, desired, managedIds)
    planned.push({
      appIds: g.appIds,
      path: g.path,
      format: g.format,
      exists: fs.existsSync(g.path),
      changed: before !== after,
      after,
      diff: unifiedDiff(path.basename(g.path), before, after),
      serverCount: desired.length,
    })
  }
  return planned
}

export function applyMcpSync(store, opts = {}) {
  const plan = planMcpSync(store, opts)
  const snapshots = []
  const filesWritten = []
  try {
    for (const item of plan) {
      if (!item.changed) continue
      const snap = captureSnapshot(store, item.appIds[0] || 'mcp', item.path, 'mcp:sync')
      snapshots.push(snap)
      writeTextAtomic(item.path, item.after, { sensitive: false })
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

  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.mcp || meta.mcpFormat === 'none') continue
    if (filter && !filter.has(meta.id)) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.mcpFile || !fs.existsSync(paths.mcpFile)) continue
    let raw = ''
    try { raw = fs.readFileSync(paths.mcpFile, 'utf8') } catch { continue }
    const found = parseMcpFromFormat(meta.mcpFormat, raw)
    if (!found.length) continue
    scannedApps.push(meta.id)
    for (const rec of found) {
      const existing = store.getMcpServer(rec.id)
      if (existing) {
        if (!existing.enabledApps.includes(meta.id)) {
          existing.enabledApps = Array.from(new Set([...existing.enabledApps, meta.id])).sort()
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
