/**
 * 共享声明式应用目录与跨平台路径解析器（Node Web 端）
 *
 * 读取 `scripts/switch/app-catalog.json` 作为唯一真相源，
 * 与 Rust 端 `src-tauri/src/commands/switch/catalog.rs` 保持 100% 路径和能力一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CATALOG_DATA = JSON.parse(
  fs.readFileSync(new URL('./app-catalog.json', import.meta.url), 'utf8')
)

export const APP_CATALOG = Object.freeze(CATALOG_DATA.apps || [])

export function findCatalogApp(appId) {
  const id = String(appId || '').trim()
  return APP_CATALOG.find(a => a.id === id) || null
}

const INSTALL_METHODS = new Set(['npm', 'pip', 'wizard', 'download'])

/** 显式 installMethod 优先；缺省时按 installPkg → setupRoute → downloadUrl 推导（与 Rust 端一致） */
export function resolveInstallMethod(meta) {
  const explicit = String(meta?.installMethod || '').trim()
  if (INSTALL_METHODS.has(explicit)) return explicit
  if (meta?.installPkg) return 'npm'
  if (meta?.setupRoute) return 'wizard'
  if (meta?.downloadUrl) return 'download'
  return ''
}

/** 是否可由本程序一键安装 / 升级 / 重装 / 卸载：必须是 npm 或 pip 且声明了真实包名 */
export function canAutoManage(meta) {
  const method = resolveInstallMethod(meta)
  return Boolean(meta?.installPkg) && (method === 'npm' || method === 'pip')
}

/** 应用生命周期能力位（switch_apps_status 每一项都携带，Rust 端同名同值） */
export function appLifecycleFlags(meta) {
  const auto = canAutoManage(meta)
  return {
    installMethod: resolveInstallMethod(meta),
    downloadUrl: String(meta?.downloadUrl || ''),
    canAutoInstall: auto,
    canAutoUpgrade: auto,
    canAutoReinstall: auto,
    canAutoUninstall: auto,
  }
}

function envPath(varName) {
  const v = String(process.env[varName] || '').trim()
  return v || null
}

function expandTildePath(raw, homeDir) {
  const v = String(raw || '').trim()
  if (!v) return ''
  if (v === '~') return homeDir
  if (v.startsWith('~/') || v.startsWith('~\\')) {
    return path.join(homeDir, v.slice(2))
  }
  return v
}

function customDirOf(pref, homeDir) {
  const v = String(pref?.customConfigDir || '').trim()
  return v ? expandTildePath(v, homeDir) : null
}

function claudeDesktopBaseDir(homeDir) {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Claude')
  }
  if (process.platform === 'win32') {
    const appdata = envPath('APPDATA') || path.join(homeDir, 'AppData', 'Roaming')
    return path.join(appdata, 'Claude')
  }
  return path.join(homeDir, '.config', 'Claude')
}

function hasMacApp(applicationsDir, ...names) {
  return names.some(name => fs.existsSync(path.join(applicationsDir, name)))
}

function hasWinSubpath(baseDir, subpaths) {
  if (!baseDir) return false
  return subpaths.some(rel => fs.existsSync(path.join(baseDir, rel)))
}

export function detectDesktopAppInstalled(appId, homeDir = os.homedir(), opts = {}) {
  const platform = opts.platform || process.platform
  const isMac = platform === 'darwin'
  const isWin = platform === 'win32'
  const applicationsDir = opts.applicationsDir || '/Applications'
  const localAppData = opts.localAppData !== undefined ? opts.localAppData : (envPath('LOCALAPPDATA') || '')
  const programFiles = opts.programFiles !== undefined ? opts.programFiles : (envPath('ProgramFiles') || '')
  const programFilesX86 = opts.programFilesX86 !== undefined ? opts.programFilesX86 : (envPath('ProgramFiles(x86)') || '')

  switch (appId) {
    case 'claude-desktop':
      if (fs.existsSync(claudeDesktopBaseDir(homeDir))) return true
      if (isMac) return hasMacApp(applicationsDir, 'Claude.app')
      if (isWin) return hasWinSubpath(localAppData, ['AnthropicClaude', 'Programs/claude-desktop', 'Programs/Claude'])
      return false
    case 'chatgpt':
      // 仅检查 ChatGPT / Codex 桌面端本体目录，禁止仅因 ~/.codex/config.toml 存在就误判已安装
      if (isMac) return hasMacApp(applicationsDir, 'ChatGPT.app')
      if (isWin) {
        return hasWinSubpath(localAppData, ['Programs/ChatGPT', 'Programs/Codex++', 'OpenAI/ChatGPT'])
      }
      return false
    case 'antigravity':
      if (
        fs.existsSync(path.join(homeDir, '.gemini', 'antigravity'))
        || fs.existsSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'))
      ) {
        return true
      }
      if (isMac) return hasMacApp(applicationsDir, 'Antigravity.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Antigravity'])
      return false
    case 'cursor':
      if (fs.existsSync(path.join(homeDir, '.cursor'))) return true
      if (isMac) return hasMacApp(applicationsDir, 'Cursor.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/cursor'])
      return false
    case 'windsurf':
      if (isMac) return hasMacApp(applicationsDir, 'Windsurf.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Windsurf'])
      return false
    case 'kimi-code':
      if (isMac) return hasMacApp(applicationsDir, 'Kimi Code.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Kimi Code'])
      return false
    case 'opencode':
      if (isMac) return hasMacApp(applicationsDir, 'OpenCode.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/@opencode-aidesktop', 'Programs/OpenCode'])
      return false
    case 'grok-build':
      if (isMac) return hasMacApp(applicationsDir, 'Grok Desktop.app', 'Grok.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Grok Desktop'])
      return false
    case 'kiro':
      if (isMac) return hasMacApp(applicationsDir, 'Kiro.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Kiro'])
      return false
    case 'codebuddy':
      if (isMac) return hasMacApp(applicationsDir, 'CodeBuddy.app', 'WorkBuddy.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/CodeBuddy', 'Programs/WorkBuddy'])
      return false
    case 'xintian-claw':
      if (fs.existsSync(path.join(homeDir, '.xintian-claw'))) return true
      if (isMac) {
        return hasMacApp(applicationsDir, '心甜Claw.app', 'XinTianClaw.app')
          || hasMacApp(path.join(homeDir, 'Applications'), '心甜Claw.app', 'XinTianClaw.app')
      }
      if (isWin) {
        return hasWinSubpath(localAppData, [
          '心甜Claw/xintian-claw.exe',
          '心甜Claw/xtcli.exe',
          'Programs/心甜Claw/xintian-claw.exe',
          'Programs/XinTianClaw/xintian-claw.exe',
        ])
      }
      return false
    default:
      return false
  }
}

export function resolveAppPaths(
  appId,
  { homeDir = os.homedir(), openclawDir = path.join(os.homedir(), '.openclaw'), pref = null } = {}
) {
  const custom = customDirOf(pref, homeDir)
  const edition = String(pref?.edition || '').trim()

  switch (appId) {
    case 'claude-code': {
      const envClaudeDir = envPath('CLAUDE_CONFIG_DIR')
      const dirOverride = custom || (envClaudeDir ? expandTildePath(envClaudeDir, homeDir) : null)
      const dir = dirOverride || path.join(homeDir, '.claude')
      return {
        configDir: dir,
        settings: path.join(dir, 'settings.json'),
        primaryConfig: path.join(dir, 'settings.json'),
        mcpFile: dirOverride ? path.join(dir, '.claude.json') : path.join(homeDir, '.claude.json'),
        promptFile: path.join(dir, 'CLAUDE.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'codex':
    case 'chatgpt': {
      const dir = custom || envPath('CODEX_HOME') || path.join(homeDir, '.codex')
      const configToml = path.join(dir, 'config.toml')
      return {
        configDir: dir,
        configToml,
        authJson: path.join(dir, 'auth.json'),
        primaryConfig: configToml,
        secondaryFile: path.join(dir, 'auth.json'),
        mcpFile: configToml,
        promptFile: path.join(dir, 'AGENTS.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'gemini-cli': {
      const dir = custom || path.join(homeDir, '.gemini')
      const settings = path.join(dir, 'settings.json')
      return {
        configDir: dir,
        envFile: path.join(dir, '.env'),
        settings,
        primaryConfig: path.join(dir, '.env'),
        secondaryFile: settings,
        mcpFile: settings,
        promptFile: path.join(dir, 'GEMINI.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'antigravity': {
      const dir = custom || path.join(homeDir, '.gemini')
      const mcpFile = path.join(dir, 'config', 'mcp_config.json')
      return {
        configDir: dir,
        primaryConfig: mcpFile,
        mcpFile,
        promptFile: path.join(dir, 'GEMINI.md'),
        skillsDir: path.join(homeDir, '.agents', 'skills'),
        extraSkillsDirs: [path.join(dir, 'config', 'skills')],
      }
    }
    case 'cursor': {
      const dir = custom || path.join(homeDir, '.cursor')
      const mcpFile = path.join(dir, 'mcp.json')
      return {
        configDir: dir,
        primaryConfig: mcpFile,
        mcpFile,
        promptFile: path.join(dir, 'rules', 'clawpanel-global.mdc'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'claude-desktop': {
      const dir = custom || claudeDesktopBaseDir(homeDir)
      const cfg = path.join(dir, 'claude_desktop_config.json')
      return {
        configDir: dir,
        primaryConfig: cfg,
        mcpFile: cfg,
        promptFile: null,
        skillsDir: null,
        extraSkillsDirs: [],
      }
    }
    case 'qwen-code': {
      const dir = custom || envPath('QWEN_CODE_HOME') || path.join(homeDir, '.qwen')
      const settings = path.join(dir, 'settings.json')
      return {
        configDir: dir,
        envFile: path.join(dir, '.env'),
        settings,
        primaryConfig: path.join(dir, '.env'),
        secondaryFile: settings,
        mcpFile: settings,
        promptFile: path.join(dir, 'QWEN.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'kimi-code': {
      const dir = custom || envPath('KIMI_CODE_HOME') || path.join(homeDir, '.kimi-code')
      return {
        configDir: dir,
        configToml: path.join(dir, 'config.toml'),
        primaryConfig: path.join(dir, 'config.toml'),
        mcpFile: path.join(dir, 'mcp.json'),
        promptFile: path.join(dir, 'AGENTS.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'minimax-code': {
      const dir = custom || envPath('MINIMAX_DATA_DIR') || envPath('MAVIS_DATA_DIR') || path.join(homeDir, '.minimax')
      return {
        configDir: dir,
        configYaml: path.join(dir, 'config.yaml'),
        primaryConfig: path.join(dir, 'config.yaml'),
        mcpFile: path.join(dir, 'mcp.json'),
        promptFile: path.join(dir, 'AGENTS.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'copilot-cli': {
      const dir = custom || envPath('COPILOT_HOME') || path.join(homeDir, '.copilot')
      const mcpFile = path.join(dir, 'mcp-config.json')
      return {
        configDir: dir,
        primaryConfig: mcpFile,
        mcpFile,
        promptFile: path.join(dir, 'copilot-instructions.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'qoder-cli': {
      let dir = custom
      if (!dir) {
        const intlDir = path.join(homeDir, '.qoder')
        const cnDir = path.join(homeDir, '.qoder-cn')
        if (edition === 'cn' || (!edition && !fs.existsSync(intlDir) && fs.existsSync(cnDir))) {
          dir = cnDir
        } else {
          dir = intlDir
        }
      }
      const settings = path.join(dir, 'settings.json')
      return {
        configDir: dir,
        settings,
        primaryConfig: settings,
        mcpFile: settings,
        promptFile: path.join(dir, 'AGENTS.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'openclaw': {
      const dir = custom || openclawDir
      return {
        configDir: dir,
        config: path.join(dir, 'openclaw.json'),
        primaryConfig: path.join(dir, 'openclaw.json'),
        mcpFile: path.join(dir, 'mcp.json'),
        promptFile: path.join(dir, 'workspace', 'AGENTS.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'hermes': {
      const dir = custom || envPath('HERMES_HOME') || path.join(homeDir, '.hermes')
      const configYaml = path.join(dir, 'config.yaml')
      return {
        configDir: dir,
        home: dir,
        envFile: path.join(dir, '.env'),
        configYaml,
        primaryConfig: configYaml,
        secondaryFile: path.join(dir, '.env'),
        mcpFile: configYaml,
        promptFile: path.join(dir, 'SOUL.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'opencode': {
      const managedRoot = path.join(openclawDir, 'clawpanel', 'opencode')
      const managedCfg = path.join(managedRoot, 'home', 'config', 'opencode.json')
      const globalDir = custom || path.join(homeDir, '.config', 'opencode')
      const globalCfg = path.join(globalDir, 'opencode.json')
      const useManaged = !custom && (fs.existsSync(managedCfg) || fs.existsSync(path.join(managedRoot, 'runtime')))
      const config = useManaged ? managedCfg : globalCfg
      const dir = path.dirname(config)
      return {
        configDir: dir,
        managedRoot,
        config,
        primaryConfig: config,
        mcpFile: config,
        promptFile: path.join(dir, 'AGENTS.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'deepseek-harness': {
      const managedRoot = path.join(openclawDir, 'clawpanel', 'deepseek-harness')
      const dir = custom || managedRoot
      return {
        configDir: dir,
        managedRoot,
        primaryConfig: path.join(dir, 'switch-provider.json'),
        mcpFile: null,
        promptFile: null,
        skillsDir: null,
        extraSkillsDirs: [],
      }
    }
    case 'pi': {
      const managedRoot = path.join(openclawDir, 'clawpanel', 'pi')
      const dir = custom || path.join(managedRoot, 'home', 'agent')
      return {
        configDir: dir,
        managedRoot,
        modelsJson: path.join(dir, 'models.json'),
        primaryConfig: path.join(dir, 'models.json'),
        mcpFile: null,
        promptFile: null,
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'windsurf': {
      const dir = custom || path.join(homeDir, '.codeium', 'windsurf')
      const mcpFile = path.join(dir, 'mcp_config.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: null, skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'cline': {
      const dir = custom || path.join(homeDir, '.cline')
      const mcpFile = path.join(dir, 'data', 'settings', 'cline_mcp_settings.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: null, skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'roo-code': {
      const base = process.platform === 'darwin'
        ? path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings')
        : (process.platform === 'win32'
          ? path.join(envPath('APPDATA') || path.join(homeDir, 'AppData', 'Roaming'), 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings')
          : path.join(homeDir, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings'))
      const dir = custom || base
      const mcpFile = path.join(dir, 'mcp_settings.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: null, skillsDir: null, extraSkillsDirs: [] }
    }
    case 'kiro': {
      const dir = custom || path.join(homeDir, '.kiro')
      const mcpFile = path.join(dir, 'settings', 'mcp.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: path.join(dir, 'steering', 'clawpanel-global.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'codebuddy': {
      const dir = custom || path.join(homeDir, '.workbuddy')
      const mcpFile = path.join(dir, 'mcp.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: path.join(dir, 'AGENTS.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'factory-droid': {
      const dir = custom || path.join(homeDir, '.factory')
      const mcpFile = path.join(dir, 'mcp.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: null, skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'aider': {
      const dir = custom || homeDir
      const cfg = path.join(dir, '.aider.conf.yml')
      return { configDir: dir, primaryConfig: cfg, mcpFile: null, promptFile: null, skillsDir: null, extraSkillsDirs: [] }
    }
    case 'grok-build': {
      const dir = custom || path.join(homeDir, '.grok')
      const mcpFile = path.join(dir, 'mcp.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: path.join(dir, 'GROK.md'), skillsDir: null, extraSkillsDirs: [] }
    }
    case 'oh-my-pi': {
      const dir = custom || path.join(homeDir, '.omp')
      const modelsJson = path.join(dir, 'models.json')
      return { configDir: dir, modelsJson, primaryConfig: modelsJson, mcpFile: path.join(dir, 'mcp.json'), promptFile: path.join(dir, 'AGENTS.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'zcode': {
      const dir = custom || path.join(homeDir, '.zcode')
      const settings = path.join(dir, 'settings.json')
      return { configDir: dir, settings, primaryConfig: settings, mcpFile: path.join(dir, 'mcp.json'), promptFile: path.join(dir, 'AGENTS.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'step-code': {
      const dir = custom || path.join(homeDir, '.step-code')
      const settings = path.join(dir, 'settings.json')
      return { configDir: dir, settings, primaryConfig: settings, mcpFile: path.join(dir, 'mcp.json'), promptFile: path.join(dir, 'AGENTS.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'xintian-claw': {
      const dir = custom || path.join(homeDir, '.xintian-claw')
      let launchPath = ''
      let cliPath = ''
      if (process.platform === 'win32') {
        const localAppData = envPath('LOCALAPPDATA') || path.join(homeDir, 'AppData', 'Local')
        const primaryLaunch = path.join(localAppData, '心甜Claw', 'xintian-claw.exe')
        const altLaunch = [
          path.join(localAppData, 'Programs', '心甜Claw', 'xintian-claw.exe'),
          path.join(localAppData, 'Programs', 'XinTianClaw', 'xintian-claw.exe'),
        ].find(p => fs.existsSync(p))
        launchPath = fs.existsSync(primaryLaunch) ? primaryLaunch : (altLaunch || primaryLaunch)
        cliPath = path.join(localAppData, '心甜Claw', 'xtcli.exe')
      } else if (process.platform === 'darwin') {
        const appCandidates = [
          '/Applications/心甜Claw.app',
          '/Applications/XinTianClaw.app',
          path.join(homeDir, 'Applications', '心甜Claw.app'),
          path.join(homeDir, 'Applications', 'XinTianClaw.app'),
        ]
        launchPath = appCandidates.find(p => fs.existsSync(p)) || '/Applications/心甜Claw.app'
        const macCliCandidates = [
          path.join(launchPath, 'Contents', 'MacOS', 'xtcli'),
          path.join(homeDir, '.local', 'bin', 'xtcli'),
        ]
        cliPath = macCliCandidates.find(p => fs.existsSync(p)) || macCliCandidates[0]
      } else {
        const linuxCandidates = [
          path.join(homeDir, '.local', 'bin', 'xintian-claw'),
          '/usr/bin/xintian-claw',
        ]
        launchPath = linuxCandidates.find(p => fs.existsSync(p)) || linuxCandidates[0]
        cliPath = path.join(homeDir, '.local', 'bin', 'xtcli')
      }
      return {
        configDir: dir,
        primaryConfig: path.join(dir, '.claw-edition.json'),
        mcpFile: null,
        promptFile: null,
        skillsDir: null,
        extraSkillsDirs: [],
        launchPath,
        cliPath,
      }
    }
    default:
      throw new Error(`未知工具: ${appId}`)
  }
}
