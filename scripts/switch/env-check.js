/**
 * 环境变量冲突扫描与安全修复（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/env_check.rs` 保持 100% 检测范围与安全隔离语义一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apiKeyMask } from './db.js'
import { captureSnapshot, writeTextAtomic } from './snapshot.js'

const WATCHED_VARS = [
  ['ANTHROPIC_BASE_URL', ['claude-code', 'minimax-code'], false],
  ['ANTHROPIC_AUTH_TOKEN', ['claude-code'], true],
  ['ANTHROPIC_API_KEY', ['claude-code', 'hermes', 'minimax-code'], true],
  ['ANTHROPIC_MODEL', ['claude-code'], false],
  ['ANTHROPIC_DEFAULT_HAIKU_MODEL', ['claude-code'], false],
  ['ANTHROPIC_DEFAULT_SONNET_MODEL', ['claude-code'], false],
  ['ANTHROPIC_DEFAULT_OPUS_MODEL', ['claude-code'], false],
  ['CLAUDE_CODE_OAUTH_TOKEN', ['claude-code'], true],
  ['CLAUDE_CODE_USE_BEDROCK', ['claude-code'], false],
  ['CLAUDE_CODE_USE_VERTEX', ['claude-code'], false],
  ['OPENAI_BASE_URL', ['codex', 'chatgpt', 'qwen-code', 'hermes'], false],
  ['OPENAI_API_KEY', ['codex', 'chatgpt', 'qwen-code', 'hermes'], true],
  ['OPENAI_MODEL', ['qwen-code', 'codex'], false],
  ['GOOGLE_GEMINI_BASE_URL', ['gemini-cli'], false],
  ['GEMINI_API_KEY', ['gemini-cli'], true],
  ['GEMINI_MODEL', ['gemini-cli'], false],
  ['GOOGLE_API_KEY', ['gemini-cli', 'hermes'], true],
  ['HTTP_PROXY', ['claude-code', 'codex', 'gemini-cli', 'openclaw'], false],
  ['HTTPS_PROXY', ['claude-code', 'codex', 'gemini-cli', 'openclaw'], false],
  ['ALL_PROXY', ['claude-code', 'codex', 'gemini-cli', 'openclaw'], false],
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
    path.join(homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    path.join(homeDir, 'Documents', 'PowerShell', 'profile.ps1'),
    path.join(homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    path.join(homeDir, 'Documents', 'WindowsPowerShell', 'profile.ps1'),
    path.join(homeDir, '.config', 'powershell', 'Microsoft.PowerShell_profile.ps1'),
  ]
}

function maskEnvValue(varName, val, isSecret) {
  const trimmed = String(val || '').trim().replace(/^['"]|['"]$/g, '')
  if (isSecret) return apiKeyMask(trimmed)
  if (String(varName || '').endsWith('_PROXY')) {
    const schemeIdx = trimmed.indexOf('://')
    const atIdx = trimmed.lastIndexOf('@')
    if (schemeIdx >= 0 && atIdx > schemeIdx + 3) {
      return `${trimmed.slice(0, schemeIdx + 3)}***${trimmed.slice(atIdx)}`.slice(0, 80)
    }
  }
  return trimmed.slice(0, 80)
}

function parseShellAssignment(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  if (/^\$env:/i.test(trimmed)) {
    const rest = trimmed.slice(5)
    const eq = rest.indexOf('=')
    if (eq <= 0) return null
    const key = rest.slice(0, eq).trim()
    const val = rest.slice(eq + 1).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null
    if (/^\$null$/i.test(val) || val === '""' || val === "''") return null
    return [key, val]
  }
  if (/::setenvironmentvariable\(/i.test(trimmed)) {
    const m = trimmed.match(/::setenvironmentvariable\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]*)\3/i)
    if (m && m[2] && m[4]) return [m[2], m[4]]
    return null
  }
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

function scanWindowsRegistryEnv(items) {
  if (process.platform !== 'win32') return
  const targets = [
    [
      'HKCU\\Environment',
      'win-registry-user',
      varName => `可在 系统设置 -> 用户环境变量 中移除该项，或执行 [Environment]::SetEnvironmentVariable('${varName}', $null, 'User')`,
    ],
    [
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
      'win-registry-system',
      () => '可在 系统设置 -> 系统环境变量 中移除该项',
    ],
  ]
  for (const [subkey, source, suggestionFn] of targets) {
    let stdout = ''
    try {
      stdout = execFileSync('reg.exe', ['query', subkey], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
    } catch {
      continue
    }
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('HKEY_')) continue
      const parts = trimmed.split(/\s{4,}/).filter(Boolean)
      if (parts.length < 3) continue
      const rawName = parts[0].trim()
      const rawVal = parts.slice(2).join('    ').trim()
      if (!rawVal) continue
      const watched = WATCHED_VARS.find(([w]) => w.toUpperCase() === rawName.toUpperCase())
      if (!watched) continue
      items.push({
        varName: watched[0],
        maskedValue: maskEnvValue(watched[0], rawVal, watched[2]),
        source,
        filePath: subkey,
        lineNumber: 0,
        affectedApps: [...watched[1]],
        canAutoComment: false,
        suggestion: suggestionFn(watched[0]),
      })
    }
  }
}

export function scanEnvConflicts({ homeDir = os.homedir(), includeProcessEnv = true } = {}) {
  const items = []
  const seen = new Set()

  for (const rcPath of knownShellRcPaths(homeDir)) {
    if (!fs.existsSync(rcPath)) continue
    let raw = ''
    try { raw = fs.readFileSync(rcPath, 'utf8') } catch { continue }
    const isPs = /\.ps1$/i.test(rcPath)
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const parsed = parseShellAssignment(lines[i])
      if (!parsed) continue
      const [key, rawVal] = parsed
      const watched = WATCHED_VARS.find(([w]) => (isPs ? w.toUpperCase() === key.toUpperCase() : w === key))
      if (!watched) continue
      const canonical = watched[0]
      const dedup = `${rcPath}:${i + 1}:${canonical}`
      if (seen.has(dedup)) continue
      seen.add(dedup)
      items.push({
        varName: canonical,
        maskedValue: maskEnvValue(canonical, rawVal, watched[2]),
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
        maskedValue: maskEnvValue(varName, val, isSecret),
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
    scanWindowsRegistryEnv(items)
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
  if (!lines[idx].toUpperCase().includes(String(varName || '').toUpperCase())) {
    throw new Error(`第 ${ln} 行已不包含变量 ${varName}，请刷新后重试`)
  }
  const rawLine = lines[idx]
  const trimmedStart = rawLine.trimStart()
  if (!trimmedStart.startsWith('#') && !trimmedStart.startsWith(': #')) {
    const lowerTarget = realTarget.toLowerCase()
    const isPosixShell = !lowerTarget.endsWith('.ps1') && !lowerTarget.endsWith('.fish')
    if (isPosixShell) {
      // POSIX shell 的 if/then/fi 等块中若整行变 `#` 注释且块体为空会触发语法错误，统一使用 `: #` 空指令保持结构闭合
      const singleIfOpen = rawLine.match(/^(\s*if\s+.+?;\s*then\s+)(export\s+.+)$/)
      if (singleIfOpen && !/;\s*fi(?:\s+#.*)?$/.test(rawLine.trim())) {
        lines[idx] = `${singleIfOpen[1]}: # [disabled by ClawPanel] ${singleIfOpen[2]}`
      } else {
        const indent = rawLine.slice(0, rawLine.length - trimmedStart.length)
        lines[idx] = `${indent}: # [disabled by ClawPanel] ${trimmedStart}`
      }
    } else {
      lines[idx] = `# [disabled by ClawPanel] ${rawLine}`
    }
  }
  let next = lines.join(eol)
  if (raw.endsWith('\n') && !next.endsWith(eol)) next += eol

  const snap = captureSnapshot(store, 'env-check', realTarget, `env:comment:${varName}`)
  writeTextAtomic(realTarget, next, { sensitive: false })
  return { ok: true, snapshot: snap }
}
