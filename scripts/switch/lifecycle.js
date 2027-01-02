/**
 * 应用生命周期管理（Node Web 端）：安装 / 升级 / 重装 / 卸载
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/lifecycle.rs` 逐行对等：
 * 1. 包名只来自静态 `app-catalog.json` 的 installPkg，绝不接受调用方传入的任意字符串；
 * 2. 先用纯函数 `buildLifecyclePlan` 生成「步骤清单」，再由执行器逐步运行（测试只验证清单，绝不真装）；
 * 3. 所有生命周期操作经同一条队列串行执行，杜绝双击或并发导致的全局目录竞争；
 * 4. 只动包管理器，永不删除用户配置目录（~/.claude、~/.codex、~/.openclaw 等）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
  APP_CATALOG,
  allInstallPkgs,
  canAutoManage,
  detectInstallSource,
  findCatalogApp,
  resolveInstallMethod,
} from './catalog.js'
import { clearVersionCache, extractSemver, findBinaryInPath, readVersionFast } from './adapters.js'
import { getOutboundProxy } from './presets-net.js'

export { detectInstallSource }

export const LIFECYCLE_ACTIONS = Object.freeze(['install', 'upgrade', 'reinstall', 'uninstall'])
export const STEP_IDLE_TIMEOUT_MS = 180_000
export const STEP_HARD_TIMEOUT_MS = 600_000
const ACTION_LABEL = { install: '安装', upgrade: '升级', reinstall: '重新安装', uninstall: '卸载' }
const PIP_RUNNERS = ['uv', 'python3', 'python', 'py']
const OUTPUT_LIMIT = 64 * 1024
const RUNNER_PROBE_TIMEOUT_MS = 5000
const POST_LIFECYCLE_VERSION_PROBE_TIMEOUT_MS = 10_000
const PROGRESS_TTL_MS = 60_000
const PROGRESS_MAX_ENTRIES = 16
const PROGRESS_MAX_LOGS = 30
const PROGRESS_MAX_LINE_LEN = 500

// 剥离 ANSI CSI/OSC 转义序列
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export function stripAnsi(raw) {
  return String(raw || '').replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '')
}

let _progressSeq = 0
const _progressTasks = []

function pruneProgressTasks(nowMs = Date.now()) {
  for (let i = _progressTasks.length - 1; i >= 0; i--) {
    const t = _progressTasks[i]
    if (t.finishedAtMs !== null && nowMs - t.finishedAtMs > PROGRESS_TTL_MS) {
      _progressTasks.splice(i, 1)
    }
  }
}

function findProgressTask(taskId) {
  if (!taskId) return null
  return _progressTasks.find(t => t.id === taskId) || null
}

function createProgressTask(appId, appName, action, nowMs = Date.now()) {
  pruneProgressTasks(nowMs)
  while (_progressTasks.length >= PROGRESS_MAX_ENTRIES) {
    const finishedIdx = _progressTasks.findIndex(t => t.finishedAtMs !== null)
    _progressTasks.splice(finishedIdx >= 0 ? finishedIdx : 0, 1)
  }
  const iso = new Date(nowMs).toISOString()
  _progressSeq += 1
  const task = {
    id: `lc-${nowMs}-${_progressSeq}`,
    appId,
    appName: appName || appId,
    action,
    status: 'queued',
    phase: 'queued',
    percent: 3,
    basePercent: 3,
    stepLabel: '正在排队等待前序操作完成…',
    recentLogs: [],
    startedAt: iso,
    updatedAt: iso,
    finishedAt: '',
    startedAtMs: nowMs,
    phaseStartedAtMs: nowMs,
    finishedAtMs: null,
    error: '',
  }
  _progressTasks.push(task)
  return task.id
}

function setProgressPhase(taskId, { status, phase, percent, basePercent, stepLabel }, nowMs = Date.now()) {
  const task = findProgressTask(taskId)
  if (!task) return
  if (status) task.status = status
  if (phase && phase !== task.phase) {
    task.phase = phase
    task.phaseStartedAtMs = nowMs
  }
  if (Number.isFinite(basePercent)) {
    task.basePercent = Math.max(task.basePercent, basePercent)
  }
  if (Number.isFinite(percent)) {
    task.percent = Math.max(task.percent, Math.min(100, Math.round(percent)))
  }
  if (stepLabel) task.stepLabel = stepLabel
  task.updatedAt = new Date(nowMs).toISOString()
}

function applyOutputMilestone(task, cleanLine, nowMs) {
  if (task.status !== 'running') return
  if (!['downloading', 'installing', 'uninstalling'].includes(task.phase)) return
  const lower = cleanLine.toLowerCase()
  let nextPhase = null
  let targetPct = null
  let label = ''

  if (task.phase === 'uninstalling') {
    if (lower.includes('removed ') || lower.includes('uninstalled ') || lower.includes('successfully uninstalled')) {
      targetPct = task.action === 'uninstall' ? 78 : 28
      label = '正在清理旧版本文件…'
    }
  } else {
    // npm milestones
    if (lower.includes('idealtree')) {
      nextPhase = 'downloading'
      targetPct = 36
      label = '正在解析 npm 依赖树…'
    } else if (lower.includes('reify') || lower.includes('http fetch')) {
      nextPhase = 'downloading'
      targetPct = 52
      label = '正在下载并解压 npm 依赖包…'
    } else if (lower.includes('added ') || lower.includes('changed ') || lower.includes('up to date')) {
      nextPhase = 'installing'
      targetPct = 82
      label = '正在完成 npm 包安装与链接…'
    } else if (lower.includes('resolved ')) {
      // uv milestones
      nextPhase = 'downloading'
      targetPct = 38
      label = '正在解析 Python 依赖…'
    } else if (lower.includes('downloading ')) {
      // uv & pip downloading
      nextPhase = 'downloading'
      targetPct = 55
      label = '正在下载依赖包…'
    } else if (lower.includes('prepared ')) {
      nextPhase = 'installing'
      targetPct = 68
      label = '正在准备构建环境…'
    } else if (lower.includes('installed ')) {
      nextPhase = 'installing'
      targetPct = 84
      label = '正在完成工具安装与环境配置…'
    } else if (lower.includes('collecting ')) {
      // pip milestones
      nextPhase = 'downloading'
      targetPct = 38
      label = '正在收集依赖包…'
    } else if (lower.includes('building wheel') || lower.includes('preparing metadata')) {
      nextPhase = 'installing'
      targetPct = 66
      label = '正在编译构建依赖包…'
    } else if (lower.includes('installing collected')) {
      nextPhase = 'installing'
      targetPct = 76
      label = '正在安装已下载的依赖包…'
    } else if (lower.includes('successfully installed')) {
      nextPhase = 'installing'
      targetPct = 84
      label = '正在完成工具安装…'
    }
  }

  if (nextPhase && nextPhase !== task.phase) {
    task.phase = nextPhase
  }
  if (targetPct !== null) {
    task.percent = Math.max(task.percent, Math.min(84, targetPct))
  }
  if (label) {
    task.stepLabel = label
  }
  task.updatedAt = new Date(nowMs).toISOString()
}

export function appendProgressLogLines(taskId, rawText, nowMs = Date.now()) {
  const task = findProgressTask(taskId)
  if (!task || !rawText) return
  const parts = stripAnsi(rawText).split(/\r?\n|\r/)
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const clipped = trimmed.length > PROGRESS_MAX_LINE_LEN
      ? trimmed.slice(0, PROGRESS_MAX_LINE_LEN)
      : trimmed
    task.recentLogs.push(clipped)
    if (task.recentLogs.length > PROGRESS_MAX_LOGS) {
      task.recentLogs.splice(0, task.recentLogs.length - PROGRESS_MAX_LOGS)
    }
    applyOutputMilestone(task, clipped, nowMs)
  }
  task.updatedAt = new Date(nowMs).toISOString()
}

function finishProgressTask(taskId, { ok, version = '', error = '' }, nowMs = Date.now()) {
  const task = findProgressTask(taskId)
  if (!task) return
  const iso = new Date(nowMs).toISOString()
  const label = ACTION_LABEL[task.action] || task.action
  task.finishedAt = iso
  task.finishedAtMs = nowMs
  task.updatedAt = iso
  if (ok) {
    task.status = 'done'
    task.phase = 'done'
    task.percent = 100
    const cleanVer = String(version || '').trim().replace(/^v/i, '')
    task.stepLabel = cleanVer ? `${label}完成（v${cleanVer}）` : `${label}完成`
    task.error = ''
  } else {
    task.status = 'error'
    task.phase = 'error'
    task.percent = Math.min(99, Math.max(task.percent, 5))
    task.stepLabel = `${label}失败`
    task.error = String(error || '未知错误')
  }
}

/** 获取当前进行中与最近 60s 内已结束的生命周期任务快照（含单调平滑时间推进保底） */
export function getLifecycleProgress(nowMs = Date.now()) {
  pruneProgressTasks(nowMs)
  let activeCount = 0
  const tasks = _progressTasks.map(t => {
    const isActive = t.status === 'queued' || t.status === 'running'
    if (isActive) activeCount += 1
    if (
      t.status === 'running'
      && (t.phase === 'downloading' || t.phase === 'installing' || (t.phase === 'uninstalling' && t.action === 'uninstall'))
    ) {
      const elapsedSec = Math.max(0, (nowMs - t.phaseStartedAtMs) / 1000)
      const floorPct = Math.min(82, t.basePercent + Math.floor(elapsedSec * 1.8))
      if (floorPct > t.percent) {
        t.percent = floorPct
      }
    }
    const elapsedMs = t.finishedAtMs !== null
      ? Math.max(0, t.finishedAtMs - t.startedAtMs)
      : Math.max(0, nowMs - t.startedAtMs)
    return {
      id: t.id,
      appId: t.appId,
      appName: t.appName,
      action: t.action,
      status: t.status,
      phase: t.phase,
      percent: t.percent,
      stepLabel: t.stepLabel,
      recentLogs: t.recentLogs.slice(),
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
      finishedAt: t.finishedAt,
      elapsedMs,
      error: t.error,
    }
  })
  return { tasks, activeCount }
}

/** 仅用于测试重置进度缓冲区 */
export function resetLifecycleProgressForTest() {
  _progressTasks.length = 0
}

/** 生命周期操作成功后同步更新 app_preferences.installed_at */
export function recordLifecycleInstalledAt(store, appId, action, binaryPath = '') {
  if (!store || typeof store.setAppInstalledAt !== 'function') return
  const id = String(appId || '').trim()
  if (!id) return
  const meta = findCatalogApp(id)
  const catalogIdx = APP_CATALOG.findIndex(m => m.id === id)
  const defaults = {
    defaultVisible: meta ? meta.defaultVisible !== false : true,
    defaultSortOrder: catalogIdx >= 0 ? (catalogIdx + 1) * 10 : 100,
  }
  if (action === 'install' || action === 'upgrade' || action === 'reinstall') {
    store.setAppInstalledAt(id, new Date().toISOString(), defaults)
  } else if (action === 'uninstall' && !String(binaryPath || '').trim()) {
    store.setAppInstalledAt(id, '', defaults)
  }
}

/** 自定义 npm 镜像仅接受 http(s)://主机[:端口][/路径]，拒绝空白、查询串与一切 shell 元字符 */
export function sanitizeNpmRegistry(raw) {
  const value = String(raw || '').trim()
  return /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]*)?$/.test(value) ? value : ''
}

/** 不支持一键管理时的中文指引（与 Rust 端文案一致） */
export function lifecycleUnsupportedMessage(meta, action) {
  const label = ACTION_LABEL[action] || action
  const url = String(meta?.downloadUrl || '')
  if (action === 'uninstall') {
    return `${meta.name} 不是通过 npm / pip 安装的命令行工具，无法一键卸载：请在系统「设置 → 应用」（Windows）或「应用程序」文件夹（macOS）中卸载`
  }
  if (resolveInstallMethod(meta) === 'wizard') {
    return `${meta.name} 不支持一键${label}，请进入其专属安装向导完成${label}${url ? `（官方项目：${url}）` : ''}`
  }
  return `${meta.name} 不支持一键${label}，请前往官方下载页${label}：${url || '暂无官方链接'}`
}

function step(program, args, { tolerateFailure = false, onlyIfPrevFailed = false } = {}) {
  return { program, args, tolerateFailure, onlyIfPrevFailed }
}

/** 检测当前机器已安装的 OpenClaw 是否为中文版（@qingchencloud/openclaw-zh） */
export function isOpenClawZhInstalled({ version = '', binaryPath = '', env = process.env } = {}) {
  const rawVer = String(version || '').trim()
  if (rawVer.toLowerCase().includes('-zh')) return true
  const rawBin = String(binaryPath || '').trim()
  const binNorm = rawBin.replace(/\\/g, '/').toLowerCase()
  if (binNorm.includes('@qingchencloud/openclaw-zh')) return true
  // 若既无版本号也无有效可执行路径（例如 preinstall 失败留下的空目录/残留），绝不误判为已安装中文版
  if (!rawBin && !rawVer) return false

  const candidates = []
  const pushPrefix = p => {
    const clean = String(p || '').trim()
    if (!clean) return
    candidates.push(path.join(clean, 'node_modules', '@qingchencloud', 'openclaw-zh'))
    candidates.push(path.join(clean, 'lib', 'node_modules', '@qingchencloud', 'openclaw-zh'))
  }
  pushPrefix(env.NPM_CONFIG_PREFIX || env.npm_config_prefix)
  if (rawBin) {
    const binDir = path.dirname(rawBin)
    candidates.push(path.join(binDir, 'node_modules', '@qingchencloud', 'openclaw-zh'))
    candidates.push(path.join(binDir, '..', 'lib', 'node_modules', '@qingchencloud', 'openclaw-zh'))
  }
  if (env.APPDATA) {
    pushPrefix(path.join(env.APPDATA, 'npm'))
  }
  const home = env.HOME || env.USERPROFILE || os.homedir()
  if (home) {
    pushPrefix(path.join(home, '.npm-global'))
  }
  if (process.platform !== 'win32') {
    candidates.push('/usr/local/lib/node_modules/@qingchencloud/openclaw-zh')
    candidates.push('/opt/homebrew/lib/node_modules/@qingchencloud/openclaw-zh')
  }
  for (const dir of candidates) {
    try {
      const pkgFile = path.join(dir, 'package.json')
      if (fs.statSync(pkgFile).isFile()) return true
    } catch {}
  }
  return false
}

/**
 * 纯函数：把「应用 + 操作 + 环境事实」翻译为待执行的步骤清单。
 * - tolerateFailure：本步失败不中断（如重装前的预卸载、多管理器兜底卸载）
 * - onlyIfPrevFailed：仅当上一步失败时才执行（如 uv tool upgrade 失败后回退 install --upgrade）
 */
export function buildLifecyclePlan(
  meta,
  action,
  {
    registry = '',
    pipRunner = '',
    pipRunners = null,
    targetPkg = '',
    extraNpmManagers = null,
  } = {},
) {
  if (!LIFECYCLE_ACTIONS.includes(action)) throw new Error(`未知生命周期操作: ${action}`)
  if (!meta || !canAutoManage(meta)) throw new Error(lifecycleUnsupportedMessage(meta, action))
  const method = resolveInstallMethod(meta)
  const allPkgs = allInstallPkgs(meta)
  const cleanOverride = String(targetPkg || '').trim().replace(/@latest$/, '')
  const pkg = (cleanOverride && allPkgs.includes(cleanOverride))
    ? cleanOverride
    : meta.installPkg.replace(/@latest$/, '')

  if (method === 'npm') {
    const spec = `${pkg}@latest`
    const reg = sanitizeNpmRegistry(registry)
    const regArgs = reg ? ['--registry', reg] : []
    const install = extra => step('npm', ['install', '-g', spec, ...extra, ...regArgs])
    if (action === 'uninstall') {
      const extraMgrs = Array.isArray(extraNpmManagers)
        ? Array.from(new Set(extraNpmManagers.filter(m => m === 'pnpm' || m === 'bun')))
        : []
      const multi = allPkgs.length * (1 + extraMgrs.length) > 1
      const steps = []
      for (const p of allPkgs) {
        steps.push(step('npm', ['uninstall', '-g', p], { tolerateFailure: multi }))
      }
      for (const mgr of extraMgrs) {
        for (const p of allPkgs) {
          steps.push(step(mgr, ['remove', '-g', p], { tolerateFailure: true }))
        }
      }
      return { method, package: pkg, spec, runner: 'npm', steps }
    }
    const steps = {
      install: [install([])],
      upgrade: [install([])],
      reinstall: [step('npm', ['uninstall', '-g', pkg], { tolerateFailure: true }), install(['--force'])],
    }[action]
    return { method, package: pkg, spec, runner: 'npm', steps }
  }

  if (action === 'uninstall') {
    const runners = (Array.isArray(pipRunners) && pipRunners.length)
      ? Array.from(new Set(pipRunners.map(r => String(r || '').trim()).filter(Boolean)))
      : (pipRunner ? [pipRunner] : [])
    if (!runners.length) {
      throw new Error(`未检测到 uv 或 Python 3（python3 / python / py），无法自动${ACTION_LABEL[action]} ${pkg}：请先安装 uv 或 Python 3，或参考 ${meta.downloadUrl || 'https://docs.astral.sh/uv/'}`)
    }
    const multi = runners.length > 1
    const steps = runners.map(r => {
      if (r === 'uv') return step('uv', ['tool', 'uninstall', pkg], { tolerateFailure: multi })
      if (r === 'pipx') return step('pipx', ['uninstall', pkg], { tolerateFailure: multi })
      return step(r, ['-m', 'pip', 'uninstall', '-y', pkg], { tolerateFailure: multi })
    })
    return { method, package: pkg, spec: pkg, runner: runners[0], steps }
  }

  if (!pipRunner) {
    throw new Error(`未检测到 uv 或 Python 3（python3 / python / py），无法自动${ACTION_LABEL[action]} ${pkg}：请先安装 uv 或 Python 3，或参考 ${meta.downloadUrl || 'https://docs.astral.sh/uv/'}`)
  }
  if (pipRunner === 'uv') {
    const py = meta.pythonVersion ? ['--python', meta.pythonVersion] : []
    const steps = {
      install: [step('uv', ['tool', 'install', '--upgrade', ...py, pkg])],
      upgrade: [
        step('uv', ['tool', 'upgrade', pkg], { tolerateFailure: true }),
        step('uv', ['tool', 'install', '--upgrade', ...py, pkg], { onlyIfPrevFailed: true }),
      ],
      reinstall: [step('uv', ['tool', 'install', '--reinstall', ...py, pkg])],
    }[action]
    return { method, package: pkg, spec: pkg, runner: 'uv', steps }
  }
  const pip = args => step(pipRunner, ['-m', 'pip', ...args])
  const steps = {
    install: [pip(['install', '--upgrade', pkg])],
    upgrade: [pip(['install', '--upgrade', pkg])],
    reinstall: [pip(['install', '--force-reinstall', '--no-cache-dir', pkg])],
  }[action]
  return { method, package: pkg, spec: pkg, runner: pipRunner, steps }
}

function probeToolExists(bin, args = ['--version'], env = process.env) {
  try {
    const viaCmd = process.platform === 'win32' && (bin === 'npm' || bin === 'pnpm')
    const file = viaCmd ? (env.ComSpec || process.env.ComSpec || 'cmd.exe') : bin
    const cmdArgs = viaCmd ? ['/d', '/c', bin, ...args] : args
    const r = spawnSync(file, cmdArgs, {
      env,
      stdio: 'ignore',
      timeout: RUNNER_PROBE_TIMEOUT_MS,
      windowsHide: true,
    })
    return !r.error && r.status === 0
  } catch {
    return false
  }
}

/** 按 uv → python3 → python → py 顺序探测可用的 pip 执行器（Python 需确认 pip 模块可用） */
export function detectPipRunner(env = process.env) {
  for (const bin of PIP_RUNNERS) {
    const args = bin === 'uv' ? ['--version'] : ['-m', 'pip', '--version']
    if (probeToolExists(bin, args, env)) return bin
  }
  return ''
}

/** 卸载 pip 应用时探测本机全部可用 Python 工具管理器（uv + pipx + 首个可用 python -m pip） */
export function detectAllPipRunners(env = process.env) {
  const runners = []
  if (probeToolExists('uv', ['--version'], env)) runners.push('uv')
  if (probeToolExists('pipx', ['--version'], env)) runners.push('pipx')
  for (const py of ['python3', 'python', 'py']) {
    if (probeToolExists(py, ['-m', 'pip', '--version'], env)) {
      runners.push(py)
      break
    }
  }
  return runners
}

/** 根据当前 binaryPath 探测是否需要追加 pnpm / bun 全局卸载步骤 */
export function detectExtraNpmManagers(binaryPath, meta, env = process.env) {
  const src = detectInstallSource(binaryPath, meta, { env }).source
  if (src === 'pnpm' && probeToolExists('pnpm', ['--version'], env)) return ['pnpm']
  if (src === 'bun' && probeToolExists('bun', ['--version'], env)) return ['bun']
  return []
}

/** Windows 专属安全兜底：npm uninstall 后若 node_modules/<pkg> 已删除但 npm 前缀目录内仍残留孤立 shim，安全清理 */
export function cleanupOrphanedWindowsNpmShims(meta, preBinaryPath, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || !meta?.binary || !preBinaryPath) return []
  const binDir = path.dirname(preBinaryPath)
  const normDir = binDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const knownPrefixes = [
    env.NPM_CONFIG_PREFIX,
    env.npm_config_prefix,
    env.APPDATA ? path.join(env.APPDATA, 'npm') : '',
  ]
    .map(p => String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
    .filter(Boolean)

  const nodeModulesDir = path.join(binDir, 'node_modules')
  let hasNodeModules = false
  try {
    hasNodeModules = fs.statSync(nodeModulesDir).isDirectory()
  } catch {}
  const isNpmPrefix = knownPrefixes.includes(normDir)
    || (detectInstallSource(preBinaryPath, meta, { env }).source === 'npm' && hasNodeModules)
  if (!isNpmPrefix) return []

  // 若任一受托管包仍存在于 node_modules，则绝不删除 shim
  for (const pkg of allInstallPkgs(meta)) {
    const pkgDir = path.join(nodeModulesDir, ...pkg.split('/'))
    try {
      if (fs.existsSync(pkgDir)) return []
    } catch {}
  }

  const removed = []
  for (const ext of ['.cmd', '.ps1']) {
    const candidate = path.join(binDir, `${meta.binary}${ext}`)
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.unlinkSync(candidate)
        removed.push(candidate)
      }
    } catch {}
  }
  const posixShim = path.join(binDir, meta.binary)
  try {
    const st = fs.statSync(posixShim)
    if (st.isFile() && st.size <= 8192) {
      const text = fs.readFileSync(posixShim, 'utf8')
      if (text.includes('node_modules')) {
        fs.unlinkSync(posixShim)
        removed.push(posixShim)
      }
    }
  } catch {}
  return removed
}

function keepTail(buf, chunk) {
  const next = buf + chunk
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next
}

function readPanelConfigBestEffort(openclawDir = '') {
  const dir = String(openclawDir || '').trim() || path.join(os.homedir(), '.openclaw')
  try {
    const raw = fs.readFileSync(path.join(dir, 'clawpanel.json'), 'utf8').replace(/^\uFEFF/, '')
    const doc = JSON.parse(raw)
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {}
  } catch {
    return {}
  }
}

function findEnvKeyCaseInsensitive(envObj, target) {
  const low = target.toLowerCase()
  return Object.keys(envObj).find(k => k.toLowerCase() === low) || null
}

/** 构造生命周期子进程执行环境：增强 PATH + switch.db 代理优先回退 networkProxy + PyPI 镜像 */
export function buildLifecycleExecEnv(baseEnv = process.env, { store = null, openclawDir = '' } = {}) {
  const out = { ...(baseEnv || {}) }
  const home = String(out.HOME || out.USERPROFILE || os.homedir()).trim() || os.homedir()
  const pathKey = findEnvKeyCaseInsensitive(out, 'PATH') || 'PATH'
  const rawPath = String(out[pathKey] || '')
  const explicitEmptyPath = findEnvKeyCaseInsensitive(out, 'PATH') !== null && rawPath === ''

  if (!explicitEmptyPath) {
    const parts = rawPath ? rawPath.split(path.delimiter).filter(Boolean) : []
    const seen = new Set(parts.map(p => (process.platform === 'win32' ? p.toLowerCase() : p)))
    const pushIfExists = dir => {
      const clean = String(dir || '').trim()
      if (!clean) return
      const key = process.platform === 'win32' ? clean.toLowerCase() : clean
      if (seen.has(key)) return
      try {
        if (fs.statSync(clean).isDirectory()) {
          seen.add(key)
          parts.push(clean)
        }
      } catch {}
    }
    for (const d of isolatedBinDirs(out)) pushIfExists(d)
    pushIfExists(path.join(home, '.local', 'bin'))
    pushIfExists(path.join(home, '.volta', 'bin'))
    pushIfExists(path.join(home, '.npm-global', 'bin'))
    if (process.platform === 'win32') {
      const appData = String(out.APPDATA || process.env.APPDATA || '').trim()
      if (appData) pushIfExists(path.join(appData, 'npm'))
      const localAppData = String(out.LOCALAPPDATA || process.env.LOCALAPPDATA || '').trim()
      if (localAppData) pushIfExists(path.join(localAppData, 'Programs', 'nodejs'))
      const pf = String(out.ProgramFiles || process.env.ProgramFiles || '').trim()
      if (pf) pushIfExists(path.join(pf, 'nodejs'))
    } else {
      if (process.platform === 'darwin') pushIfExists('/opt/homebrew/bin')
      pushIfExists('/usr/local/bin')
    }
    if (pathKey !== 'PATH') delete out[pathKey]
    out.PATH = parts.join(path.delimiter)
  }

  const effectiveOpenclawDir = String(openclawDir || store?.openclawDir || '').trim()
    || path.join(home, '.openclaw')
  const panelCfg = readPanelConfigBestEffort(effectiveOpenclawDir)

  // 代理注入优先级：switch.db outbound_proxy（enabled=true） > clawpanel.json networkProxy
  let proxyUrl = ''
  let noProxy = ''
  const dbProxy = store
    ? (typeof store.getMetaJson === 'function' ? getOutboundProxy(store) : null)
    : null
  if (dbProxy?.enabled && String(dbProxy.url || '').trim()) {
    proxyUrl = String(dbProxy.url).trim()
    noProxy = String(dbProxy.noProxy || 'localhost,127.0.0.1,::1').trim()
  } else if (panelCfg.networkProxy) {
    const np = panelCfg.networkProxy
    proxyUrl = typeof np === 'string'
      ? np.trim()
      : (np && typeof np === 'object' ? String(np.url || '').trim() : '')
    if (proxyUrl) {
      noProxy = String((np && typeof np === 'object' && np.noProxy) || 'localhost,127.0.0.1,::1').trim()
    }
  }
  if (proxyUrl) {
    out.HTTP_PROXY = proxyUrl
    out.HTTPS_PROXY = proxyUrl
    out.http_proxy = proxyUrl
    out.https_proxy = proxyUrl
    if (noProxy) {
      out.NO_PROXY = noProxy
      out.no_proxy = noProxy
    }
  }

  const pypiMirror = String(panelCfg.pypiMirror || '').trim()
  if (pypiMirror) {
    if (!out.UV_DEFAULT_INDEX) out.UV_DEFAULT_INDEX = pypiMirror
    if (!out.PIP_INDEX_URL) out.PIP_INDEX_URL = pypiMirror
  }
  return out
}

function killLifecycleProcessTree(child) {
  if (!child) return
  if (process.platform === 'win32') {
    if (child.pid) {
      try {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 3000,
        })
      } catch {}
    }
    try { child.kill('SIGKILL') } catch {}
  } else {
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
    try { child.kill('SIGKILL') } catch {}
  }
  try { child.stdout?.destroy() } catch {}
  try { child.stderr?.destroy() } catch {}
}

/** 真实执行单个步骤；支持 180s 空闲超时与 600s 单步硬超时，超时干净销毁整棵进程树防死锁 */
export function runLifecycleStep(
  s,
  {
    env = process.env,
    onLine = null,
    idleTimeoutMs = STEP_IDLE_TIMEOUT_MS,
    hardTimeoutMs = STEP_HARD_TIMEOUT_MS,
  } = {}
) {
  return new Promise(resolve => {
    const viaCmd = process.platform === 'win32' && (s.program === 'npm' || s.program === 'pnpm')
    const file = viaCmd ? (process.env.ComSpec || 'cmd.exe') : s.program
    const args = viaCmd ? ['/d', '/c', s.program, ...s.args] : s.args
    let stdout = ''
    let stderr = ''
    let outPending = ''
    let errPending = ''
    let settled = false
    let idleTimer = null
    let hardTimer = null
    let forceCloseTimer = null
    let timeoutReason = ''

    const emitChunk = (chunk, isErr) => {
      if (typeof onLine !== 'function') return
      const pending = (isErr ? errPending : outPending) + chunk
      const parts = pending.split(/\r?\n|\r/)
      const rest = parts.pop() || ''
      if (isErr) errPending = rest
      else outPending = rest
      for (const line of parts) {
        if (line) onLine(line)
      }
    }
    const flushPending = () => {
      if (typeof onLine !== 'function') return
      if (outPending.trim()) onLine(outPending)
      if (errPending.trim()) onLine(errPending)
      outPending = ''
      errPending = ''
    }
    const clearTimers = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
      if (forceCloseTimer) { clearTimeout(forceCloseTimer); forceCloseTimer = null }
    }
    const finish = result => {
      if (settled) return
      settled = true
      clearTimers()
      flushPending()
      resolve(result)
    }

    let child
    try {
      child = spawn(file, args, {
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      finish({ ok: false, code: null, stdout: '', stderr: `启动 ${s.program} 失败: ${err.message}` })
      return
    }

    const triggerTimeout = reason => {
      if (settled || timeoutReason) return
      timeoutReason = reason
      stderr = keepTail(stderr, `${stderr && !stderr.endsWith('\n') ? '\n' : ''}${reason}\n`)
      killLifecycleProcessTree(child)
      // 若孙进程仍继承了管道句柄，兜底强制结算防止整条串行队列永久挂死
      forceCloseTimer = setTimeout(() => {
        finish({ ok: false, code: null, stdout, stderr })
      }, 200)
    }

    const resetIdleTimer = () => {
      if (settled || timeoutReason) return
      if (idleTimer) clearTimeout(idleTimer)
      if (idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs)) {
        idleTimer = setTimeout(() => {
          const secs = Math.max(1, Math.round(idleTimeoutMs / 1000))
          triggerTimeout(`步骤执行空闲超时：${s.program} 已连续 ${secs}s 无输出`)
        }, idleTimeoutMs)
      }
    }

    resetIdleTimer()
    if (hardTimeoutMs > 0 && Number.isFinite(hardTimeoutMs)) {
      hardTimer = setTimeout(() => {
        const secs = Math.max(1, Math.round(hardTimeoutMs / 1000))
        triggerTimeout(`步骤执行硬超时：${s.program} 总耗时超过 ${secs}s`)
      }, hardTimeoutMs)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => {
      resetIdleTimer()
      stdout = keepTail(stdout, d)
      emitChunk(d, false)
    })
    child.stderr.on('data', d => {
      resetIdleTimer()
      stderr = keepTail(stderr, d)
      emitChunk(d, true)
    })
    child.on('error', err => {
      finish({ ok: false, code: null, stdout, stderr: `启动 ${s.program} 失败: ${err.message}` })
    })
    child.on('close', code => {
      if (timeoutReason) {
        finish({ ok: false, code: null, stdout, stderr })
      } else {
        finish({ ok: code === 0, code, stdout, stderr })
      }
    })
  })
}

/** 隔离环境下（NPM_CONFIG_PREFIX / UV_TOOL_BIN_DIR）优先探测的可执行目录 */
export function isolatedBinDirs(env = process.env, platform = process.platform) {
  const dirs = []
  const prefix = String(env.NPM_CONFIG_PREFIX || env.npm_config_prefix || '').trim()
  if (prefix) dirs.push(platform === 'win32' ? prefix : path.join(prefix, 'bin'))
  const uvBin = String(env.UV_TOOL_BIN_DIR || '').trim()
  if (uvBin) dirs.push(uvBin)
  return dirs
}

/** 操作完成后重新定位可执行文件并读取版本（卸载后若仍能找到，说明系统中还有其它来源的副本） */
export function probeInstalledVersion(meta, env = process.env) {
  if (!meta?.binary) return { binaryPath: '', version: '' }
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
  let binaryPath = ''
  for (const dir of isolatedBinDirs(env)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${meta.binary}${ext}`)
      try {
        if (fs.statSync(candidate).isFile()) { binaryPath = candidate; break }
      } catch {}
    }
    if (binaryPath) break
  }
  if (!binaryPath) {
    binaryPath = findBinaryInPath(meta.binary, { homeDir: env.HOME || env.USERPROFILE || undefined }) || ''
  }
  // 刚完成安装/重装后（尤其是 uv/Python 虚拟环境首次冷启动）--version 耗时常超过 2.5s，此处放宽到 10s
  const raw = binaryPath ? readVersionFast(binaryPath, ['--version'], POST_LIFECYCLE_VERSION_PROBE_TIMEOUT_MS) : ''
  return { binaryPath, version: extractSemver(raw) || raw }
}

function describeFailure(action, plan, r) {
  const rawStderr = String(r.stderr || '')
  const rawStdout = String(r.stdout || '')
  const combinedRaw = `${rawStderr}\n${rawStdout}`
  const raw = (rawStderr.trim() ? rawStderr : rawStdout).trim()
  // 去掉 npm 尾部冗余的日志文件提示行，避免关键报错（如 Node 版本要求）被 600 字符截断
  const cleaned = raw
    .split(/\r?\n/)
    .filter(line => !/A complete log of this run can be found in:/i.test(line))
    .join('\n')
    .trim() || raw
  const detail = cleaned.slice(-600)
  const target = action === 'uninstall' ? plan.package : plan.spec
  let msg = `${ACTION_LABEL[action]} ${target} 失败 (exit ${r.code ?? '?'}): ${detail}`
  // 必须对截断前的完整 stderr/stdout 匹配 PEP 668（Ubuntu/Debian 的完整提示超过 1000 字符，头部标记会被末尾 600 字符切掉）
  if (/externally-managed-environment|pep 668/i.test(combinedRaw)) {
    msg += '\n当前系统 Python 禁止全局 pip 安装，建议先安装 uv（https://docs.astral.sh/uv/）后重试'
  }
  // 匹配 Node.js 版本不兼容报错（如 OpenClaw preinstall 的 requires Node >=24.16.0 <25 || >=26.1.0 或 npm EBADENGINE）
  if (/requires\s+node\b|ebadengine|unsupported engine/i.test(combinedRaw)) {
    const reqMatch = combinedRaw.match(/requires\s+node\s+([^\r\n.]+)/i)
    const reqText = reqMatch ? `（要求 Node ${reqMatch[1].trim()}）` : ''
    msg += `\n当前本机 Node.js 版本不满足该工具运行要求${reqText}，请升级 Node.js（https://nodejs.org/）后重试`
  }
  return msg
}

function isUninstallStep(s) {
  return Array.isArray(s?.args) && (s.args.includes('uninstall') || s.args.includes('remove'))
}

async function executeLifecycle(appId, action, opts, existingTaskId = null) {
  const {
    npmRegistry = '',
    env: rawEnv = process.env,
    runStep = runLifecycleStep,
    detectRunner = detectPipRunner,
    detectPipRunners = null,
    detectExtraManagers = null,
    preProbe = null,
    probeVersion = probeInstalledVersion,
    store = null,
    openclawDir = '',
    idleTimeoutMs = STEP_IDLE_TIMEOUT_MS,
    hardTimeoutMs = STEP_HARD_TIMEOUT_MS,
  } = opts
  const env = buildLifecycleExecEnv(rawEnv, { store, openclawDir })
  const id = String(appId || '').trim()
  const meta = findCatalogApp(id)
  if (!meta) throw new Error(`未知工具: ${id}`)
  if (!LIFECYCLE_ACTIONS.includes(action)) throw new Error(`未知生命周期操作: ${action}`)
  if (!canAutoManage(meta)) throw new Error(lifecycleUnsupportedMessage(meta, action))

  const taskId = existingTaskId || createProgressTask(id, meta.name, action)
  const method = resolveInstallMethod(meta)
  const needsPip = method === 'pip'
  setProgressPhase(taskId, {
    status: 'running',
    phase: 'preparing',
    percent: 8,
    basePercent: 8,
    stepLabel: `正在准备 ${needsPip ? 'Python / uv' : 'npm'} 运行环境…`,
  })

  const pre = action !== 'install'
    ? (typeof preProbe === 'function' ? preProbe(meta, env) : probeVersion(meta, env))
    : { binaryPath: '', version: '' }
  const preBinaryPath = String(pre?.binaryPath || '')
  const preVersion = String(pre?.version || '')

  let targetPkg = ''
  if (method === 'npm' && id === 'openclaw' && (action === 'upgrade' || action === 'reinstall')) {
    if (isOpenClawZhInstalled({ version: preVersion, binaryPath: preBinaryPath, env })) {
      targetPkg = '@qingchencloud/openclaw-zh'
    }
  }
  const extraNpmManagers = (method === 'npm' && action === 'uninstall')
    ? (typeof detectExtraManagers === 'function'
      ? detectExtraManagers(preBinaryPath, meta, env)
      : detectExtraNpmManagers(preBinaryPath, meta, env))
    : []

  let pipRunner = ''
  let pipRunners = null
  if (needsPip) {
    if (action === 'uninstall') {
      if (typeof detectPipRunners === 'function') {
        pipRunners = detectPipRunners(env)
      } else if (opts.detectRunner) {
        const single = detectRunner(env)
        pipRunners = single ? [single] : []
      } else {
        pipRunners = detectAllPipRunners(env)
      }
    } else {
      pipRunner = detectRunner(env)
    }
  }

  let plan
  try {
    plan = buildLifecyclePlan(meta, action, {
      registry: npmRegistry,
      pipRunner,
      pipRunners,
      targetPkg,
      extraNpmManagers,
    })
  } catch (err) {
    finishProgressTask(taskId, { ok: false, error: err?.message || String(err) })
    throw err
  }

  setProgressPhase(taskId, {
    status: 'running',
    phase: 'preparing',
    percent: 12,
    basePercent: 12,
    stepLabel: `正在准备 ${plan.runner} 运行环境…`,
  })

  let output = ''
  let prevOk = true
  let anyStepSucceeded = false
  let firstToleratedError = ''
  try {
    for (const s of plan.steps) {
      if (s.onlyIfPrevFailed && prevOk) continue
      if (isUninstallStep(s)) {
        const base = action === 'reinstall' ? 18 : 35
        setProgressPhase(taskId, {
          status: 'running',
          phase: 'uninstalling',
          percent: base,
          basePercent: base,
          stepLabel: action === 'reinstall'
            ? `正在卸载旧版本 ${plan.package}…`
            : `正在通过 ${s.program} 卸载 ${plan.package}…`,
        })
      } else {
        const base = action === 'reinstall' ? 30 : 25
        setProgressPhase(taskId, {
          status: 'running',
          phase: 'installing',
          percent: base,
          basePercent: base,
          stepLabel: `正在通过 ${plan.runner} ${ACTION_LABEL[action]} ${plan.spec}…`,
        })
      }

      let streamed = false
      const onLine = line => {
        streamed = true
        appendProgressLogLines(taskId, line)
      }
      const r = await runStep(s, { env, onLine, idleTimeoutMs, hardTimeoutMs })
      if (!streamed) {
        if (r.stdout) appendProgressLogLines(taskId, r.stdout)
        if (r.stderr) appendProgressLogLines(taskId, r.stderr)
      }
      output = keepTail(output, `$ ${s.program} ${s.args.join(' ')}\n${r.stdout}${r.stderr}\n`)
      prevOk = r.ok
      if (r.ok) {
        anyStepSucceeded = true
      } else if (!s.tolerateFailure) {
        const errMsg = describeFailure(action, plan, r)
        finishProgressTask(taskId, { ok: false, error: errMsg })
        throw new Error(errMsg)
      } else if (!firstToleratedError) {
        firstToleratedError = describeFailure(action, plan, r)
      }
    }
  } finally {
    // 无论成败都清空版本缓存：失败的安装也可能已改动全局目录
    clearVersionCache()
  }

  if (action === 'uninstall' && method === 'npm' && preBinaryPath) {
    cleanupOrphanedWindowsNpmShims(meta, preBinaryPath, env)
  }

  setProgressPhase(taskId, {
    status: 'running',
    phase: 'verifying',
    percent: 92,
    basePercent: 92,
    stepLabel: '正在校验可执行文件与版本号…',
  })
  const probed = probeVersion(meta, env)
  if (action === 'uninstall' && !anyStepSucceeded && firstToleratedError && probed.binaryPath) {
    finishProgressTask(taskId, { ok: false, error: firstToleratedError })
    throw new Error(firstToleratedError)
  }

  const remainingBinaryPath = action === 'uninstall' ? String(probed.binaryPath || '') : ''
  const fullyRemoved = action === 'uninstall' ? !remainingBinaryPath : false
  const remSrc = remainingBinaryPath
    ? detectInstallSource(remainingBinaryPath, meta, { env })
    : { source: '', label: '' }
  const remainingSource = remainingBinaryPath ? remSrc.source : ''
  const remainingSourceLabel = remainingBinaryPath ? remSrc.label : ''
  const remainingHint = remainingBinaryPath
    ? `已执行包管理器卸载，但本机仍检测到其他来源的程序副本：${remainingBinaryPath}（${remSrc.label}），因此该工具仍处于可用状态；请通过对应安装方式或系统应用管理彻底卸载。`
    : ''

  recordLifecycleInstalledAt(store, id, action, probed.binaryPath)
  finishProgressTask(taskId, { ok: true, version: action === 'uninstall' ? '' : probed.version })

  return {
    ok: true,
    appId: id,
    action,
    method: plan.method,
    runner: plan.runner,
    package: plan.package,
    spec: plan.spec,
    configPreserved: true,
    version: probed.version,
    binaryPath: probed.binaryPath,
    fullyRemoved,
    remainingBinaryPath,
    remainingSource,
    remainingSourceLabel,
    remainingHint,
    output: output.slice(-2000),
  }
}

let lifecycleQueue = Promise.resolve()

/** 对外入口：所有生命周期操作串行排队执行 */
export function runAppLifecycle(appId, action, opts = {}) {
  const id = String(appId || '').trim()
  const meta = findCatalogApp(id)
  const taskId = meta && LIFECYCLE_ACTIONS.includes(action) && canAutoManage(meta)
    ? createProgressTask(id, meta.name, action)
    : null
  const run = lifecycleQueue.then(() => executeLifecycle(appId, action, opts, taskId))
  lifecycleQueue = run.catch(() => {})
  return run
}
