/**
 * 声明式多开实例工作区引擎（Node Web 端）
 * 与 Rust 端 `src-tauri/src/commands/switch/instances.rs` 保持完全一致的数据契约与安全红线。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { findBinaryInPath, planAppApply } from './adapters.js'
import { canonicalAppId, findCatalogApp, resolveAppPaths } from './catalog.js'
import { writeTextAtomic } from './snapshot.js'
import { openTerminalWithEnv } from './terminal.js'

const BLOCKED_INSTANCE_ENV = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'SYSTEMROOT',
])

const FORBIDDEN_SHELL_SNIPPETS = [';', '&&', '||', '|', '`', '$(', '>', '<', '\r', '\n', '\0']

function genInstanceId() {
  return `inst-${crypto.randomBytes(4).toString('hex')}`
}

export function validateInstanceId(raw) {
  const id = String(raw || '').trim()
  if (!id) return genInstanceId()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw new Error('实例 ID 仅支持 1~64 位字母、数字、连字符或下划线')
  }
  return id
}

export function validateInstanceEnv(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const clean = {}
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = String(rawKey || '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`非法环境变量名: ${key}`)
    }
    if (BLOCKED_INSTANCE_ENV.has(key.toUpperCase())) {
      throw new Error(`出于安全限制，禁止在多开实例中覆盖系统环境变量: ${key}`)
    }
    const strVal = String(rawVal ?? '')
    if (strVal.includes('\0')) {
      throw new Error(`环境变量 ${key} 包含非法空字符`)
    }
    clean[key] = strVal.replace(/[\r\n\0]/g, '')
  }
  return clean
}

export function validateInstanceArgs(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    const arg = String(item ?? '').trim()
    if (!arg) continue
    if (/[\0\r\n]/.test(arg)) {
      throw new Error('启动参数不能包含控制字符或换行符')
    }
    out.push(arg)
  }
  return out
}

function validateProfileDir(raw, defaultDir) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return defaultDir
  if (trimmed.includes('\0')) {
    throw new Error('实例配置目录路径包含非法字符')
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error('自定义实例目录必须为绝对路径')
  }
  const segs = trimmed.split(/[\\/]+/)
  if (segs.includes('..')) {
    throw new Error('实例配置目录不允许包含 `..` 路径跳转')
  }
  return trimmed
}

function instancesAppRoot(openclawDir, appId) {
  return path.join(openclawDir, 'clawpanel', 'instances', appId)
}

function isStrictlyInside(parentDir, childDir) {
  try {
    const canonParent = fs.realpathSync(parentDir)
    const canonChild = fs.realpathSync(childDir)
    if (canonParent === canonChild) return false
    const rel = path.relative(canonParent, canonChild)
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
  } catch {
    return false
  }
}

function effectiveCustomConfigDir(appId, profileDir) {
  return appId === 'gemini-cli' ? path.join(profileDir, '.gemini') : profileDir
}

function materializeInstanceConfig(store, rec, opts = {}) {
  const meta = findCatalogApp(rec.appId)
  if (!meta) throw new Error(`未知应用: ${rec.appId}`)
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir

  fs.mkdirSync(rec.profileDir, { recursive: true })
  if (process.platform !== 'win32') {
    try { fs.chmodSync(rec.profileDir, 0o700) } catch {}
  }

  if (!String(rec.providerId || '').trim() || !meta.capabilities?.provider) {
    return []
  }

  const customCfgDir = effectiveCustomConfigDir(meta.id, rec.profileDir)
  fs.mkdirSync(customCfgDir, { recursive: true })

  const plan = planAppApply(
    store,
    {
      appId: meta.id,
      routeMode: rec.routeMode || 'direct',
      providerId: rec.providerId,
      modelId: rec.modelId || '',
    },
    { homeDir, openclawDir, customConfigDir: customCfgDir }
  )

  const normRoot = path.resolve(rec.profileDir)
  const written = []
  for (const file of plan.files || []) {
    const resolvedFile = path.resolve(file.path)
    const rel = path.relative(normRoot, resolvedFile)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`安全拦截：实例配置路径越界（${file.path} 超出 ${rec.profileDir}）`)
    }
    writeTextAtomic(resolvedFile, file.after, { sensitive: true })
    written.push(file.path)
  }
  return written
}

export function isPidRunning(pid) {
  const n = Math.trunc(Number(pid || 0))
  if (!Number.isFinite(n) || n <= 1) return false
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${n}`, '/NH'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      const target = String(n)
      return String(out || '')
        .split(/\r?\n/)
        .some(line => line.trim().split(/\s+/).includes(target))
    } catch {
      return false
    }
  }
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function terminatePid(pid) {
  const n = Math.trunc(Number(pid || 0))
  if (!Number.isFinite(n) || n <= 1) return false
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 3500,
      windowsHide: true,
    })
    return res.status === 0
  }
  try {
    process.kill(n, 'SIGTERM')
    return true
  } catch {
    return false
  }
}

function toInstanceView(rec, running) {
  const meta = findCatalogApp(rec.appId)
  const spec = meta?.instanceSpec || {}
  return {
    ...rec,
    running: Boolean(running),
    instanceKind: String(spec.kind || ''),
    envVar: String(spec.envVar || ''),
    flag: String(spec.flag || ''),
  }
}

export function listInstances(store, { appId = '' } = {}) {
  const filter = String(appId || '').trim() ? canonicalAppId(appId) : ''
  const rows = store.listAppInstances(filter)
  const instances = rows.map(rec => {
    const running = isPidRunning(rec.lastPid)
    if (rec.lastPid > 0 && !running) {
      store.updateAppInstanceRuntime(rec.id, 0, '')
      rec.lastPid = 0
    }
    return toInstanceView(rec, running)
  })
  return { instances }
}

export function saveInstance(store, input = {}, opts = {}) {
  const appId = canonicalAppId(input?.appId)
  const meta = findCatalogApp(appId)
  if (!meta) throw new Error(`未知工具: ${input?.appId || ''}`)
  const spec = meta.instanceSpec
  if (!spec || !spec.kind) {
    throw new Error(`${meta.name} 暂不支持声明式多开隔离`)
  }
  const id = validateInstanceId(input?.id)
  const name = String(input?.name || '').trim()
  if (!name) throw new Error('实例名称不能为空')

  const openclawDir = opts.openclawDir || store.openclawDir
  const defaultDir = path.join(instancesAppRoot(openclawDir, appId), id)
  const profileDir = validateProfileDir(input?.profileDir, defaultDir)
  const extraEnv = validateInstanceEnv(input?.extraEnv)
  const extraArgs = validateInstanceArgs(input?.extraArgs)
  const existing = store.getAppInstance(id)
  const launchMode = input?.launchMode === 'gui' || (!input?.launchMode && spec.kind === 'user-data-dir')
    ? 'gui'
    : 'terminal'

  const rec = {
    id,
    appId,
    name,
    profileDir,
    providerId: String(input?.providerId || '').trim(),
    modelId: String(input?.modelId || '').trim(),
    routeMode: String(input?.routeMode || '').trim() || 'direct',
    extraArgs,
    extraEnv,
    launchMode,
    pinned: Boolean(input?.pinned),
    lastPid: existing?.lastPid || 0,
    lastStartedAt: existing?.lastStartedAt || '',
    updatedAt: new Date().toISOString(),
  }

  const materializedFiles = materializeInstanceConfig(store, rec, opts)
  const saved = store.upsertAppInstance(rec)
  const running = isPidRunning(saved.lastPid)
  return {
    ok: true,
    instance: toInstanceView(saved, running),
    materializedFiles,
  }
}

export function deleteInstance(store, { id = '', deleteProfileDir = false } = {}, opts = {}) {
  const key = String(id || '').trim()
  if (!key) throw new Error('实例 ID 不能为空')
  const existing = store.getAppInstance(key)
  if (!existing) throw new Error(`未找到多开实例: ${key}`)

  if (deleteProfileDir) {
    const openclawDir = opts.openclawDir || store.openclawDir
    const sandboxRoot = instancesAppRoot(openclawDir, existing.appId)
    if (fs.existsSync(existing.profileDir)) {
      const lst = fs.lstatSync(existing.profileDir)
      if (lst.isSymbolicLink()) {
        throw new Error('安全拦截：拒绝删除符号链接多开目录')
      }
      if (!fs.existsSync(sandboxRoot) || !isStrictlyInside(sandboxRoot, existing.profileDir)) {
        throw new Error(`安全拦截：仅允许自动删除受管沙盒目录（${sandboxRoot}）内的隔离目录`)
      }
      fs.rmSync(existing.profileDir, { recursive: true, force: true })
    }
  }

  if (existing.lastPid > 1 && isPidRunning(existing.lastPid)) {
    terminatePid(existing.lastPid)
  }
  const ok = store.deleteAppInstance(key)
  return { ok, id: key, deletedProfileDir: Boolean(deleteProfileDir) }
}

function quoteCliArgForShell(s) {
  if (process.platform === 'win32') {
    return /[\s'"]/.test(s) ? `'${String(s).replace(/'/g, "''")}'` : String(s)
  }
  return `'${String(s).replace(/'/g, "'\\''")}'`
}

export function launchInstance(store, { id = '' } = {}, opts = {}) {
  const key = String(id || '').trim()
  const rec = store.getAppInstance(key)
  if (!rec) throw new Error(`未找到多开实例: ${key}`)
  const meta = findCatalogApp(rec.appId)
  if (!meta) throw new Error(`未知工具: ${rec.appId}`)
  const spec = meta.instanceSpec
  if (!spec || !spec.kind) throw new Error(`${meta.name} 不支持多开启动`)

  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir

  materializeInstanceConfig(store, rec, opts)
  const safeEnv = validateInstanceEnv(rec.extraEnv)
  const safeArgs = validateInstanceArgs(rec.extraArgs)
  const startedAt = new Date().toISOString()
  let pid = 0

  if (spec.kind === 'user-data-dir') {
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir })
    const exeCandidate = (paths.launchPath && fs.existsSync(paths.launchPath))
      ? paths.launchPath
      : (meta.binary ? findBinaryInPath(meta.binary, { homeDir }) : '')
    if (!exeCandidate) {
      throw new Error(`未检测到 ${meta.name} 客户端可执行文件，请先安装`)
    }
    const flag = String(spec.flag || '').trim() || '--user-data-dir'
    const env = Object.keys(safeEnv).length ? { ...process.env, ...safeEnv } : process.env
    const child = (process.platform === 'darwin' && exeCandidate.endsWith('.app'))
      ? spawn('open', ['-n', '-a', exeCandidate, '--args', flag, rec.profileDir, ...safeArgs], {
        detached: true,
        stdio: 'ignore',
        env,
      })
      : spawn(exeCandidate, [flag, rec.profileDir, ...safeArgs], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env,
      })
    child.on('error', () => {})
    child.unref()
    pid = Number(child.pid || 0)
  } else {
    for (const a of safeArgs) {
      if (FORBIDDEN_SHELL_SNIPPETS.some(tok => a.includes(tok))) {
        throw new Error(`终端模式启动参数包含不允许的元字符: ${a}`)
      }
    }
    const launchEnv = {}
    if (spec.envVar) launchEnv[spec.envVar] = rec.profileDir
    if (meta.id === 'opencode') {
      launchEnv.OPENCODE_CONFIG_DIR = rec.profileDir
      launchEnv.XDG_CONFIG_HOME = rec.profileDir
    }
    Object.assign(launchEnv, safeEnv)
    const bin = String(meta.binary || '').trim() || meta.id
    const cmdStr = [bin, ...safeArgs.map(quoteCliArgForShell)].join(' ')
    const termRes = openTerminalWithEnv(store, {
      command: cmdStr,
      cwd: rec.profileDir,
      env: launchEnv,
    })
    pid = Number(termRes?.pid || 0)
  }

  store.updateAppInstanceRuntime(rec.id, pid, startedAt)
  const updated = store.getAppInstance(rec.id) || rec
  return {
    ok: true,
    pid,
    instance: toInstanceView(updated, isPidRunning(updated.lastPid)),
  }
}

export function stopInstance(store, { id = '' } = {}) {
  const key = String(id || '').trim()
  const rec = store.getAppInstance(key)
  if (!rec) throw new Error(`未找到多开实例: ${key}`)
  const pid = Number(rec.lastPid || 0)
  if (!Number.isFinite(pid) || pid <= 1) {
    store.updateAppInstanceRuntime(key, 0, '')
    return { ok: true, id: key, stopped: false, pid: 0 }
  }
  const stopped = isPidRunning(pid) ? terminatePid(pid) : false
  store.updateAppInstanceRuntime(key, 0, '')
  return { ok: true, id: key, stopped, pid }
}

export function instanceStatus(store, { id = '' } = {}) {
  const key = String(id || '').trim()
  const rec = store.getAppInstance(key)
  if (!rec) throw new Error(`未找到多开实例: ${key}`)
  const running = isPidRunning(rec.lastPid)
  if (rec.lastPid > 0 && !running) {
    store.updateAppInstanceRuntime(key, 0, '')
    rec.lastPid = 0
  }
  return {
    id: rec.id,
    appId: rec.appId,
    running,
    pid: rec.lastPid,
    lastStartedAt: rec.lastStartedAt,
    profileDir: rec.profileDir,
  }
}
