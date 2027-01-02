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
const MAX_JSONL_LINE_BYTES = 256 * 1024
const MAX_SCAN_JSONL_BYTES = 16 * 1024 * 1024
const MAX_SCAN_EARLY_BYTES = 4 * 1024 * 1024
const MAX_DETAIL_SCAN_LINES = 20000
const MAX_DETAIL_SCAN_BYTES = 64 * 1024 * 1024
const MAX_DETAIL_MESSAGES = 200
const MAX_JSON_SESSION_BYTES = 32 * 1024 * 1024
const STREAM_CHUNK_BYTES = 64 * 1024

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

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

/** 按 Unicode 码点安全截断字符串，避免切碎 Emoji UTF-16 代理对 */
function truncateChars(raw, maxChars) {
  const s = String(raw || '')
  if (s.length <= maxChars) return s
  let out = ''
  let count = 0
  for (const cp of s) {
    if (count >= maxChars) break
    out += cp
    count++
  }
  return out
}

function isValidSessionId(id) {
  return typeof id === 'string' && SESSION_ID_RE.test(id)
}

/** 平台安全路径引号转义：POSIX 单引号包裹；Windows 拦截注入元字符后双引号包裹 */
function quoteSessionPathForShell(filePath) {
  const raw = String(filePath || '')
  if (!raw || /[\0\r\n]/.test(raw)) return ''
  if (process.platform === 'win32') {
    if (/["'$`%&|;<>^]/.test(raw)) return ''
    return `"${raw}"`
  }
  return `'${raw.replace(/'/g, "'\\''")}'`
}

function resumeCmdFor(appId, sessionId, filePath) {
  if (appId === 'openclaw') return 'openclaw'
  if (appId === 'pi' || appId === 'oh-my-pi') {
    const bin = appId === 'pi' ? 'pi' : 'omp'
    const quoted = quoteSessionPathForShell(filePath)
    return quoted ? `${bin} --session ${quoted}` : ''
  }
  const cleanId = String(sessionId || '').trim()
  if (!isValidSessionId(cleanId)) return ''
  switch (appId) {
    case 'claude-code': return `claude --resume ${cleanId}`
    case 'codex': return `codex resume ${cleanId}`
    case 'gemini-cli': return `gemini --resume ${cleanId}`
    case 'opencode': return `opencode -s ${cleanId}`
    case 'hermes': return `hermes --resume ${cleanId}`
    case 'qwen-code': return `qwen --resume ${cleanId}`
    case 'kimi-code': return `kimi --session ${cleanId}`
    default: return `${appId} --resume ${cleanId}`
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
  if (val && typeof val === 'object') {
    return extractText(val.text ?? val.content ?? val.input_text ?? val.output_text ?? '')
  }
  return ''
}

function extractJsonlRoleAndText(v) {
  const topType = String(v?.type || '')
  if (topType === 'event_msg') {
    const evType = String(v?.payload?.type || '')
    const msg = extractText(v?.payload?.message)
    if (msg) {
      if (evType === 'user_message') return { kind: 'event_msg', role: 'user', text: msg }
      if (evType === 'agent_message') return { kind: 'event_msg', role: 'assistant', text: msg }
    }
    return null
  }
  if (topType === 'response_item') {
    const pRole = String(v?.payload?.role || '')
    if (pRole === 'user' || pRole === 'assistant') {
      const txt = extractText(v?.payload?.content)
      if (txt) return { kind: 'response_item', role: pRole, text: txt }
    }
    return null
  }

  // Kimi wire.jsonl（兼容顶层 type 与 message.type 两种信封）
  const wireType = topType || String(v?.message?.type || '')
  const wirePayload = topType ? v?.payload : v?.message?.payload
  if (wireType === 'TurnBegin') {
    const txt = extractText(wirePayload?.user_input ?? v?.payload?.user_input ?? v?.message?.content)
    if (txt) return { kind: 'standard', role: 'user', text: txt }
    return null
  }
  if (wireType === 'ContentPart') {
    const partType = String(wirePayload?.type || '')
    if (partType === 'think' || partType === 'thinking' || partType === 'reasoning' || partType === 'tool_call') {
      return null
    }
    const txt = extractText(wirePayload?.text ?? wirePayload?.content ?? wirePayload)
    if (txt) return { kind: 'kimi_content_part', role: 'assistant', text: txt }
    return null
  }

  const role = String(v?.message?.role || v?.payload?.role || v?.role || v?.type || '')
  if (role !== 'user' && role !== 'assistant') return null
  const text = extractText(v?.message?.content ?? v?.payload?.content ?? v?.content ?? v?.text)
  return text ? { kind: 'standard', role, text } : null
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

/** 基于 64KB Buffer 流式前向扫行，单行超过 256KB 直接丢弃跳过，彻底杜绝 V8 OOM */
function forEachJsonlLineHead(filePath, { maxLines = MAX_SCAN_JSONL_LINES, maxBytes = MAX_SCAN_JSONL_BYTES }, onLine) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
  } catch {
    return false
  }
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
  let pendingChunks = []
  let pendingLen = 0
  let oversized = false
  let linesRead = 0
  let bytesRead = 0
  let stopEarly = false

  const emitLine = buf => {
    linesRead++
    const lineStr = buf.toString('utf8')
    if (onLine(lineStr, bytesRead) === false) stopEarly = true
  }

  try {
    while (!stopEarly && linesRead < maxLines && bytesRead < maxBytes) {
      const n = fs.readSync(fd, chunk, 0, STREAM_CHUNK_BYTES, null)
      if (n <= 0) break
      bytesRead += n
      let start = 0
      while (start < n) {
        const nl = chunk.indexOf(0x0a, start)
        if (nl >= 0 && nl < n) {
          const segLen = nl - start
          if (!oversized) {
            if (pendingLen + segLen <= MAX_JSONL_LINE_BYTES) {
              const seg = chunk.subarray(start, nl)
              const full = pendingChunks.length
                ? Buffer.concat([...pendingChunks, seg], pendingLen + segLen)
                : seg
              emitLine(full)
            } else {
              linesRead++
            }
          } else {
            linesRead++
          }
          pendingChunks = []
          pendingLen = 0
          oversized = false
          start = nl + 1
          if (stopEarly || linesRead >= maxLines) break
        } else {
          const remLen = n - start
          if (!oversized) {
            if (pendingLen + remLen > MAX_JSONL_LINE_BYTES) {
              pendingChunks = []
              pendingLen = 0
              oversized = true
            } else {
              pendingChunks.push(Buffer.from(chunk.subarray(start, n)))
              pendingLen += remLen
            }
          }
          break
        }
      }
    }
    if (!stopEarly && linesRead < maxLines && !oversized && pendingLen > 0) {
      const full = pendingChunks.length === 1
        ? pendingChunks[0]
        : Buffer.concat(pendingChunks, pendingLen)
      emitLine(full)
    }
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
  return true
}

function summarizeJsonl(appId, appName, filePath, mtimeMs, bytes) {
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
  let responseItemCount = 0
  let eventMsgCount = 0
  let otherCount = 0
  let prevWasKimiContent = false

  const opened = forEachJsonlLineHead(filePath, {
    maxLines: MAX_SCAN_JSONL_LINES,
    maxBytes: MAX_SCAN_JSONL_BYTES,
  }, (line, totalBytesRead) => {
    const t = line.trim()
    if (t) {
      let v
      try { v = JSON.parse(t) } catch { v = null }
      if (v) {
        const sid = v.sessionId || (v.type === 'session' ? v.id : '') || (v.type === 'session_meta' ? v.payload?.id : '')
        if (typeof sid === 'string' && sid) sessionId = sid
        if (!cwd) {
          const dir = String(v.cwd || v.payload?.cwd || v.workingDirectory || v.directory || '').trim()
          if (dir) cwd = dir
        }
        const parsedMsg = extractJsonlRoleAndText(v)
        if (parsedMsg) {
          if (parsedMsg.kind === 'response_item') {
            responseItemCount++
            prevWasKimiContent = false
          } else if (parsedMsg.kind === 'event_msg') {
            eventMsgCount++
            prevWasKimiContent = false
          } else if (parsedMsg.kind === 'kimi_content_part') {
            if (!prevWasKimiContent) {
              otherCount++
              prevWasKimiContent = true
            }
          } else {
            otherCount++
            prevWasKimiContent = false
          }
          if (!title && parsedMsg.role === 'user') {
            const cleaned = extractCleanSessionTitle(parsedMsg.text)
            if (cleaned) title = cleaned
            else if (!automationTitle) automationTitle = extractAutomationFallbackTitle(parsedMsg.text)
          }
        }
      }
    }
    if (totalBytesRead >= MAX_SCAN_EARLY_BYTES && title && cwd) return false
    return true
  })
  if (!opened) return null

  const msgCount = responseItemCount > 0 ? (responseItemCount + otherCount) : (eventMsgCount + otherCount)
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
  const stem = path.basename(filePath, path.extname(filePath))
  const fallbackProj = path.basename(path.dirname(path.dirname(filePath)))
  if (bytes > MAX_JSON_SESSION_BYTES) {
    return {
      id: stem,
      appId,
      appName,
      project: projectLabelFromCwd('', fallbackProj),
      cwd: '',
      title: stem,
      messageCount: 0,
      updatedAt: new Date(mtimeMs).toISOString(),
      updatedMs: mtimeMs,
      filePath,
      resumeCmd: resumeCmdFor(appId, stem, filePath),
      bytes,
    }
  }
  let v
  try { v = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
  const sessionId = String(v?.sessionId || v?.id || stem)
  const cwd = String(v?.cwd || v?.workingDirectory || v?.workspacePath || v?.directory || '').trim()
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
  if (bytes > MAX_JSON_SESSION_BYTES) return null
  let v
  try { v = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
  const stem = path.basename(filePath, path.extname(filePath))
  const sessionId = String(v?.id || stem)
  const cwd = String(v?.directory || v?.cwd || '').trim()
  const title = truncateChars(v?.title || sessionId, 120)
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
    resumeCmd: resumeCmdFor('opencode', sessionId, filePath),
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
      let rows
      try {
        rows = db.prepare(
          "SELECT s.id, COALESCE(s.title, ''), COALESCE(s.directory, ''), COALESCE(s.time_updated, 0), (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) FROM session s ORDER BY s.time_updated DESC LIMIT 200"
        ).all()
      } catch {
        rows = db.prepare(
          "SELECT id, COALESCE(title, ''), COALESCE(directory, ''), COALESCE(time_updated, 0) FROM session ORDER BY time_updated DESC LIMIT 200"
        ).all()
      }
      for (const r of rows) {
        const vals = Object.values(r)
        const id = String(vals[0] || '')
        const rawTitle = String(vals[1] || '')
        const cwd = String(vals[2] || '').trim()
        const updatedMs = Math.max(0, Number(vals[3]) || 0)
        const msgCount = Math.max(0, Number(vals[4]) || 0)
        if (!id) continue
        out.push({
          id,
          appId,
          appName,
          project: projectLabelFromCwd(cwd, 'opencode'),
          cwd,
          title: truncateChars(rawTitle || id, 120),
          messageCount: msgCount,
          updatedAt: new Date(updatedMs).toISOString(),
          updatedMs,
          filePath: `sqlite://${dbPath}#${id}`,
          resumeCmd: resumeCmdFor(appId, id, dbPath),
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
          title: truncateChars(rawTitle || id, 120),
          messageCount: msgCount,
          updatedAt: new Date(updatedMs).toISOString(),
          updatedMs,
          filePath: `sqlite://${dbPath}#${id}`,
          resumeCmd: resumeCmdFor(appId, id, dbPath),
          bytes: 0,
        })
      }
    }
  } catch {
  } finally {
    try { db.close() } catch {}
  }
}

export function listSessions({ homeDir = os.homedir(), appId = '', appFilter = '', query = '', limit = 60 } = {}) {
  const filter = String(appId || appFilter || '').trim()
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

  // 先合并 SQLite 会话（避免 OpenCode 元数据空壳文件遮蔽真正含消息的 opencode.db），再按 mtime 降序扫描并安全早退
  const sessions = []
  const seenIds = new Set()
  const topUpdated = []
  const recordTopMs = ms => {
    if (topUpdated.length < cap) {
      topUpdated.push(ms)
      if (topUpdated.length === cap) topUpdated.sort((a, b) => a - b)
    } else if (ms > topUpdated[0]) {
      topUpdated[0] = ms
      topUpdated.sort((a, b) => a - b)
    }
  }

  for (const s of dbItems) {
    const key = `${s.appId}:${s.id}`
    if (seenIds.has(key)) continue
    seenIds.add(key)
    if (q) {
      const hay = `${s.title} ${s.project} ${s.cwd} ${s.id} ${s.appName}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    recordTopMs(s.updatedMs)
    sessions.push(s)
  }

  let remOpencodeJson = candidates.filter(c => c.kind === 'opencode-json').length
  for (const c of candidates) {
    if (c.kind === 'opencode-json') {
      remOpencodeJson--
    } else if (sessions.length >= cap && remOpencodeJson === 0 && c.mtimeMs < topUpdated[0]) {
      break
    }

    let summary = null
    if (c.kind === 'gemini' || c.kind === 'qwen-gemini') {
      summary = summarizeChatJson(c.appId, c.appName, c.filePath, c.mtimeMs, c.bytes)
    } else if (c.kind === 'opencode-json') {
      summary = summarizeOpenCodeJson(c.filePath, c.mtimeMs, c.bytes)
    } else {
      summary = summarizeJsonl(c.appId, c.appName, c.filePath, c.mtimeMs, c.bytes)
    }
    if (!summary) continue
    const key = `${summary.appId}:${summary.id}`
    if (seenIds.has(key)) continue
    seenIds.add(key)
    if (q) {
      const hay = `${summary.title} ${summary.project} ${summary.cwd} ${summary.id} ${summary.appName}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    recordTopMs(summary.updatedMs)
    sessions.push(summary)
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
      if ((r.kind === 'gemini' || r.kind === 'qwen-gemini') && path.basename(path.dirname(real)) !== 'chats') return false
      if (r.kind === 'kimi') {
        const fname = path.basename(real)
        if (fname !== 'wire.jsonl' && fname !== 'context.jsonl') return false
      }
      if (r.kind === 'openclaw-agents' && path.basename(path.dirname(real)) !== 'sessions') return false
      return true
    })
  if (!ok) throw new Error('安全限制：目标路径不在受支持的 CLI 会话目录内')
  return real
}

function readOpenCodeSqliteMessages(db, sid) {
  const messages = []
  let rows = []
  try {
    rows = db.prepare("SELECT id, COALESCE(data, '') as d FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 200").all(sid)
  } catch {
    rows = db.prepare("SELECT '' as id, COALESCE(data, '') as d FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 200").all(sid)
  }
  rows.reverse()
  for (const row of rows) {
    try {
      const v = JSON.parse(String(row.d || '{}'))
      let text = extractText(v?.content ?? v?.text)
      if (!text && row.id) {
        try {
          const partRows = db.prepare("SELECT COALESCE(data, '') as pd FROM part WHERE message_id = ? ORDER BY time_created ASC").all(String(row.id))
          const parts = []
          for (const pr of partRows) {
            try {
              const pv = JSON.parse(String(pr.pd || '{}'))
              if (!pv.type || pv.type === 'text') {
                const pt = extractText(pv.text ?? pv.content)
                if (pt) parts.push(pt)
              }
            } catch {}
          }
          text = parts.join(' ').trim()
        } catch {}
      }
      if (text) messages.push({ role: String(v?.role || 'message'), text: truncateChars(text, 1500) })
    } catch {}
  }
  return messages
}

function readSqliteSessionDetail(homeDir, uri) {
  const rest = String(uri || '').slice('sqlite://'.length)
  const hashIdx = rest.lastIndexOf('#')
  if (hashIdx <= 0) throw new Error('无效的 SQLite 会话标识')
  const dbRaw = rest.slice(0, hashIdx)
  const sid = rest.slice(hashIdx + 1)
  if (!fs.existsSync(dbRaw)) throw new Error('会话数据库不存在')
  const realDb = fs.realpathSync(dbRaw)
  const dbEntry = sqliteSessionDbs(home_dirOrFallback(homeDir))
    .filter(d => fs.existsSync(d.dbPath))
    .find(d => fs.realpathSync(d.dbPath) === realDb)
  if (!dbEntry) throw new Error('安全限制：SQLite 数据库不在受支持的会话白名单内')

  const db = new DatabaseSync(realDb, { readOnly: true })
  let messages = []
  try {
    if (dbEntry.appId === 'hermes') {
      const rows = db.prepare("SELECT COALESCE(role, 'message') as r, COALESCE(content, '') as c FROM messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 200").all(sid)
      rows.reverse()
      for (const row of rows) {
        const text = String(row.c || '').trim()
        if (text) messages.push({ role: String(row.r || 'message'), text: truncateChars(text, 1500) })
      }
    } else if (dbEntry.appId === 'opencode') {
      messages = readOpenCodeSqliteMessages(db, sid)
    }
  } finally {
    try { db.close() } catch {}
  }
  return { filePath: uri, messages }
}

function home_dirOrFallback(homeDir) {
  return homeDir || os.homedir()
}

function pushDetailReverse(list, parsed) {
  if (parsed.kind === 'kimi_content_part') {
    const last = list[list.length - 1]
    if (last && last.isContentPart && last.role === 'assistant') {
      last.text = truncateChars(parsed.text + last.text, 8000)
      return
    }
    list.push({ isContentPart: true, role: parsed.role, text: parsed.text })
  } else {
    list.push({ isContentPart: false, role: parsed.role, text: parsed.text })
  }
}

/** 从 `.jsonl` 文件末尾倒序 64KB 分块定位最新 200 条消息，单行 >256KB 直接跳过，彻底零 OOM */
function readJsonlTailMessages(filePath) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const stat = fs.fstatSync(fd)
    const fileSize = stat.size
    if (fileSize <= 0) return []

    const primaryRev = []
    const fallbackEventRev = []
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES)
    let pos = fileSize
    let tail = Buffer.alloc(0)
    let skippingOversized = false
    let scannedLines = 0
    let scannedBytes = 0
    let done = false

    const processLineBytes = lineBuf => {
      if (!lineBuf || !lineBuf.length || lineBuf.length > MAX_JSONL_LINE_BYTES) return
      const t = lineBuf.toString('utf8').trim()
      if (!t) return
      let v
      try { v = JSON.parse(t) } catch { return }
      const parsed = extractJsonlRoleAndText(v)
      if (!parsed) return
      if (parsed.kind === 'event_msg') {
        if (fallbackEventRev.length <= MAX_DETAIL_MESSAGES) pushDetailReverse(fallbackEventRev, parsed)
      } else {
        pushDetailReverse(primaryRev, parsed)
      }
    }

    while (pos > 0 && !done && scannedLines < MAX_DETAIL_SCAN_LINES && scannedBytes < MAX_DETAIL_SCAN_BYTES) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, pos)
      pos -= toRead
      let offset = 0
      while (offset < toRead) {
        const n = fs.readSync(fd, chunk, offset, toRead - offset, pos + offset)
        if (n <= 0) break
        offset += n
      }
      scannedBytes += offset

      let end = offset
      while (end > 0) {
        const nlPos = chunk.lastIndexOf(0x0a, end - 1)
        if (nlPos < 0) break
        const seg = chunk.subarray(nlPos + 1, end)
        scannedLines++
        if (!skippingOversized) {
          if (tail.length === 0) {
            processLineBytes(seg)
          } else if (seg.length + tail.length <= MAX_JSONL_LINE_BYTES) {
            processLineBytes(Buffer.concat([seg, tail], seg.length + tail.length))
          }
        }
        tail = Buffer.alloc(0)
        skippingOversized = false
        end = nlPos
        if (primaryRev.length > MAX_DETAIL_MESSAGES || scannedLines >= MAX_DETAIL_SCAN_LINES) {
          done = true
          break
        }
      }

      if (!done && end > 0 && !skippingOversized) {
        const prefix = chunk.subarray(0, end)
        if (prefix.length + tail.length > MAX_JSONL_LINE_BYTES) {
          tail = Buffer.alloc(0)
          skippingOversized = true
        } else {
          tail = tail.length ? Buffer.concat([prefix, tail], prefix.length + tail.length) : Buffer.from(prefix)
        }
      }
    }

    if (pos === 0 && !done && !skippingOversized && tail.length > 0 && tail.length <= MAX_JSONL_LINE_BYTES) {
      processLineBytes(tail)
    }

    const chosen = primaryRev.length ? primaryRev : fallbackEventRev
    if (chosen.length > MAX_DETAIL_MESSAGES) chosen.length = MAX_DETAIL_MESSAGES
    chosen.reverse()
    return chosen.map(m => ({ role: m.role, text: truncateChars(m.text, 1500) }))
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
}

export function readSessionDetail({ homeDir = os.homedir(), filePath } = {}) {
  if (String(filePath || '').startsWith('sqlite://')) {
    return readSqliteSessionDetail(homeDir, filePath)
  }
  const real = validateSessionFile(homeDir, filePath)
  if (real.toLowerCase().endsWith('.json')) {
    const st = fs.statSync(real)
    if (st.size > MAX_JSON_SESSION_BYTES) {
      throw new Error('会话 JSON 文件超过 32MB 安全上限，已拒绝整文件加载')
    }
    const v = JSON.parse(fs.readFileSync(real, 'utf8'))
    const messages = []
    if (Array.isArray(v?.messages)) {
      const arr = v.messages
      const slice = arr.length > MAX_DETAIL_MESSAGES ? arr.slice(arr.length - MAX_DETAIL_MESSAGES) : arr
      for (const m of slice) {
        const text = extractText(m?.content)
        if (text) messages.push({ role: m?.type || m?.role || 'message', text: truncateChars(text, 1500) })
      }
    } else if (typeof v?.id === 'string' && v.id) {
      for (const dbInfo of sqliteSessionDbs(homeDir)) {
        if (dbInfo.appId !== 'opencode' || !fs.existsSync(dbInfo.dbPath)) continue
        let db
        try {
          db = new DatabaseSync(dbInfo.dbPath, { readOnly: true })
          const found = readOpenCodeSqliteMessages(db, v.id)
          if (found.length) {
            messages.push(...found)
            break
          }
        } catch {
        } finally {
          try { db?.close() } catch {}
        }
      }
    }
    return { filePath: real, messages }
  }
  return { filePath: real, messages: readJsonlTailMessages(real) }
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
