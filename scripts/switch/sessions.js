/**
 * 跨工具统一会话浏览器与一键 Resume（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/sessions.rs` 保持一致的只读索引、
 * Resume 命令生成与严格路径白名单安全删除校验。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function sessionRoots(homeDir) {
  const codexDir = String(process.env.CODEX_HOME || '').trim() || path.join(homeDir, '.codex')
  return [
    { appId: 'claude-code', appName: 'Claude Code', root: path.join(homeDir, '.claude', 'projects'), ext: '.jsonl' },
    { appId: 'codex', appName: 'Codex / ChatGPT', root: path.join(codexDir, 'sessions'), ext: '.jsonl' },
    { appId: 'gemini-cli', appName: 'Gemini CLI', root: path.join(homeDir, '.gemini', 'tmp'), ext: '.json' },
  ]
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
      .map(b => (typeof b?.text === 'string' ? b.text : (typeof b?.content === 'string' ? b.content : '')))
      .filter(Boolean)
      .join(' ')
      .trim()
  }
  return ''
}

function summarizeJsonl(appId, appName, filePath, mtimeMs, bytes) {
  let raw = ''
  try { raw = fs.readFileSync(filePath, 'utf8') } catch { return null }
  const stem = path.basename(filePath, path.extname(filePath))
  const project = path.basename(path.dirname(filePath))
  let sessionId = stem
  let title = ''
  let msgCount = 0
  const lines = raw.split(/\r?\n/).slice(0, 120)
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    let v
    try { v = JSON.parse(t) } catch { continue }
    const sid = v.sessionId || v.payload?.id
    if (typeof sid === 'string' && sid) sessionId = sid
    const role = v.type || v.message?.role || v.payload?.role || ''
    if (['user', 'assistant', 'response_item'].includes(role)) msgCount++
    if (!title && (role === 'user' || v.payload?.role === 'user')) {
      const txt = extractText(v.message?.content ?? v.payload?.content ?? v.content)
      if (txt) title = txt.slice(0, 120)
    }
  }
  return {
    id: sessionId,
    appId,
    appName,
    project,
    title: title || stem,
    messageCount: msgCount,
    updatedAt: new Date(mtimeMs).toISOString(),
    updatedMs: mtimeMs,
    filePath,
    resumeCmd: appId === 'claude-code' ? `claude --resume ${sessionId}` : `codex resume ${sessionId}`,
    bytes,
  }
}

function summarizeGemini(filePath, mtimeMs, bytes) {
  let v
  try { v = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
  const stem = path.basename(filePath, path.extname(filePath))
  const sessionId = String(v?.sessionId || stem)
  const msgs = Array.isArray(v?.messages) ? v.messages : []
  const firstUser = msgs.find(m => m?.type === 'user')
  const title = extractText(firstUser?.content).slice(0, 120) || stem
  return {
    id: sessionId,
    appId: 'gemini-cli',
    appName: 'Gemini CLI',
    project: path.basename(path.dirname(path.dirname(filePath))),
    title,
    messageCount: msgs.length,
    updatedAt: new Date(mtimeMs).toISOString(),
    updatedMs: mtimeMs,
    filePath,
    resumeCmd: `gemini --resume ${sessionId}`,
    bytes,
  }
}

export function listSessions({ homeDir = os.homedir(), appId = '', query = '', limit = 60 } = {}) {
  const filter = String(appId || '').trim()
  const candidates = []
  for (const item of sessionRoots(homeDir)) {
    if (filter && filter !== item.appId && !(filter === 'chatgpt' && item.appId === 'codex')) continue
    const files = []
    collectFiles(item.root, item.ext, 5, files)
    for (const f of files) {
      if (item.appId === 'gemini-cli' && path.basename(path.dirname(f.filePath)) !== 'chats') continue
      candidates.push({ ...item, ...f })
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const cap = Math.min(200, Math.max(1, Number(limit) || 60))
  const q = String(query || '').trim().toLowerCase()

  const sessions = []
  for (const c of candidates.slice(0, cap * 3)) {
    const summary = c.appId === 'gemini-cli'
      ? summarizeGemini(c.filePath, c.mtimeMs, c.bytes)
      : summarizeJsonl(c.appId, c.appName, c.filePath, c.mtimeMs, c.bytes)
    if (!summary) continue
    if (q) {
      const hay = `${summary.title} ${summary.project} ${summary.id} ${summary.appName}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    sessions.push(summary)
    if (sessions.length >= cap) break
  }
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
      return real === realRoot || real.startsWith(realRoot + path.sep)
    })
  if (!ok) throw new Error('安全限制：目标路径不在受支持的 CLI 会话目录内')
  return real
}

export function readSessionDetail({ homeDir = os.homedir(), filePath } = {}) {
  const real = validateSessionFile(homeDir, filePath)
  const messages = []
  if (real.toLowerCase().endsWith('.json')) {
    const v = JSON.parse(fs.readFileSync(real, 'utf8'))
    for (const m of (Array.isArray(v?.messages) ? v.messages : []).slice(0, 80)) {
      const text = extractText(m?.content)
      if (text) messages.push({ role: m?.type || 'message', text: text.slice(0, 1500) })
    }
  } else {
    const lines = fs.readFileSync(real, 'utf8').split(/\r?\n/).slice(0, 300)
    for (const line of lines) {
      let v
      try { v = JSON.parse(line.trim()) } catch { continue }
      const role = v?.message?.role || v?.payload?.role || v?.type || ''
      if (role !== 'user' && role !== 'assistant') continue
      const text = extractText(v?.message?.content ?? v?.payload?.content ?? v?.content)
      if (text) {
        messages.push({ role, text: text.slice(0, 1500) })
        if (messages.length >= 80) break
      }
    }
  }
  return { filePath: real, messages }
}

export function deleteSession({ homeDir = os.homedir(), filePath } = {}) {
  const real = validateSessionFile(homeDir, filePath)
  fs.unlinkSync(real)
  return { ok: true, deleted: true }
}
