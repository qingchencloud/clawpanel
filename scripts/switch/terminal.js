/**
 * Milestone 5：跨平台一键终端启动器（Node Web 端）
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'

const DEFAULT_WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

function defaultWindowsPowerShellPath() {
  const sysRoot = String(process.env.SystemRoot || '').trim()
  if (!sysRoot) return DEFAULT_WINDOWS_POWERSHELL
  return path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** 从 `where` 输出候选路径中筛选优先的 `.exe` 可执行文件（优先真实安装路径而非 WindowsApps 别名） */
export function selectPreferredWindowsExe(lines = []) {
  const exeMatches = (Array.isArray(lines) ? lines : [])
    .map(s => String(s || '').trim())
    .filter(s => s && /\.exe$/i.test(s))
  if (!exeMatches.length) return null
  const nonWindowsApps = exeMatches.find(p => !p.toLowerCase().includes('\\windowsapps\\'))
  return nonWindowsApps || exeMatches[0]
}

function resolveWindowsExe(binName) {
  if (process.platform !== 'win32' || !binName) return null
  try {
    const out = execFileSync('where', [binName], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    return selectPreferredWindowsExe(String(out || '').split(/\r?\n/))
  } catch {
    return null
  }
}

/** 解析 Windows PowerShell 真实可执行路径（优先 pwsh.exe 真实安装目录，回退 powershell.exe） */
export function resolveWindowsPowerShell() {
  return (
    resolveWindowsExe('pwsh.exe')
    || resolveWindowsExe('powershell.exe')
    || defaultWindowsPowerShellPath()
  )
}

function hasCommand(bin) {
  const finder = process.platform === 'win32' ? 'where' : 'which'
  try {
    const r = spawnSync(finder, [bin], { stdio: 'ignore', windowsHide: true })
    return r.status === 0
  } catch {
    return false
  }
}

export function listTerminals(store) {
  const terminals = []
  if (process.platform === 'win32') {
    for (const [id, name, bin] of [
      ['wt', 'Windows Terminal', 'wt.exe'],
      ['pwsh', 'PowerShell 7', 'pwsh.exe'],
      ['powershell', 'Windows PowerShell', 'powershell.exe'],
      ['cmd', '命令提示符 (CMD)', 'cmd.exe'],
    ]) {
      if (hasCommand(bin)) terminals.push({ id, name, bin })
    }
  } else if (process.platform === 'darwin') {
    for (const [id, name, appPath] of [
      ['terminal', 'macOS Terminal', '/System/Applications/Utilities/Terminal.app'],
      ['iterm2', 'iTerm2', '/Applications/iTerm.app'],
      ['warp', 'Warp', '/Applications/Warp.app'],
      ['wezterm', 'WezTerm', '/Applications/WezTerm.app'],
      ['alacritty', 'Alacritty', '/Applications/Alacritty.app'],
      ['kitty', 'Kitty', '/Applications/kitty.app'],
    ]) {
      if (id === 'terminal' || fs.existsSync(appPath)) terminals.push({ id, name, bin: appPath })
    }
  } else {
    for (const [id, name, bin] of [
      ['x-terminal-emulator', '系统默认终端', 'x-terminal-emulator'],
      ['gnome-terminal', 'GNOME Terminal', 'gnome-terminal'],
      ['konsole', 'Konsole', 'konsole'],
      ['wezterm', 'WezTerm', 'wezterm'],
      ['alacritty', 'Alacritty', 'alacritty'],
      ['kitty', 'Kitty', 'kitty'],
      ['xfce4-terminal', 'XFCE Terminal', 'xfce4-terminal'],
      ['xterm', 'XTerm', 'xterm'],
    ]) {
      if (hasCommand(bin)) terminals.push({ id, name, bin })
    }
  }

  const saved = store.getMetaJson('preferred_terminal', '')
  const savedStr = typeof saved === 'string' ? saved.trim() : ''
  const preferred = (savedStr && terminals.some(t => t.id === savedStr))
    ? savedStr
    : (terminals[0]?.id || '')
  return { terminals, preferred }
}

export function savePreferredTerminal(store, { terminalId = '' } = {}) {
  const tid = String(terminalId || '').trim()
  if (!tid) throw new Error('首选终端 ID 不能为空')
  const info = listTerminals(store)
  if (!info.terminals.some(t => t.id === tid)) {
    throw new Error(`无效或未安装的终端标识: ${tid}`)
  }
  store.setMetaJson('preferred_terminal', tid)
  return { ok: true, ...listTerminals(store) }
}

function shellQuote(s) {
  return `'${String(s || '').replace(/'/g, "'\\''")}'`
}

function encodePwshCommand(script) {
  return Buffer.from(String(script || ''), 'utf16le').toString('base64')
}

/** 转义 Windows Terminal 参数：剔除非根目录末尾反斜杠并转义 `;` 分号分隔符 */
export function escapeWtArg(s) {
  let str = String(s || '').trim()
  if (/^[A-Za-z]:[\\/]+$/.test(str)) {
    return `${str.slice(0, 2)}\\`
  }
  if (str.length > 1) {
    str = str.replace(/[\\/]+$/, '')
  }
  return str.replace(/;/g, '\\;')
}

/** 构造 `wt.exe` 参数列表（显式传入 `new-tab` 与 `--` 分隔符，避免 `0x80070002` 解析失败） */
export function buildWindowsTerminalArgs({ workDir = '', runCmd = '', shellExe = '' } = {}) {
  const args = ['new-tab', '-d', escapeWtArg(workDir)]
  const cmd = String(runCmd || '').trim()
  if (cmd) {
    const sh = String(shellExe || '').trim() || defaultWindowsPowerShellPath()
    args.push('--', sh, '-NoExit', '-EncodedCommand', encodePwshCommand(cmd))
  }
  return args
}

function escapeCmdArg(s) {
  return String(s || '').replace(/([&|<>^])/g, '^$1')
}

export function openTerminal(store, { terminalId = '', command = '', cwd = '' } = {}) {
  const info = listTerminals(store)
  const chosen = String(terminalId || '').trim() || info.preferred
  if (!chosen) throw new Error('当前环境未检测到可用的桌面终端程序')
  if (String(terminalId || '').trim()) {
    store.setMetaJson('preferred_terminal', chosen)
  }

  const runCmd = String(command || '').trim()
  const workDir = (String(cwd || '').trim() && fs.existsSync(cwd)) ? String(cwd).trim() : os.homedir()
  const opts = { cwd: workDir, detached: true, stdio: 'ignore', windowsHide: true }

  if (process.platform === 'win32') {
    let child
    if (chosen === 'wt') {
      const shellExe = runCmd ? resolveWindowsPowerShell() : ''
      const args = buildWindowsTerminalArgs({ workDir, runCmd, shellExe })
      child = spawn('wt.exe', args, opts)
    } else if (chosen === 'pwsh' || chosen === 'powershell') {
      const exe = chosen === 'pwsh'
        ? (resolveWindowsExe('pwsh.exe') || resolveWindowsPowerShell())
        : (resolveWindowsExe('powershell.exe') || defaultWindowsPowerShellPath())
      const args = ['/C', 'start', '', '/D', workDir, exe, '-NoExit']
      if (runCmd) args.push('-EncodedCommand', encodePwshCommand(runCmd))
      child = spawn('cmd.exe', args, opts)
    } else {
      const args = runCmd
        ? ['/C', 'start', '', '/D', workDir, 'cmd.exe', '/K', escapeCmdArg(runCmd)]
        : ['/C', 'start', '', '/D', workDir, 'cmd.exe']
      child = spawn('cmd.exe', args, opts)
    }
    child.unref()
  } else if (process.platform === 'darwin') {
    const full = runCmd ? `cd ${shellQuote(workDir)} && ${runCmd}` : `cd ${shellQuote(workDir)}`
    let child
    if (chosen === 'iterm2') {
      const script = `tell application "iTerm" to create window with default profile command "${full.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      child = spawn('osascript', ['-e', script], opts)
    } else if (chosen === 'wezterm') {
      const args = ['-a', 'WezTerm', '--args', 'start', '--cwd', workDir]
      if (runCmd) args.push('--', '/bin/sh', '-lc', runCmd)
      child = spawn('open', args, opts)
    } else if (chosen === 'alacritty') {
      const args = ['-a', 'Alacritty', '--args', '--working-directory', workDir]
      if (runCmd) args.push('-e', '/bin/sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('open', args, opts)
    } else if (chosen === 'kitty') {
      const args = ['-a', 'kitty', '--args', '--directory', workDir]
      if (runCmd) args.push('/bin/sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('open', args, opts)
    } else if (chosen === 'warp') {
      if (runCmd) {
        try {
          const launchDir = path.join(os.homedir(), '.warp', 'launch_configurations')
          fs.mkdirSync(launchDir, { recursive: true })
          const yaml = `---\nname: ClawPanel Session\nwindows:\n  - tabs:\n      - layout:\n          cwd: ${JSON.stringify(workDir)}\n          commands:\n            - exec: ${JSON.stringify(runCmd)}\n`
          fs.writeFileSync(path.join(launchDir, 'clawpanel_session.yaml'), yaml, 'utf8')
          child = spawn('open', ['warp://launch/clawpanel_session'], opts)
        } catch {
          child = spawn('open', ['-a', 'Warp', workDir], opts)
        }
      } else {
        child = spawn('open', ['-a', 'Warp', workDir], opts)
      }
    } else {
      const script = `tell application "Terminal" to do script "${full.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      child = spawn('osascript', ['-e', script], opts)
    }
    child.unref()
  } else {
    let child
    if (chosen === 'gnome-terminal') {
      const args = ['--working-directory', workDir]
      if (runCmd) args.push('--', 'sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('gnome-terminal', args, opts)
    } else if (chosen === 'konsole') {
      const args = ['--workdir', workDir]
      if (runCmd) args.push('-e', 'sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('konsole', args, opts)
    } else if (chosen === 'wezterm') {
      const args = ['start', '--cwd', workDir]
      if (runCmd) args.push('--', 'sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('wezterm', args, opts)
    } else if (chosen === 'xfce4-terminal') {
      const args = [`--working-directory=${workDir}`]
      if (runCmd) args.push('-x', 'sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('xfce4-terminal', args, opts)
    } else if (chosen === 'alacritty') {
      const args = ['--working-directory', workDir]
      if (runCmd) args.push('-e', 'sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('alacritty', args, opts)
    } else if (chosen === 'kitty') {
      const args = ['--directory', workDir]
      if (runCmd) args.push('sh', '-lc', `${runCmd}; exec $SHELL`)
      child = spawn('kitty', args, opts)
    } else {
      const args = runCmd ? ['-e', 'sh', '-lc', `${runCmd}; exec $SHELL`] : []
      child = spawn(chosen, args, opts)
    }
    child.unref()
  }

  return { ok: true, terminal: chosen, cwd: workDir, command: runCmd }
}
