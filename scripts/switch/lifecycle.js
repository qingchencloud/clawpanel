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
import { canAutoManage, findCatalogApp, resolveInstallMethod } from './catalog.js'
import { clearVersionCache, extractSemver, findBinaryInPath, readVersionFast } from './adapters.js'

export const LIFECYCLE_ACTIONS = Object.freeze(['install', 'upgrade', 'reinstall', 'uninstall'])
const ACTION_LABEL = { install: '安装', upgrade: '升级', reinstall: '重新安装', uninstall: '卸载' }
const PIP_RUNNERS = ['uv', 'python3', 'python', 'py']
const OUTPUT_LIMIT = 64 * 1024
const RUNNER_PROBE_TIMEOUT_MS = 5000
const POST_LIFECYCLE_VERSION_PROBE_TIMEOUT_MS = 10_000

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
export function runLifecycleStep(s, { env = process.env } = {}) {
  return new Promise(resolve => {
    const viaCmd = process.platform === 'win32' && s.program === 'npm'
    const file = viaCmd ? (process.env.ComSpec || 'cmd.exe') : s.program
    const args = viaCmd ? ['/d', '/c', 'npm', ...s.args] : s.args
    let stdout = ''
    let stderr = ''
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
    child.stdout.on('data', d => { stdout = keepTail(stdout, d.toString()) })
    child.stderr.on('data', d => { stderr = keepTail(stderr, d.toString()) })
    child.on('error', err => resolve({ ok: false, code: null, stdout, stderr: `启动 ${s.program} 失败: ${err.message}` }))
    child.on('close', code => resolve({ ok: code === 0, code, stdout, stderr }))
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

async function executeLifecycle(appId, action, opts) {
  const {
    npmRegistry = '',
    env = process.env,
    runStep = runLifecycleStep,
    detectRunner = detectPipRunner,
    probeVersion = probeInstalledVersion,
  } = opts
  const id = String(appId || '').trim()
  const meta = findCatalogApp(id)
  if (!meta) throw new Error(`未知工具: ${id}`)
  const needsPip = canAutoManage(meta) && resolveInstallMethod(meta) === 'pip'
  const plan = buildLifecyclePlan(meta, action, {
    registry: npmRegistry,
    pipRunner: needsPip ? detectRunner(env) : '',
  })

  let output = ''
  let prevOk = true
  try {
    for (const s of plan.steps) {
      if (s.onlyIfPrevFailed && prevOk) continue
      const r = await runStep(s, { env })
      output = keepTail(output, `$ ${s.program} ${s.args.join(' ')}\n${r.stdout}${r.stderr}\n`)
      prevOk = r.ok
      if (!r.ok && !s.tolerateFailure) throw new Error(describeFailure(action, plan, r))
    }
  } finally {
    // 无论成败都清空版本缓存：失败的安装也可能已改动全局目录
    clearVersionCache()
  }
  const probed = probeVersion(meta, env)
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
  const run = lifecycleQueue.then(() => executeLifecycle(appId, action, opts))
  lifecycleQueue = run.catch(() => {})
  return run
}
