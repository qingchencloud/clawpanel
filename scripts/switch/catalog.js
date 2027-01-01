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

export function detectDesktopAppInstalled(appId, homeDir = os.homedir()) {
  if (appId === 'claude-desktop') {
    if (fs.existsSync(claudeDesktopBaseDir(homeDir))) return true
    if (process.platform === 'darwin') return fs.existsSync('/Applications/Claude.app')
    if (process.platform === 'win32') {
      const local = envPath('LOCALAPPDATA') || ''
      return Boolean(local && (fs.existsSync(path.join(local, 'AnthropicClaude')) || fs.existsSync(path.join(local, 'Programs', 'claude-desktop'))))
    }
    return false
  }
  if (appId === 'chatgpt') {
    if (process.platform === 'darwin') return fs.existsSync('/Applications/ChatGPT.app')
    if (process.platform === 'win32') {
      const local = envPath('LOCALAPPDATA') || ''
      return Boolean(local && (fs.existsSync(path.join(local, 'Programs', 'ChatGPT')) || fs.existsSync(path.join(local, 'OpenAI', 'ChatGPT'))))
    }
    return false
  }
  if (appId === 'antigravity') {
    if (
      fs.existsSync(path.join(homeDir, '.gemini', 'antigravity'))
      || fs.existsSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'))
    ) {
      return true
    }
    if (process.platform === 'darwin') return fs.existsSync('/Applications/Antigravity.app')
    if (process.platform === 'win32') {
      const local = envPath('LOCALAPPDATA') || ''
      return Boolean(local && fs.existsSync(path.join(local, 'Programs', 'Antigravity')))
    }
    return false
  }
  if (appId === 'cursor') {
    if (fs.existsSync(path.join(homeDir, '.cursor'))) return true
    if (process.platform === 'darwin') return fs.existsSync('/Applications/Cursor.app')
    if (process.platform === 'win32') {
      const local = envPath('LOCALAPPDATA') || ''
      return Boolean(local && fs.existsSync(path.join(local, 'Programs', 'cursor')))
    }
    return false
  }
  return false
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
    default:
      throw new Error(`未知工具: ${appId}`)
  }
}
