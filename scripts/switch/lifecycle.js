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
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { APP_CATALOG, canAutoManage, findCatalogApp, resolveInstallMethod } from './catalog.js'
import { clearVersionCache, extractSemver, findBinaryInPath, readVersionFast } from './adapters.js'

export const LIFECYCLE_ACTIONS = Object.freeze(['install', 'upgrade', 'reinstall', 'uninstall'])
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

/**
 * 纯函数：把「应用 + 操作 + 环境事实」翻译为待执行的步骤清单。
 * - tolerateFailure：本步失败不中断（如重装前的预卸载）
 * - onlyIfPrevFailed：仅当上一步失败时才执行（如 uv tool upgrade 失败后回退 install --upgrade）
 */
export function buildLifecyclePlan(meta, action, { registry = '', pipRunner = '' } = {}) {
  if (!LIFECYCLE_ACTIONS.includes(action)) throw new Error(`未知生命周期操作: ${action}`)
  if (!meta || !canAutoManage(meta)) throw new Error(lifecycleUnsupportedMessage(meta, action))
  const method = resolveInstallMethod(meta)
  const pkg = meta.installPkg.replace(/@latest$/, '')

  if (method === 'npm') {
    const spec = `${pkg}@latest`
    const reg = sanitizeNpmRegistry(registry)
    const regArgs = reg ? ['--registry', reg] : []
    const install = extra => step('npm', ['install', '-g', spec, ...extra, ...regArgs])
    const steps = {
      install: [install([])],
      upgrade: [install([])],
      reinstall: [step('npm', ['uninstall', '-g', pkg], { tolerateFailure: true }), install(['--force'])],
      uninstall: [step('npm', ['uninstall', '-g', pkg])],
    }[action]
    return { method, package: pkg, spec, runner: 'npm', steps }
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
      uninstall: [step('uv', ['tool', 'uninstall', pkg])],
    }[action]
    return { method, package: pkg, spec: pkg, runner: 'uv', steps }
  }
  const pip = args => step(pipRunner, ['-m', 'pip', ...args])
  const steps = {
    install: [pip(['install', '--upgrade', pkg])],
    upgrade: [pip(['install', '--upgrade', pkg])],
    reinstall: [pip(['install', '--force-reinstall', '--no-cache-dir', pkg])],
    uninstall: [pip(['uninstall', '-y', pkg])],
  }[action]
  return { method, package: pkg, spec: pkg, runner: pipRunner, steps }
}

/** 按 uv → python3 → python → py 顺序探测可用的 pip 执行器（Python 需确认 pip 模块可用） */
export function detectPipRunner(env = process.env) {
  for (const bin of PIP_RUNNERS) {
    const args = bin === 'uv' ? ['--version'] : ['-m', 'pip', '--version']
    try {
      const r = spawnSync(bin, args, {
        env,
        stdio: 'ignore',
        timeout: RUNNER_PROBE_TIMEOUT_MS,
        windowsHide: true,
      })
      if (!r.error && r.status === 0) return bin
    } catch {}
  }
  return ''
}

function keepTail(buf, chunk) {
  const next = buf + chunk
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next
}

/** 真实执行单个步骤；Windows 上 npm 是 npm.cmd，经 cmd.exe /d /c 启动（参数均来自静态目录与已校验镜像，不含空格与元字符） */
export function runLifecycleStep(s, { env = process.env, onLine = null } = {}) {
  return new Promise(resolve => {
    const viaCmd = process.platform === 'win32' && s.program === 'npm'
    const file = viaCmd ? (process.env.ComSpec || 'cmd.exe') : s.program
    const args = viaCmd ? ['/d', '/c', 'npm', ...s.args] : s.args
    let stdout = ''
    let stderr = ''
    let outPending = ''
    let errPending = ''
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
    let child
    try {
      child = spawn(file, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      resolve({ ok: false, code: null, stdout: '', stderr: `启动 ${s.program} 失败: ${err.message}` })
      return
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => {
      stdout = keepTail(stdout, d)
      emitChunk(d, false)
    })
    child.stderr.on('data', d => {
      stderr = keepTail(stderr, d)
      emitChunk(d, true)
    })
    child.on('error', err => {
      flushPending()
      resolve({ ok: false, code: null, stdout, stderr: `启动 ${s.program} 失败: ${err.message}` })
    })
    child.on('close', code => {
      flushPending()
      resolve({ ok: code === 0, code, stdout, stderr })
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
  const raw = (rawStderr.trim() ? rawStderr : rawStdout).trim()
  const detail = raw.slice(-600)
  const target = action === 'uninstall' ? plan.package : plan.spec
  let msg = `${ACTION_LABEL[action]} ${target} 失败 (exit ${r.code ?? '?'}): ${detail}`
  // 必须对截断前的完整 stderr/stdout 匹配 PEP 668（Ubuntu/Debian 的完整提示超过 1000 字符，头部标记会被末尾 600 字符切掉）
  if (/externally-managed-environment|pep 668/i.test(`${rawStderr}\n${rawStdout}`)) {
    msg += '\n当前系统 Python 禁止全局 pip 安装，建议先安装 uv（https://docs.astral.sh/uv/）后重试'
  }
  return msg
}

function isUninstallStep(s) {
  return Array.isArray(s?.args) && s.args.includes('uninstall')
}

async function executeLifecycle(appId, action, opts, existingTaskId = null) {
  const {
    npmRegistry = '',
    env = process.env,
    runStep = runLifecycleStep,
    detectRunner = detectPipRunner,
    probeVersion = probeInstalledVersion,
    store = null,
  } = opts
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

  let plan
  try {
    plan = buildLifecyclePlan(meta, action, {
      registry: npmRegistry,
      pipRunner: needsPip ? detectRunner(env) : '',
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
            : `正在通过 ${plan.runner} 卸载 ${plan.package}…`,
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
      const r = await runStep(s, { env, onLine })
      if (!streamed) {
        if (r.stdout) appendProgressLogLines(taskId, r.stdout)
        if (r.stderr) appendProgressLogLines(taskId, r.stderr)
      }
      output = keepTail(output, `$ ${s.program} ${s.args.join(' ')}\n${r.stdout}${r.stderr}\n`)
      prevOk = r.ok
      if (!r.ok && !s.tolerateFailure) {
        const errMsg = describeFailure(action, plan, r)
        finishProgressTask(taskId, { ok: false, error: errMsg })
        throw new Error(errMsg)
      }
    }
  } finally {
    // 无论成败都清空版本缓存：失败的安装也可能已改动全局目录
    clearVersionCache()
  }

  setProgressPhase(taskId, {
    status: 'running',
    phase: 'verifying',
    percent: 92,
    basePercent: 92,
    stepLabel: '正在校验可执行文件与版本号…',
  })
  const probed = probeVersion(meta, env)
  recordLifecycleInstalledAt(store, id, action, probed.binaryPath)
  finishProgressTask(taskId, { ok: true, version: probed.version })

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
