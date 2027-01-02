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

const LEGACY_APP_ID_ALIASES = Object.freeze({
  cursor: 'grok-build',
  windsurf: 'devin-desktop',
})

const CANONICAL_TO_LEGACY_ALIASES = Object.freeze({
  'grok-build': Object.freeze(['cursor']),
  'devin-desktop': Object.freeze(['windsurf']),
})

/** 将历史品牌 ID 静默映射到 2027 规范 ID（保证旧 switch.db 记录零丢失） */
export function canonicalAppId(rawId) {
  const trimmed = String(rawId || '').trim()
  return LEGACY_APP_ID_ALIASES[trimmed] || trimmed
}

/** 返回某个规范 ID 对应的历史别名列表 */
export function legacyAppAliases(appId) {
  const id = canonicalAppId(appId)
  return CANONICAL_TO_LEGACY_ALIASES[id] || []
}

export function findCatalogApp(appId) {
  const id = canonicalAppId(appId)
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

/** 返回应用声明的全部受托管包名（主包 installPkg + 备选发行版 altInstallPkgs，去重并去掉 @latest） */
export function allInstallPkgs(meta) {
  const out = []
  const pushPkg = raw => {
    const clean = String(raw || '').trim().replace(/@latest$/, '')
    if (clean && !out.includes(clean)) out.push(clean)
  }
  pushPkg(meta?.installPkg)
  if (Array.isArray(meta?.altInstallPkgs)) {
    for (const alt of meta.altInstallPkgs) pushPkg(alt)
  }
  return out
}

/** 根据可执行文件路径与目录元数据分类安装来源（Node 与 Rust catalog.rs 100% 对等） */
export function detectInstallSource(binaryPath, meta = null, opts = {}) {
  const env = opts.env || process.env
  const raw = String(binaryPath || '').trim()
  if (!raw) {
    if (meta && (meta.kind === 'ide' || meta.capabilities?.versionManage)) {
      return { source: 'desktop-app', label: '桌面应用' }
    }
    if (meta && meta.kind === 'managed') {
      return { source: 'managed-runtime', label: 'ClawPanel 受管运行时' }
    }
    return { source: 'unknown', label: '未知来源' }
  }
  const norm = raw.replace(/\\/g, '/').toLowerCase()
  const lastSlash = norm.lastIndexOf('/')
  const dirNorm = lastSlash >= 0 ? norm.slice(0, lastSlash) : ''
  const normEnvDir = key => String(env[key] || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

  if (
    norm.includes('/.openclaw/clawpanel/')
    || norm.includes('/clawpanel/opencode/runtime')
    || norm.includes('/clawpanel/pi/runtime')
    || norm.includes('/clawpanel/deepseek-harness/')
  ) {
    return { source: 'managed-runtime', label: 'ClawPanel 受管运行时' }
  }
  if (norm.includes('/windowsapps/') || norm.includes('/microsoft/windowsapps/')) {
    return { source: 'windows-store', label: 'Microsoft Store' }
  }
  if (
    norm.includes('/microsoft/winget/')
    || norm.includes('/winget/links/')
    || norm.includes('/winget/packages/')
  ) {
    return { source: 'winget', label: 'WinGet' }
  }
  if (
    norm.startsWith('/opt/homebrew/')
    || norm.startsWith('/usr/local/cellar/')
    || norm.includes('/homebrew/')
    || norm.includes('/linuxbrew/')
  ) {
    return { source: 'homebrew', label: 'Homebrew' }
  }
  if (
    norm.includes('/pnpm/')
    || norm.includes('/.pnpm/')
    || norm.includes('/pnpm-global/')
    || norm.includes('/.local/share/pnpm/')
    || norm.includes('/appdata/local/pnpm')
    || norm.includes('/library/pnpm/')
  ) {
    return { source: 'pnpm', label: 'pnpm 全局' }
  }
  if (norm.includes('/.bun/bin/') || norm.includes('/.bun/') || norm.includes('/bun/bin/')) {
    return { source: 'bun', label: 'Bun 全局' }
  }
  if (norm.includes('/pipx/') || norm.includes('/.local/pipx/')) {
    return { source: 'pipx', label: 'pipx' }
  }
  const uvBinEnv = normEnvDir('UV_TOOL_BIN_DIR')
  if (
    norm.includes('/uv/tools/')
    || norm.includes('/uv/bin/')
    || norm.includes('/.local/share/uv/')
    || norm.includes('/appdata/roaming/uv/')
    || norm.includes('/appdata/local/uv/')
    || (uvBinEnv && (dirNorm === uvBinEnv || norm.startsWith(`${uvBinEnv}/`)))
  ) {
    return { source: 'uv', label: 'uv tool' }
  }
  if (
    (norm.includes('/python') && (norm.includes('/scripts/') || norm.includes('/bin/')))
    || norm.includes('/site-packages/')
    || norm.includes('/.venv/')
    || norm.includes('/venv/')
    || norm.includes('/conda/')
    || norm.includes('/miniconda')
    || norm.includes('/anaconda')
    || norm.includes('/pyenv/')
    || norm.includes('/poetry/')
  ) {
    return { source: 'pip', label: 'pip / Python' }
  }
  const npmPrefixEnv = normEnvDir('NPM_CONFIG_PREFIX') || normEnvDir('npm_config_prefix')
  if (
    norm.includes('/appdata/roaming/npm/')
    || norm.includes('/npm-global/')
    || norm.includes('/.npm-global/')
    || norm.includes('/.npm/')
    || norm.includes('/node_modules/.bin/')
    || norm.includes('/nvm/')
    || norm.includes('/.nvm/')
    || norm.includes('/fnm/')
    || norm.includes('/.fnm/')
    || norm.includes('/volta/')
    || norm.includes('/.volta/')
    || norm.includes('/nodist/')
    || norm.includes('/nodejs/')
    || norm.includes('/npm/')
    || (npmPrefixEnv && (dirNorm === npmPrefixEnv || norm.startsWith(`${npmPrefixEnv}/`)))
  ) {
    return { source: 'npm', label: 'npm 全局' }
  }
  if (
    norm.includes('.app/contents/')
    || norm.includes('/applications/')
    || norm.includes('/appdata/local/programs/')
    || norm.includes('/program files/')
    || norm.includes('/program files (x86)/')
    || norm.includes('/appdata/local/心甜claw/')
  ) {
    return { source: 'desktop-app', label: '桌面应用' }
  }
  if (
    norm.includes('/.local/bin/')
    || norm.includes('/.cargo/bin/')
    || norm.includes('/scoop/shims/')
    || norm.includes('/scoop/apps/')
    || norm.includes('/chocolatey/bin/')
    || norm.startsWith('/usr/local/bin/')
    || norm.startsWith('/usr/bin/')
    || norm.endsWith('.exe')
  ) {
    return { source: 'standalone', label: '独立可执行文件' }
  }
  return { source: 'unknown', label: '未知来源' }
}

/** 应用生命周期能力位（switch_apps_status 每一项都携带，Rust 端同名同值） */
export function appLifecycleFlags(meta) {
  const auto = canAutoManage(meta)
  return {
    installMethod: resolveInstallMethod(meta),
    downloadUrl: String(meta?.downloadUrl || ''),
    altInstallPkgs: Array.isArray(meta?.altInstallPkgs) ? meta.altInstallPkgs : [],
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

function isIsolatedHome(homeDir) {
  if (!homeDir) return false
  const up = process.platform === 'win32' ? String(process.env.USERPROFILE || '').trim() : ''
  const realHome = up || os.homedir()
  if (!realHome) return false
  const norm = p => path.resolve(p).replace(/[\\/]+$/, '')
  const a = norm(homeDir)
  const b = norm(realHome)
  return process.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b
}

function resolveWinAppData(homeDir, varName = 'APPDATA', subFolder = 'Roaming') {
  if (!isIsolatedHome(homeDir)) {
    const ev = envPath(varName)
    if (ev) return ev
  }
  return path.join(homeDir, 'AppData', subFolder)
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
    const appdata = resolveWinAppData(homeDir, 'APPDATA', 'Roaming')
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
  const canonicalId = canonicalAppId(appId)
  const platform = opts.platform || process.platform
  const isMac = platform === 'darwin'
  const isWin = platform === 'win32'
  const applicationsDir = opts.applicationsDir || '/Applications'
  const localAppData = opts.localAppData !== undefined ? opts.localAppData : resolveWinAppData(homeDir, 'LOCALAPPDATA', 'Local')
  const programFiles = opts.programFiles !== undefined ? opts.programFiles : (!isIsolatedHome(homeDir) ? (envPath('ProgramFiles') || '') : '')
  const programFilesX86 = opts.programFilesX86 !== undefined ? opts.programFilesX86 : (!isIsolatedHome(homeDir) ? (envPath('ProgramFiles(x86)') || '') : '')

  switch (canonicalId) {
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
    case 'devin-desktop':
      if (
        fs.existsSync(path.join(homeDir, '.devin'))
        || fs.existsSync(path.join(homeDir, '.codeium', 'windsurf'))
      ) {
        return true
      }
      if (isMac) return hasMacApp(applicationsDir, 'Devin.app', 'Devin Desktop.app', 'Windsurf.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Devin', 'Programs/Devin Desktop', 'Programs/Windsurf'])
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
      if (
        fs.existsSync(path.join(homeDir, '.grok', 'mcp.json'))
        || fs.existsSync(path.join(homeDir, '.grok', 'GROK.md'))
        || fs.existsSync(path.join(homeDir, '.grok', 'skills'))
        || fs.existsSync(path.join(homeDir, '.cursor'))
      ) {
        return true
      }
      if (isMac) return hasMacApp(applicationsDir, 'Grok Desktop.app', 'Grok Build.app', 'Grok.app', 'Cursor.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Grok Desktop', 'Programs/Grok Build', 'Programs/cursor'])
      return false
    case 'trae':
      if (
        fs.existsSync(path.join(homeDir, '.trae'))
        || fs.existsSync(path.join(homeDir, '.trae-cn'))
      ) {
        return true
      }
      if (isMac) return hasMacApp(applicationsDir, 'Trae.app', 'Trae CN.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Trae', 'Programs/Trae CN'])
      return false
    case 'zed': {
      const zedCfg = isWin
        ? path.join(resolveWinAppData(homeDir, 'APPDATA', 'Roaming'), 'Zed')
        : path.join(homeDir, '.config', 'zed')
      if (fs.existsSync(path.join(zedCfg, 'settings.json'))) return true
      if (isMac) return hasMacApp(applicationsDir, 'Zed.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/Zed'])
      return false
    }
    case 'workbuddy-ai': {
      const wbRoaming = isWin
        ? path.join(resolveWinAppData(homeDir, 'APPDATA', 'Roaming'), 'WorkBuddy AI')
        : path.join(homeDir, '.config', 'WorkBuddy AI')
      if (fs.existsSync(path.join(homeDir, '.workbuddy-ai')) || fs.existsSync(wbRoaming)) return true
      if (isMac) return hasMacApp(applicationsDir, 'WorkBuddy AI.app')
      if (isWin) return hasWinSubpath(localAppData, ['Programs/WorkBuddy AI'])
      return false
    }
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
  const canonicalId = canonicalAppId(appId)
  const custom = customDirOf(pref, homeDir)
  const edition = String(pref?.edition || '').trim()

  switch (canonicalId) {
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
        // 自定义配置目录时将主 Skills 目录隔离到 customConfigDir/skills，默认路径保持 ~/.agents/skills 兼容历史安装
        skillsDir: custom ? path.join(dir, 'skills') : path.join(homeDir, '.agents', 'skills'),
        extraSkillsDirs: [path.join(dir, 'config', 'skills')],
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
    case 'devin-desktop': {
      const devinDir = path.join(homeDir, '.devin')
      const legacyWindsurfDir = path.join(homeDir, '.codeium', 'windsurf')
      const hasDevinActive = fs.existsSync(path.join(devinDir, 'mcp.json'))
        || fs.existsSync(path.join(devinDir, 'skills'))
      const hasLegacyWindsurf = fs.existsSync(path.join(legacyWindsurfDir, 'mcp_config.json'))
        || fs.existsSync(legacyWindsurfDir)
      const useLegacyWindsurf = !custom && !hasDevinActive && hasLegacyWindsurf
      const dir = custom || (useLegacyWindsurf ? legacyWindsurfDir : devinDir)
      const isWindsurfDir = useLegacyWindsurf || path.basename(dir).toLowerCase() === 'windsurf'
      const mcpFile = isWindsurfDir
        ? path.join(dir, 'mcp_config.json')
        : path.join(dir, 'mcp.json')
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
          ? path.join(resolveWinAppData(homeDir, 'APPDATA', 'Roaming'), 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings')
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
      const grokDir = path.join(homeDir, '.grok')
      const cursorDir = path.join(homeDir, '.cursor')
      const hasGrokActive = fs.existsSync(path.join(grokDir, 'mcp.json'))
        || fs.existsSync(path.join(grokDir, 'GROK.md'))
        || fs.existsSync(path.join(grokDir, 'skills'))
      const hasLegacyCursor = fs.existsSync(path.join(cursorDir, 'mcp.json'))
        || fs.existsSync(cursorDir)
      const useLegacyCursor = !custom && !hasGrokActive && hasLegacyCursor
      const dir = custom || (useLegacyCursor ? cursorDir : grokDir)
      const isCursorDir = useLegacyCursor || path.basename(dir).toLowerCase() === '.cursor'
      const mcpFile = path.join(dir, 'mcp.json')
      const promptFile = isCursorDir
        ? path.join(dir, 'rules', 'clawpanel-global.mdc')
        : path.join(dir, 'GROK.md')
      return {
        configDir: dir,
        primaryConfig: mcpFile,
        mcpFile,
        promptFile,
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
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
    case 'trae': {
      let dir = custom
      if (!dir) {
        const intlDir = path.join(homeDir, '.trae')
        const cnDir = path.join(homeDir, '.trae-cn')
        dir = (edition === 'cn' || (!edition && !fs.existsSync(intlDir) && fs.existsSync(cnDir)))
          ? cnDir
          : intlDir
      }
      const mcpFile = path.join(dir, 'mcp.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: path.join(dir, 'AGENTS.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'zed': {
      const defaultDir = process.platform === 'win32'
        ? path.join(resolveWinAppData(homeDir, 'APPDATA', 'Roaming'), 'Zed')
        : path.join(homeDir, '.config', 'zed')
      const dir = custom || defaultDir
      const settings = path.join(dir, 'settings.json')
      return { configDir: dir, settings, primaryConfig: settings, mcpFile: settings, promptFile: path.join(dir, 'rules.md'), skillsDir: null, extraSkillsDirs: [] }
    }
    case 'grok-cli': {
      const dir = custom || envPath('GROK_HOME') || path.join(homeDir, '.grok')
      const configToml = path.join(dir, 'config.toml')
      return {
        configDir: dir,
        configToml,
        authJson: path.join(dir, 'auth.json'),
        primaryConfig: configToml,
        secondaryFile: path.join(dir, 'auth.json'),
        mcpFile: path.join(dir, 'mcp.json'),
        promptFile: path.join(dir, 'GROK.md'),
        skillsDir: path.join(dir, 'skills'),
        extraSkillsDirs: [],
      }
    }
    case 'workbuddy-ai': {
      const dir = custom || path.join(homeDir, '.workbuddy-ai')
      const mcpFile = path.join(dir, 'mcp.json')
      return { configDir: dir, primaryConfig: mcpFile, mcpFile, promptFile: path.join(dir, 'AGENTS.md'), skillsDir: path.join(dir, 'skills'), extraSkillsDirs: [] }
    }
    case 'xintian-claw': {
      const dir = custom || path.join(homeDir, '.xintian-claw')
      let launchPath = ''
      let cliPath = ''
      if (process.platform === 'win32') {
        const localAppData = resolveWinAppData(homeDir, 'LOCALAPPDATA', 'Local')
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
