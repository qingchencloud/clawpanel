/**
 * 环境变量冲突扫描与安全修复（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/env_check.rs` 保持 100% 检测范围与安全隔离语义一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apiKeyMask } from './db.js'
import { captureSnapshot, writeTextAtomic } from './snapshot.js'

const WATCHED_VARS = [
  ['ANTHROPIC_BASE_URL', ['claude-code', 'minimax-code'], false],
  ['ANTHROPIC_AUTH_TOKEN', ['claude-code'], true],
  ['ANTHROPIC_API_KEY', ['claude-code', 'hermes', 'minimax-code'], true],
  ['ANTHROPIC_MODEL', ['claude-code'], false],
  ['OPENAI_BASE_URL', ['codex', 'chatgpt', 'qwen-code', 'hermes'], false],
  ['OPENAI_API_KEY', ['codex', 'chatgpt', 'qwen-code', 'hermes'], true],
  ['OPENAI_MODEL', ['qwen-code', 'codex'], false],
  ['GOOGLE_GEMINI_BASE_URL', ['gemini-cli'], false],
  ['GEMINI_API_KEY', ['gemini-cli'], true],
  ['GEMINI_MODEL', ['gemini-cli'], false],
  ['GOOGLE_API_KEY', ['gemini-cli', 'hermes'], true],
]

function knownShellRcPaths(homeDir) {
  return [
    path.join(homeDir, '.zshrc'),
    path.join(homeDir, '.zprofile'),
    path.join(homeDir, '.zshenv'),
    path.join(homeDir, '.bashrc'),
    path.join(homeDir, '.bash_profile'),
    path.join(homeDir, '.profile'),
    path.join(homeDir, '.config', 'fish', 'config.fish'),
  ]
}

function maskEnvValue(val, isSecret) {
  const trimmed = String(val || '').trim().replace(/^['"]|['"]$/g, '')
  return isSecret ? apiKeyMask(trimmed) : trimmed.slice(0, 80)
}

function parseShellAssignment(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  if (trimmed.startsWith('set ')) {
    const parts = trimmed.slice(4).trim().split(/\s+/).filter(p => !p.startsWith('-'))
    if (parts.length >= 2) return [parts[0], parts.slice(1).join(' ')]
    return null
  }
  const body = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
  const eq = body.indexOf('=')
  if (eq <= 0) return null
  const key = body.slice(0, eq).trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null
  return [key, body.slice(eq + 1).trim()]
}

export function scanEnvConflicts({ homeDir = os.homedir(), includeProcessEnv = true } = {}) {
  const items = []
  const seen = new Set()

  for (const rcPath of knownShellRcPaths(homeDir)) {
    if (!fs.existsSync(rcPath)) continue
    let raw = ''
    try { raw = fs.readFileSync(rcPath, 'utf8') } catch { continue }
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const parsed = parseShellAssignment(lines[i])
      if (!parsed) continue
      const [key, rawVal] = parsed
      const watched = WATCHED_VARS.find(([w]) => w === key)
      if (!watched) continue
      const dedup = `${rcPath}:${i + 1}:${key}`
      if (seen.has(dedup)) continue
      seen.add(dedup)
      items.push({
        varName: key,
        maskedValue: maskEnvValue(rawVal, watched[2]),
        source: 'shell-rc',
        filePath: rcPath,
        lineNumber: i + 1,
        affectedApps: [...watched[1]],
        canAutoComment: true,
        suggestion: `可在 ${path.basename(rcPath)} 第 ${i + 1} 行注释掉该变量并重启终端`,
      })
    }
  }

  if (includeProcessEnv) {
    for (const [varName, apps, isSecret] of WATCHED_VARS) {
      const val = String(process.env[varName] || '').trim()
      if (!val) continue
      items.push({
        varName,
        maskedValue: maskEnvValue(val, isSecret),
        source: 'process-env',
        filePath: '',
        lineNumber: 0,
        affectedApps: [...apps],
        canAutoComment: false,
        suggestion: process.platform === 'win32'
          ? `PowerShell 执行: [Environment]::SetEnvironmentVariable('${varName}', $null, 'User')`
          : `终端执行: unset ${varName}`,
      })
    }
  }

  return { conflicts: items, count: items.length }
}

export function commentShellEnvLine(store, { filePath, lineNumber, varName, homeDir = os.homedir() } = {}) {
  const ln = Number(lineNumber)
  if (!Number.isInteger(ln) || ln <= 0) throw new Error('无效行号')
  const allowed = knownShellRcPaths(homeDir)
    .filter(p => fs.existsSync(p))
    .map(p => fs.realpathSync(p))
  if (!filePath || !fs.existsSync(filePath)) throw new Error('目标文件不存在')
  const realTarget = fs.realpathSync(filePath)
  if (!allowed.includes(realTarget)) {
    throw new Error('安全限制：仅允许注释用户主目录内已知 Shell 配置文件')
  }

  const raw = fs.readFileSync(realTarget, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.split(/\r?\n/)
  if (ln > lines.length) throw new Error('行号超出文件范围')
  const idx = ln - 1
  if (!lines[idx].includes(varName)) {
    throw new Error(`第 ${ln} 行已不包含变量 ${varName}，请刷新后重试`)
  }
  if (!lines[idx].trimStart().startsWith('#')) {
    lines[idx] = `# [disabled by ClawPanel] ${lines[idx]}`
  }
  let next = lines.join(eol)
  if (raw.endsWith('\n') && !next.endsWith(eol)) next += eol

  const snap = captureSnapshot(store, 'env-check', realTarget, `env:comment:${varName}`)
  writeTextAtomic(realTarget, next, { sensitive: false })
  return { ok: true, snapshot: snap }
}
