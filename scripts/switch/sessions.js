/**
 * 跨工具统一会话浏览器与一键 Resume（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/sessions.rs` 保持一致的只读索引、
 * Resume 命令生成与严格路径白名单安全删除校验。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MAX_SCAN_JSONL_LINES = 5000
const MAX_DETAIL_SCAN_LINES = 20000
const MAX_DETAIL_MESSAGES = 200

function expandEnvDir(varName, homeDir) {
  const raw = String(process.env[varName] || '').trim()
  if (!raw) return null
  if (raw === '~') return homeDir
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homeDir, raw.slice(2))
  return raw
}

function sessionRoots(homeDir) {
  const claudeDir = expandEnvDir('CLAUDE_CONFIG_DIR', homeDir) || path.join(homeDir, '.claude')
  const codexDir = expandEnvDir('CODEX_HOME', homeDir) || path.join(homeDir, '.codex')
  const hermesDir = expandEnvDir('HERMES_HOME', homeDir) || path.join(homeDir, '.hermes')
  const kimiDir = expandEnvDir('KIMI_CODE_HOME', homeDir) || path.join(homeDir, '.kimi')
  return [
    { appId: 'claude-code', appName: 'Claude Code', kind: 'claude', root: path.join(claudeDir, 'projects'), ext: '.jsonl' },
    { appId: 'codex', appName: 'Codex / ChatGPT', kind: 'codex', root: path.join(codexDir, 'sessions'), ext: '.jsonl' },
    { appId: 'gemini-cli', appName: 'Gemini CLI', kind: 'gemini', root: path.join(homeDir, '.gemini', 'tmp'), ext: '.json' },
    { appId: 'opencode', appName: 'OpenCode', kind: 'opencode-json', root: path.join(homeDir, '.local', 'share', 'opencode', 'storage', 'session'), ext: '.json' },
    { appId: 'opencode', appName: 'OpenCode', kind: 'opencode-json', root: path.join(homeDir, '.openclaw', 'clawpanel', 'opencode', 'home', 'data', 'opencode', 'storage', 'session'), ext: '.json' },
    { appId: 'hermes', appName: 'Hermes Agent', kind: 'hermes-jsonl', root: path.join(hermesDir, 'sessions'), ext: '.jsonl' },
    { appId: 'pi', appName: 'Pi', kind: 'pi', root: path.join(homeDir, '.pi', 'agent', 'sessions'), ext: '.jsonl' },
    { appId: 'pi', appName: 'Pi', kind: 'pi', root: path.join(homeDir, '.openclaw', 'clawpanel', 'pi', 'home', 'agent', 'sessions'), ext: '.jsonl' },
    { appId: 'oh-my-pi', appName: 'Oh My Pi', kind: 'oh-my-pi', root: path.join(homeDir, '.omp', 'agent', 'sessions'), ext: '.jsonl' },
    { appId: 'qwen-code', appName: 'Qwen Code', kind: 'qwen-jsonl', root: path.join(homeDir, '.qwen', 'projects'), ext: '.jsonl' },
    { appId: 'qwen-code', appName: 'Qwen Code', kind: 'qwen-gemini', root: path.join(homeDir, '.qwen', 'tmp'), ext: '.json' },
    { appId: 'kimi-code', appName: 'Kimi Code', kind: 'kimi', root: path.join(kimiDir, 'sessions'), ext: '.jsonl' },
    { appId: 'kimi-code', appName: 'Kimi Code', kind: 'kimi', root: path.join(homeDir, '.kimi-code', 'sessions'), ext: '.jsonl' },
    { appId: 'openclaw', appName: 'OpenClaw', kind: 'openclaw-agents', root: path.join(homeDir, '.openclaw', 'agents'), ext: '.jsonl' },
    { appId: 'openclaw', appName: 'OpenClaw', kind: 'openclaw', root: path.join(homeDir, '.openclaw', 'sessions'), ext: '.jsonl' },
  ]
}

function sqliteSessionDbs(homeDir) {
  const hermesDir = expandEnvDir('HERMES_HOME', homeDir) || path.join(homeDir, '.hermes')
  return [
    { appId: 'opencode', appName: 'OpenCode', dbPath: path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db') },
    { appId: 'opencode', appName: 'OpenCode', dbPath: path.join(homeDir, '.openclaw', 'clawpanel', 'opencode', 'home', 'data', 'opencode', 'opencode.db') },
    { appId: 'hermes', appName: 'Hermes Agent', dbPath: path.join(hermesDir, 'state.db') },
  ]
}

function projectLabelFromCwd(cwd, fallback) {
  const clean = String(cwd || '').trim()
  if (clean) return path.basename(clean) || clean
  return fallback || ''
}

function resumeCmdFor(appId, sessionId, filePath) {
  switch (appId) {
    case 'claude-code': return `claude --resume ${sessionId}`
    case 'codex': return `codex resume ${sessionId}`
    case 'gemini-cli': return `gemini --resume ${sessionId}`
    case 'opencode': return `opencode -s ${sessionId}`
    case 'hermes': return `hermes --resume ${sessionId}`
    case 'pi': return `pi --session ${JSON.stringify(filePath)}`
    case 'oh-my-pi': return `omp --session ${JSON.stringify(filePath)}`
    case 'qwen-code': return `qwen --resume ${sessionId}`
    case 'kimi-code': return `kimi --session ${sessionId}`
    case 'openclaw': return 'openclaw'
    default: return `${appId} --resume ${sessionId}`
  }
}

function collectFiles(dir, ext, maxDepth, out) {
  if (maxDepth <= 0 || !fs.existsSync(dir)) return
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectFiles(full, ext, maxDepth - 1, out)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) {
      try {
        const st = fs.statSync(full)
        out.push({ filePath: full, mtimeMs: Math.round(st.mtimeMs), bytes: st.size })
      } catch {}
    }
  }
}

function extractText(val) {
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val)) {
    return val
      .map(b => (typeof b?.text === 'string'
        ? b.text
        : (typeof b?.content === 'string'
          ? b.content
          : (typeof b?.input_text === 'string'
            ? b.input_text
            : (typeof b?.output_text === 'string' ? b.output_text : '')))))
      .filter(Boolean)
      .join(' ')
      .trim()
  }
  return ''
}

function extractJsonlRoleAndText(v) {
  const topType = String(v?.type || '')
  if (topType === 'event_msg') {
    const evType = String(v?.payload?.type || '')
    const msg = extractText(v?.payload?.message)
    if (msg) {
      if (evType === 'user_message') return { role: 'user', text: msg }
      if (evType === 'agent_message') return { role: 'assistant', text: msg }
    }
    return null
  }
  if (topType === 'response_item') {
    const pRole = String(v?.payload?.role || '')
    if (pRole === 'user' || pRole === 'assistant') {
      const txt = extractText(v?.payload?.content)
      if (txt) return { role: pRole, text: txt }
    }
    return null
  }
  if (topType === 'TurnBegin') {
    const txt = extractText(v?.payload?.user_input ?? v?.message?.content)
    if (txt) return { role: 'user', text: txt }
  }
  const role = String(v?.message?.role || v?.payload?.role || v?.role || v?.type || '')
  if (role !== 'user' && role !== 'assistant') return null
  const text = extractText(v?.message?.content ?? v?.payload?.content ?? v?.content ?? v?.text)
  return text ? { role, text } : null
}

const BOILERPLATE_TAG_PATTERNS = [
  'INSTRUCTIONS',
  'environment_context',
  'external_automation_run',
  'system-reminder',
  'user_instructions',
  'permissions instructions',
  'collaboration_mode',
  'git-context',
  'system',
  'turn_aborted',
  'local-command-caveat',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
]
  .map(tag => ({
    closed: new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, 'gi'),
    unclosed: new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*$`, 'gi'),
  }))

const BOILERPLATE_PREFIXES = [
  'you are codex',
  'you are claude',
  'this session is being continued from a previous conversation',
  'caveat: the messages below were generated by the user while running local commands',
]

/** 剥离 Codex/Claude/Kimi 注入的规则、上下文与自动化包装标签，提取首条真实人类消息并规整至 80 字符 */
export function extractCleanSessionTitle(rawText) {
  let text = String(rawText || '').trim()
  if (!text) return ''
  for (const { closed, unclosed } of BOILERPLATE_TAG_PATTERNS) {
    text = text.replace(closed, ' ')
    text = text.replace(unclosed, ' ')
  }
  text = text.replace(/^#+\s*AGENTS\.md\b[^\r\n]*/gim, ' ')
  text = text.trim()
  if (!text) return ''
  const lower = text.toLowerCase()
  if (BOILERPLATE_PREFIXES.some(prefix => lower.startsWith(prefix))) {
    return ''
  }
  const normalized = text.replace(/\s+/g, ' ').replace(/^#+\s*/, '').trim()
  if (!normalized) return ''
  return Array.from(normalized).slice(0, 80).join('')
}

function extractAutomationFallbackTitle(rawText) {
  const m = String(rawText || '').match(/<external_automation_run[^>]*>[\s\S]*?Automation:\s*([^\r\n<]+)/i)
  if (!m || !m[1]) return ''
  const name = m[1].trim()
  if (!name) return ''
  return Array.from(`[自动化] ${name}`).slice(0, 80).join('')
}

function summarizeJsonl(appId, appName, filePath, mtimeMs, bytes) {
  let raw = ''
  try { raw = fs.readFileSync(filePath, 'utf8') } catch { return null }
  const stem = path.basename(filePath, path.extname(filePath))
  const rawParent = path.basename(path.dirname(filePath))
  const dirFallback = appId === 'openclaw' && rawParent === 'sessions'
    ? (() => {
      const grandParent = path.basename(path.dirname(path.dirname(filePath)))
      return grandParent && grandParent !== '.openclaw' ? grandParent : 'openclaw'
    })()
    : rawParent
  let sessionId = appId === 'kimi-code' ? dirFallback : stem
  let cwd = ''
  let title = ''
  let automationTitle = ''
  let msgCount = 0
  const lines = raw.split(/\r?\n/).slice(0, MAX_SCAN_JSONL_LINES)
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    let v
    try { v = JSON.parse(t) } catch { continue }
    const sid = v.sessionId || (v.type === 'session' ? v.id : '') || (v.type === 'session_meta' ? v.payload?.id : '')
    if (typeof sid === 'string' && sid) sessionId = sid
    if (!cwd) {
      const dir = String(v.cwd || v.payload?.cwd || v.workingDirectory || v.directory || '').trim()
      if (dir) cwd = dir
    }
    const parsedMsg = extractJsonlRoleAndText(v)
    if (parsedMsg) {
      msgCount++
      if (!title && parsedMsg.role === 'user') {
        const cleaned = extractCleanSessionTitle(parsedMsg.text)
        if (cleaned) title = cleaned
        else if (!automationTitle) automationTitle = extractAutomationFallbackTitle(parsedMsg.text)
      }
    }
  }
  return {
    id: sessionId,
    appId,
    appName,
    project: projectLabelFromCwd(cwd, dirFallback),
    cwd,
    title: title || automationTitle || stem,
    messageCount: msgCount,
    updatedAt: new Date(mtimeMs).toISOString(),
    updatedMs: mtimeMs,
    filePath,
    resumeCmd: resumeCmdFor(appId, sessionId, filePath),
    bytes,
  }
}

function summarizeChatJson(appId, appName, filePath, mtimeMs, bytes) {
  let v
  try { v = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
  const stem = path.basename(filePath, path.extname(filePath))
  const sessionId = String(v?.sessionId || v?.id || stem)
  const cwd = String(v?.cwd || v?.workingDirectory || v?.workspacePath || v?.directory || '').trim()
  const fallbackProj = path.basename(path.dirname(path.dirname(filePath)))
  const msgs = Array.isArray(v?.messages) ? v.messages : []
  let title = ''
  for (const m of msgs) {
    if ((m?.type || m?.role) !== 'user') continue
    const cleaned = extractCleanSessionTitle(extractText(m?.content))
    if (cleaned) {
      title = cleaned
      break
    }
  }
  if (!title) title = extractCleanSessionTitle(v?.title) || stem
  return {
    id: sessionId,
    appId,
    appName,
    project: projectLabelFromCwd(cwd, fallbackProj),
    cwd,
    title,
    messageCount: msgs.length,
    updatedAt: new Date(mtimeMs).toISOString(),
    updatedMs: mtimeMs,
    filePath,
    resumeCmd: resumeCmdFor(appId, sessionId, filePath),
    bytes,
  }
}

function summarizeOpenCodeJson(filePath, mtimeMs, bytes) {
  let v
  try { v = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
  const stem = path.basename(filePath, path.extname(filePath))
  const sessionId = String(v?.id || stem)
  const cwd = String(v?.directory || v?.cwd || '').trim()
  const title = String(v?.title || sessionId).slice(0, 120)
  const updatedMs = Number(v?.time?.updated) || mtimeMs
  return {
    id: sessionId,
    appId: 'opencode',
    appName: 'OpenCode',
    project: projectLabelFromCwd(cwd, 'opencode'),
    cwd,
    title,
    messageCount: 0,
    updatedAt: new Date(updatedMs).toISOString(),
    updatedMs,
    filePath,
    resumeCmd: `opencode -s ${sessionId}`,
    bytes,
  }
}

function querySqliteSessions(appId, appName, dbPath, out) {
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return
  }
  try {
    if (appId === 'opencode') {
      const rows = db.prepare("SELECT id, COALESCE(title, ''), COALESCE(directory, ''), COALESCE(time_updated, 0) FROM session ORDER BY time_updated DESC LIMIT 200").all()
      for (const r of rows) {
        const vals = Object.values(r)
        const id = String(vals[0] || '')
        const rawTitle = String(vals[1] || '')
        const cwd = String(vals[2] || '').trim()
        const updatedMs = Math.max(0, Number(vals[3]) || 0)
        if (!id) continue
        out.push({
          id,
          appId,
          appName,
          project: projectLabelFromCwd(cwd, 'opencode'),
          cwd,
          title: (rawTitle || id).slice(0, 120),
          messageCount: 0,
          updatedAt: new Date(updatedMs).toISOString(),
          updatedMs,
          filePath: `sqlite://${dbPath}#${id}`,
          resumeCmd: `opencode -s ${id}`,
          bytes: 0,
        })
      }
    } else if (appId === 'hermes') {
      const rows = db.prepare("SELECT id, COALESCE(title, ''), COALESCE(started_at, 0), COALESCE(message_count, 0) FROM sessions ORDER BY started_at DESC LIMIT 200").all()
      for (const r of rows) {
        const vals = Object.values(r)
        const id = String(vals[0] || '')
        const rawTitle = String(vals[1] || '')
        const ts = Math.max(0, Number(vals[2]) || 0)
        const updatedMs = ts > 1e12 ? Math.round(ts) : Math.round(ts * 1000)
        const msgCount = Math.max(0, Number(vals[3]) || 0)
        if (!id) continue
        out.push({
          id,
          appId,
          appName,
          project: 'hermes',
          cwd: '',
          title: (rawTitle || id).slice(0, 120),
          messageCount: msgCount,
          updatedAt: new Date(updatedMs).toISOString(),
          updatedMs,
          filePath: `sqlite://${dbPath}#${id}`,
          resumeCmd: `hermes --resume ${id}`,
          bytes: 0,
        })
      }
    }
  } catch {
  } finally {
    try { db.close() } catch {}
  }
}

export function listSessions({ homeDir = os.homedir(), appId = '', query = '', limit = 60 } = {}) {
  const filter = String(appId || '').trim()
  const candidates = []
  const visitedRoots = new Set()

  for (const item of sessionRoots(homeDir)) {
    if (filter && filter !== item.appId && !(filter === 'chatgpt' && item.appId === 'codex')) continue
    if (!fs.existsSync(item.root)) continue
    let realRoot = item.root
    try { realRoot = fs.realpathSync(item.root) } catch {}
    if (visitedRoots.has(realRoot)) continue
    visitedRoots.add(realRoot)

    const files = []
    collectFiles(item.root, item.ext, 5, files)
    for (const f of files) {
      if ((item.kind === 'gemini' || item.kind === 'qwen-gemini') && path.basename(path.dirname(f.filePath)) !== 'chats') continue
      if (item.kind === 'openclaw-agents' && path.basename(path.dirname(f.filePath)) !== 'sessions') continue
      if (item.kind === 'kimi') {
        const fname = path.basename(f.filePath)
        if (fname !== 'wire.jsonl' && fname !== 'context.jsonl') continue
        if (fname === 'context.jsonl' && fs.existsSync(path.join(path.dirname(f.filePath), 'wire.jsonl'))) continue
      }
      candidates.push({ ...item, ...f })
    }
  }

  const dbItems = []
  const visitedDbs = new Set()
  for (const dbInfo of sqliteSessionDbs(homeDir)) {
    if (filter && filter !== dbInfo.appId) continue
    if (!fs.existsSync(dbInfo.dbPath)) continue
    let realDb = dbInfo.dbPath
    try { realDb = fs.realpathSync(dbInfo.dbPath) } catch {}
    if (visitedDbs.has(realDb)) continue
    visitedDbs.add(realDb)
    querySqliteSessions(dbInfo.appId, dbInfo.appName, dbInfo.dbPath, dbItems)
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const cap = Math.min(200, Math.max(1, Number(limit) || 60))
  const q = String(query || '').trim().toLowerCase()

  // 先做搜索过滤再截断，不预裁 candidates
  const sessions = []
  const seenIds = new Set()
  for (const c of candidates) {
    let summary = null
    if (c.kind === 'gemini' || c.kind === 'qwen-gemini') {
      summary = summarizeChatJson(c.appId, c.appName, c.filePath, c.mtimeMs, c.bytes)
    } else if (c.kind === 'opencode-json') {
      summary = summarizeOpenCodeJson(c.filePath, c.mtimeMs, c.bytes)
    } else {
      summary = summarizeJsonl(c.appId, c.appName, c.filePath, c.mtimeMs, c.bytes)
    }
    if (!summary) continue
    if (q) {
      const hay = `${summary.title} ${summary.project} ${summary.cwd} ${summary.id} ${summary.appName}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    seenIds.add(`${summary.appId}:${summary.id}`)
    sessions.push(summary)
    if (sessions.length >= cap && dbItems.length === 0) break
  }

  for (const s of dbItems) {
    const key = `${s.appId}:${s.id}`
    if (seenIds.has(key)) continue
    seenIds.add(key)
    if (q) {
      const hay = `${s.title} ${s.project} ${s.cwd} ${s.id} ${s.appName}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    sessions.push(s)
  }

  sessions.sort((a, b) => b.updatedMs - a.updatedMs)
  if (sessions.length > cap) sessions.length = cap
  return { sessions, count: sessions.length }
}

function validateSessionFile(homeDir, filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('会话文件不存在或无法访问')
  const real = fs.realpathSync(filePath)
  const ext = path.extname(real).toLowerCase()
  if (ext !== '.jsonl' && ext !== '.json') {
    throw new Error('安全限制：仅允许访问 .jsonl / .json 会话文件')
  }
  const ok = sessionRoots(homeDir)
    .filter(r => fs.existsSync(r.root))
    .some(r => {
      const realRoot = fs.realpathSync(r.root)
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return false
      if (r.ext && ext !== r.ext) return false
      if (r.kind === 'openclaw-agents' && path.basename(path.dirname(real)) !== 'sessions') return false
      return true
    })
  if (!ok) throw new Error('安全限制：目标路径不在受支持的 CLI 会话目录内')
  return real
}

function readSqliteSessionDetail(homeDir, uri) {
  const rest = String(uri || '').slice('sqlite://'.length)
  const hashIdx = rest.lastIndexOf('#')
  if (hashIdx <= 0) throw new Error('无效的 SQLite 会话标识')
  const dbRaw = rest.slice(0, hashIdx)
  const sid = rest.slice(hashIdx + 1)
  if (!fs.existsSync(dbRaw)) throw new Error('会话数据库不存在')
  const realDb = fs.realpathSync(dbRaw)
  const dbEntry = sqliteSessionDbs(homeDir)
    .filter(d => fs.existsSync(d.dbPath))
    .find(d => fs.realpathSync(d.dbPath) === realDb)
  if (!dbEntry) throw new Error('安全限制：SQLite 数据库不在受支持的会话白名单内')

  const db = new DatabaseSync(realDb, { readOnly: true })
  const messages = []
  try {
    if (dbEntry.appId === 'hermes') {
      const rows = db.prepare("SELECT COALESCE(role, 'message') as r, COALESCE(content, '') as c FROM messages WHERE session_id = ? ORDER BY rowid ASC LIMIT 200").all(sid)
      for (const row of rows) {
        const text = String(row.c || '').trim()
        if (text) messages.push({ role: String(row.r || 'message'), text: text.slice(0, 1500) })
      }
    } else if (dbEntry.appId === 'opencode') {
      const rows = db.prepare("SELECT COALESCE(data, '') as d FROM message WHERE session_id = ? ORDER BY time_created ASC LIMIT 200").all(sid)
      for (const row of rows) {
        try {
          const v = JSON.parse(String(row.d || '{}'))
          const text = extractText(v?.content ?? v?.text)
          if (text) messages.push({ role: String(v?.role || 'message'), text: text.slice(0, 1500) })
        } catch {}
      }
    }
  } finally {
    try { db.close() } catch {}
  }
  return { filePath: uri, messages }
}

export function readSessionDetail({ homeDir = os.homedir(), filePath } = {}) {
  if (String(filePath || '').startsWith('sqlite://')) {
    return readSqliteSessionDetail(homeDir, filePath)
  }
  const real = validateSessionFile(homeDir, filePath)
  const messages = []
  if (real.toLowerCase().endsWith('.json')) {
    const v = JSON.parse(fs.readFileSync(real, 'utf8'))
    const arr = Array.isArray(v?.messages) ? v.messages : []
    const slice = arr.length > MAX_DETAIL_MESSAGES ? arr.slice(arr.length - MAX_DETAIL_MESSAGES) : arr
    for (const m of slice) {
      const text = extractText(m?.content)
      if (text) messages.push({ role: m?.type || m?.role || 'message', text: text.slice(0, 1500) })
    }
  } else {
    const lines = fs.readFileSync(real, 'utf8').split(/\r?\n/).slice(0, MAX_DETAIL_SCAN_LINES)
    for (const line of lines) {
      let v
      try { v = JSON.parse(line.trim()) } catch { continue }
      const parsedMsg = extractJsonlRoleAndText(v)
      if (parsedMsg) {
        messages.push({ role: parsedMsg.role, text: parsedMsg.text.slice(0, 1500) })
      }
    }
  }
  const outMessages = messages.length > MAX_DETAIL_MESSAGES
    ? messages.slice(messages.length - MAX_DETAIL_MESSAGES)
    : messages
  return { filePath: real, messages: outMessages }
}

export function deleteSession({ homeDir = os.homedir(), filePath } = {}) {
  const s = String(filePath || '')
  if (s.startsWith('sqlite://') || s.toLowerCase().endsWith('.db')) {
    throw new Error('安全限制：SQLite 数据库托管的会话请在对应 CLI 内清理，不支持直接删除库文件')
  }
  const real = validateSessionFile(homeDir, filePath)
  fs.unlinkSync(real)
  return { ok: true, deleted: true }
}
