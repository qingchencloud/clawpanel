/**
 * Milestone 5：跨平台一键终端启动器（Node Web 端）
 */

import fs from 'node:fs'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'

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
  const preferred = (typeof saved === 'string' && saved) ? saved : (terminals[0]?.id || '')
  return { terminals, preferred }
}

function shellQuote(s) {
  return `'${String(s || '').replace(/'/g, "'\\''")}'`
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
  const opts = { cwd: workDir, detached: true, stdio: 'ignore' }

  if (process.platform === 'win32') {
    let child
    if (chosen === 'wt') {
      const args = ['-d', workDir]
      if (runCmd) {
        const sh = hasCommand('pwsh.exe') ? 'pwsh.exe' : 'powershell.exe'
        args.push(sh, '-NoExit', '-Command', runCmd)
      }
      child = spawn('wt.exe', args, opts)
    } else if (chosen === 'pwsh' || chosen === 'powershell') {
      const exe = chosen === 'pwsh' ? 'pwsh.exe' : 'powershell.exe'
      const args = ['/C', 'start', exe, exe, '-NoExit']
      if (runCmd) args.push('-Command', runCmd)
      child = spawn('cmd.exe', args, opts)
    } else {
      const args = runCmd ? ['/C', 'start', 'cmd.exe', '/K', runCmd] : ['/C', 'start', 'cmd.exe']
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
    } else if (chosen === 'warp') {
      child = spawn('open', ['-a', 'Warp', workDir], opts)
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
    } else {
      const args = runCmd ? ['-e', 'sh', '-lc', `${runCmd}; exec $SHELL`] : []
      child = spawn(chosen, args, opts)
    }
    child.unref()
  }

  return { ok: true, terminal: chosen, cwd: workDir, command: runCmd }
}
