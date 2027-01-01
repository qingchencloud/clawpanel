import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore } from '../scripts/switch/db.js'
import {
  buildWindowsTerminalArgs,
  escapeWtArg,
  selectPreferredWindowsExe,
} from '../scripts/switch/terminal.js'
import { detectDesktopAppInstalled } from '../scripts/switch/catalog.js'
import {
  detectAllApps,
  isBrokenCliStub,
  readVersionFast,
  selectWindowsBinary,
} from '../scripts/switch/adapters.js'
import { normalizeMcpInput } from '../scripts/switch/mcp.js'

test('wt.exe 参数构造包含 new-tab、--、真实 PowerShell 路径并正确裁剪末尾反斜杠', () => {
  assert.equal(escapeWtArg('C:\\Users\\keh5\\'), 'C:\\Users\\keh5')
  assert.equal(escapeWtArg('C:\\'), 'C:\\')
  assert.equal(escapeWtArg('C:\\work;dir\\'), 'C:\\work\\;dir')

  const preferred = selectPreferredWindowsExe([
    'C:\\Users\\keh5\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  ])
  assert.equal(preferred, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')

  const fallbackAlias = selectPreferredWindowsExe([
    'C:\\Users\\keh5\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe',
  ])
  assert.equal(fallbackAlias, 'C:\\Users\\keh5\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe')

  const dirOnly = buildWindowsTerminalArgs({ workDir: 'C:\\Users\\keh5\\' })
  assert.deepEqual(dirOnly, ['new-tab', '-d', 'C:\\Users\\keh5'])

  const withCmd = buildWindowsTerminalArgs({
    workDir: 'C:\\Users\\keh5\\.claude\\',
    runCmd: 'claude',
    shellExe: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  })
  assert.equal(withCmd[0], 'new-tab')
  assert.equal(withCmd[1], '-d')
  assert.equal(withCmd[2], 'C:\\Users\\keh5\\.claude')
  assert.equal(withCmd[3], '--')
  assert.equal(withCmd[4], 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
  assert.equal(withCmd[5], '-NoExit')
  assert.equal(withCmd[6], '-EncodedCommand')
  assert.equal(Buffer.from(withCmd[7], 'base64').toString('utf16le'), 'claude')
})

test('Windows 二进制优先级选择 .exe > .com > .cmd > .bat 并完全忽略无扩展名脚本；非零退出绝不返回版本文本', () => {
  assert.equal(
    selectWindowsBinary([
      'D:\\AIData\\Dev\\npm-global\\claude',
      'D:\\AIData\\Dev\\npm-global\\claude.cmd',
      'C:\\Users\\keh5\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe',
    ]),
    'C:\\Users\\keh5\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe'
  )
  assert.equal(
    selectWindowsBinary([
      'D:\\AIData\\Dev\\npm-global\\codex',
      'D:\\AIData\\Dev\\npm-global\\codex.cmd',
    ]),
    'D:\\AIData\\Dev\\npm-global\\codex.cmd'
  )
  assert.equal(selectWindowsBinary(['D:\\AIData\\Dev\\npm-global\\opencode']), null)

  if (process.platform === 'win32') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-win-ver-'))
    try {
      const okCmd = path.join(tmpDir, 'ok-cli.cmd')
      fs.writeFileSync(okCmd, '@echo off\r\necho 1.2.3-test\r\nexit /b 0\r\n', 'utf8')
      assert.equal(readVersionFast(okCmd), '1.2.3-test')

      const badCmd = path.join(tmpDir, 'bad-cli.cmd')
      fs.writeFileSync(badCmd, '@echo off\r\necho Qoder CLI is not installed\r\nexit /b 127\r\n', 'utf8')
      assert.equal(readVersionFast(badCmd), '')
      assert.equal(isBrokenCliStub('qoder-cli', badCmd), true)
      assert.equal(isBrokenCliStub('qoder-cli', okCmd), false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
})

test('原生 MCP/Skills 真实磁盘扫描（Codex 子表不重复计数 / Antigravity 插件 MCP / Hermes 分类技能 / Prompt 与模型检测）', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-status-det-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 1. Codex config.toml 含子表（http_headers/env）与 [mcp_servers]
    const codexDir = path.join(homeDir, '.codex')
    fs.mkdirSync(path.join(codexDir, 'skills', 'skill-one'), { recursive: true })
    fs.mkdirSync(path.join(codexDir, 'skills', '.system'), { recursive: true })
    fs.mkdirSync(path.join(codexDir, 'skills', '_dist'), { recursive: true })
    fs.writeFileSync(path.join(codexDir, 'skills', 'skill-one', 'SKILL.md'), '# Skill One\n', 'utf8')
    fs.writeFileSync(path.join(codexDir, 'skills', '.system', 'ignored.md'), '# Ignored\n', 'utf8')
    fs.writeFileSync(path.join(codexDir, 'config.toml'), [
      'model = "gpt-5-codex"',
      '',
      '[mcp_servers.stitch]',
      'url = "https://stitch.googleapis.com/mcp"',
      '',
      '[mcp_servers.stitch.http_headers]',
      'X-Api-Key = "demo"',
      '',
      '[mcp_servers.node_repl]',
      'command = "node_repl.exe"',
      '',
      '[mcp_servers.node_repl.env]',
      'NODE_ENV = "production"',
      '',
    ].join('\n'), 'utf8')

    // 2. Claude Code model 回退链 + 激活 Prompt 预设
    const claudeDir = path.join(homeDir, '.claude')
    fs.mkdirSync(claudeDir, { recursive: true })
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({
      model: 'claude-opus-4-1',
      env: { ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku' },
    }), 'utf8')
    store.upsertPromptPreset({
      id: 'std-prompt',
      name: '工程规范',
      description: '',
      content: '# Rules\n',
      targetApps: ['claude-code'],
      activeApps: ['claude-code'],
    })

    // 3. Antigravity 插件 MCP 目录与 mcp_config.json 小写去重 + extraSkillsDirs + config/AGENTS.md
    const agMcpDir = path.join(homeDir, '.gemini', 'antigravity', 'mcp')
    fs.mkdirSync(path.join(agMcpDir, 'context7_context7'), { recursive: true })
    fs.mkdirSync(path.join(agMcpDir, 'Stitch'), { recursive: true })
    fs.writeFileSync(path.join(agMcpDir, 'instructions.md'), 'file-not-dir', 'utf8')
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config', 'skills', 'ag-skill'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'skills', 'ag-skill', 'SKILL.md'), '# AG\n', 'utf8')
    fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'AGENTS.md'), '# AG Global Rules\n', 'utf8')
    fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { stitch: { url: 'https://stitch.example' } },
    }), 'utf8')

    // 4. Hermes 一级分类目录 Skill + DB 并集去重
    const hermesSkill = path.join(homeDir, '.hermes', 'skills', 'testing', 'playwright')
    fs.mkdirSync(hermesSkill, { recursive: true })
    fs.writeFileSync(path.join(hermesSkill, 'SKILL.md'), '# PW\n', 'utf8')

    store.upsertMcpServer(normalizeMcpInput({
      id: 'stitch',
      name: 'stitch',
      transport: 'http',
      url: 'https://stitch.googleapis.com/mcp',
      enabledApps: ['codex'],
    }))
    store.upsertMcpServer(normalizeMcpInput({
      id: 'db-only-mcp',
      name: 'db-only-mcp',
      transport: 'stdio',
      command: 'npx',
      enabledApps: ['codex'],
    }))
    store.upsertSkillRegistry({
      id: 'sk-skill-one',
      slug: 'skill-one',
      name: 'Skill One',
      enabledApps: ['codex'],
    })

    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const codex = apps.find(a => a.id === 'codex')
    assert.equal(codex.nativeMcpCount, 2)
    assert.equal(codex.mcpEnabledCount, 2)
    assert.equal(codex.mcpTotalCount, 3)
    assert.equal(codex.nativeSkillsCount, 1)
    assert.equal(codex.skillsEnabledCount, 1)
    assert.equal(codex.skillsTotalCount, 1)
    assert.equal(codex.promptExists, false)

    const claude = apps.find(a => a.id === 'claude-code')
    assert.equal(claude.detectedModel, 'claude-opus-4-1')
    assert.equal(claude.activePromptName, '工程规范')
    assert.equal(claude.promptExists, false)

    const ag = apps.find(a => a.id === 'antigravity')
    assert.equal(ag.nativeMcpCount, 2)
    assert.equal(ag.mcpTotalCount, 2)
    assert.equal(ag.nativeSkillsCount, 1)
    assert.equal(ag.promptExists, true)

    const hermes = apps.find(a => a.id === 'hermes')
    assert.equal(hermes.nativeSkillsCount, 1)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('ChatGPT Desktop 仅在桌面端存在或 config.toml 含 [desktop] 节时判为已安装（避免仅 Codex 存在时误报）', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-chatgpt-guard-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  const fakeLocal = path.join(homeDir, 'LocalAppData')
  fs.mkdirSync(openclawDir, { recursive: true })
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 只有裸 Codex config.toml（无 [desktop] 节）
    fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-5-codex"\n', 'utf8')
    const appsBare = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const gptBare = appsBare.find(a => a.id === 'chatgpt')
    assert.equal(gptBare.installed, false)
    assert.equal(gptBare.configExists, false)

    // 添加 [desktop] 节后应判为已安装
    fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-5-codex"\n\n[desktop]\nappearanceTheme = "dark"\n', 'utf8')
    const appsWithDesktop = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const gptDesktop = appsWithDesktop.find(a => a.id === 'chatgpt')
    assert.equal(gptDesktop.installed, true)
    assert.equal(gptDesktop.configExists, true)

    // 桌面应用目录检测（Windows %LOCALAPPDATA%\Programs\...）
    fs.mkdirSync(path.join(fakeLocal, 'Programs', 'Kimi Code'), { recursive: true })
    fs.mkdirSync(path.join(fakeLocal, 'Programs', 'ZCode'), { recursive: true })
    fs.mkdirSync(path.join(fakeLocal, 'Programs', 'Codex++'), { recursive: true })
    assert.equal(
      detectDesktopAppInstalled('kimi-code', homeDir, { platform: 'win32', localAppData: fakeLocal, programFiles: '', programFilesX86: '' }),
      true
    )
    // ZCode IDE 桌面目录不得再误判 ZCode CLI 已安装
    assert.equal(
      detectDesktopAppInstalled('zcode', homeDir, { platform: 'win32', localAppData: fakeLocal, programFiles: '', programFilesX86: '' }),
      false
    )
    assert.equal(
      detectDesktopAppInstalled('qoder-cli', homeDir, { platform: 'win32', localAppData: fakeLocal, programFiles: '', programFilesX86: '' }),
      false
    )
    assert.equal(
      detectDesktopAppInstalled('chatgpt', homeDir, { platform: 'win32', localAppData: fakeLocal, programFiles: '', programFilesX86: '' }),
      true
    )
    assert.equal(
      detectDesktopAppInstalled('windsurf', homeDir, { platform: 'win32', localAppData: fakeLocal, programFiles: '', programFilesX86: '' }),
      false
    )
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('严格安装态检测：拒绝空目录/桌面空壳/残留 package.json 误报，仅真实 CLI 或完整受管运行时判为已安装', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-strict-install-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 1. 仅存在 ~/.copilot (VS Code Copilot 残留)、~/.zcode、~/.qoder、~/.factory、~/.omp、~/.pi 不得判为已安装
    fs.mkdirSync(path.join(homeDir, '.copilot'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.copilot', 'mcp-config.json'), '{"mcpServers":{}}\n', 'utf8')
    fs.mkdirSync(path.join(homeDir, '.zcode'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.qoder'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.factory'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.omp'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, '.pi', 'agent'), { recursive: true })

    // 2. deepseek-harness 仅残留 package.json（无 @deepseek-ai/dsh/lib/bin.js）不得判为已安装
    const dshRoot = path.join(openclawDir, 'clawpanel', 'deepseek-harness')
    fs.mkdirSync(dshRoot, { recursive: true })
    fs.writeFileSync(path.join(dshRoot, 'package.json'), '{"dependencies":{"@deepseek-ai/dsh":"0.1.1"}}\n', 'utf8')

    // 3. pi 仅建 runtime 空壳（缺 config.json 或 @earendil-works/pi-coding-agent）不得判为已安装
    const piRoot = path.join(openclawDir, 'clawpanel', 'pi')
    fs.mkdirSync(path.join(piRoot, 'runtime'), { recursive: true })

    // 4. kimi-code 空 config.toml 不判已安装
    fs.mkdirSync(path.join(homeDir, '.kimi-code'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.kimi-code', 'config.toml'), 'telemetry = true\n', 'utf8')

    const appsBare = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    for (const id of ['copilot-cli', 'zcode', 'qoder-cli', 'factory-droid', 'oh-my-pi', 'pi', 'deepseek-harness', 'kimi-code']) {
      assert.equal(appsBare.find(a => a.id === id)?.installed, false, `${id} 不应仅因配置目录或空壳误报 installed=true`)
    }

    // 补齐真实可运行产物后受管运行时精确转为已安装；仅含配置文件（openclaw.json / kimi config.toml）的 CLI 绝不误判为已安装
    fs.mkdirSync(path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
    fs.writeFileSync(path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'console.log("ok")\n', 'utf8')
    fs.mkdirSync(path.join(piRoot, 'runtime', 'node_modules', '@earendil-works', 'pi-coding-agent'), { recursive: true })
    fs.writeFileSync(path.join(piRoot, 'config.json'), '{"allowTools":false}\n', 'utf8')
    fs.writeFileSync(path.join(homeDir, '.kimi-code', 'config.toml'), 'default_model = "kimi-code/k3-256k"\n', 'utf8')
    fs.writeFileSync(path.join(openclawDir, 'openclaw.json'), '{"agents":{"defaults":{"model":{"primary":"openai/gpt-4o"}}}}\n', 'utf8')

    const appsReady = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(appsReady.find(a => a.id === 'deepseek-harness')?.installed, true)
    assert.equal(appsReady.find(a => a.id === 'pi')?.installed, true)
    assert.equal(appsReady.find(a => a.id === 'oh-my-pi')?.installed, false)
    assert.equal(appsReady.find(a => a.id === 'kimi-code')?.installed, false)
    assert.equal(appsReady.find(a => a.id === 'kimi-code')?.configExists, true)
    assert.equal(appsReady.find(a => a.id === 'openclaw')?.installed, false)
    assert.equal(appsReady.find(a => a.id === 'openclaw')?.configExists, true)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})
