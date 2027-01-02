/**
 * Windows WSL2 发行版一键配置同步引擎（Node Web 端）
 * 与 Rust 端 `src-tauri/src/commands/switch/wsl.rs` 保持完整一致。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { planAppApply } from './adapters.js'
import { canonicalAppId, findCatalogApp, resolveAppPaths } from './catalog.js'
import { captureSnapshot, unifiedDiff, writeTextAtomic } from './snapshot.js'

const DEFAULT_WSL_APPS = ['claude-code', 'codex', 'gemini-cli', 'opencode', 'hermes']
const MAX_COPY_BYTES = 512 * 1024

export function validateWslDistroName(name) {
  const trimmed = String(name || '').trim()
  if (!trimmed || trimmed.length > 64) {
    throw new Error('WSL 发行版名称不能为空且不超过 64 个字符')
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`WSL 发行版名称包含非法字符: ${trimmed}`)
  }
  return trimmed
}

export function decodeWslOutput(buf) {
  if (!buf || !buf.length) return ''
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const hasBom = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe
  let oddNulls = 0
  for (let i = 1; i < bytes.length; i += 2) {
    if (bytes[i] === 0) oddNulls++
  }
  const looksUtf16 = hasBom || (bytes.length >= 4 && oddNulls >= Math.floor(bytes.length / 4))
  const text = looksUtf16
    ? bytes.subarray(hasBom ? 2 : 0).toString('utf16le')
    : bytes.toString('utf8')
  return text.replace(/\0/g, '').replace(/^\uFEFF/, '')
}

export function parseWslListOutput(buf) {
  const text = decodeWslOutput(buf)
  const distros = []
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const upper = trimmed.toUpperCase()
    if (upper.startsWith('NAME') || (upper.includes('STATE') && upper.includes('VERSION'))) {
      continue
    }
    const isDefault = trimmed.startsWith('*')
    const body = trimmed.replace(/^\*+/, '').trim()
    const cols = body.split(/\s+/).filter(Boolean)
    if (!cols.length) continue
    let name = ''
    try {
      name = validateWslDistroName(cols[0])
    } catch {
      continue
    }
    distros.push({
      name,
      state: cols[1] || '',
      version: cols[2] || '',
      isDefault,
      wslUncPrefix: `\\\\wsl.localhost\\${name}`,
    })
  }
  return distros
}

function validatePosixHomeSegments(homePosix) {
  const trimmed = String(homePosix || '').trim()
  if (!trimmed || trimmed.includes('\0') || !trimmed.startsWith('/')) {
    throw new Error(`无效的 WSL $HOME 路径: ${trimmed}`)
  }
  const segs = []
  for (const part of trimmed.split('/')) {
    if (!part || part === '.') continue
    if (part === '..' || part.includes('\\')) {
      throw new Error(`WSL $HOME 路径包含非法段: ${trimmed}`)
    }
    segs.push(part)
  }
  if (!segs.length) {
    throw new Error('不允许将根目录 `/` 直接作为 WSL $HOME')
  }
  return segs
}

export function buildWslUncHome(uncRoot, distro, homePosix) {
  const d = validateWslDistroName(distro)
  const segs = validatePosixHomeSegments(homePosix)
  return path.join(uncRoot, d, ...segs)
}

export function resolveWslUncTarget(uncHome, relPath) {
  const normalized = String(relPath || '').trim().replace(/\\/g, '/')
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) {
    throw new Error(`WSL 同步目标相对路径非法: ${relPath}`)
  }
  const segs = []
  for (const seg of normalized.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      throw new Error(`安全拦截：WSL 同步路径禁止 \`..\` 逃逸 (${relPath})`)
    }
    segs.push(seg)
  }
  const candidate = path.resolve(uncHome, ...segs)
  const homeRoot = path.resolve(uncHome)
  const rel = path.relative(homeRoot, candidate)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('安全拦截：WSL 同步目标超出用户主目录边界')
  }
  return candidate
}

function runWslHidden(args) {
  return execFileSync('wsl.exe', args, {
    timeout: 6000,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

function resolveDistroUncHome(distro) {
  const d = validateWslDistroName(distro)
  const stdout = runWslHidden(['-d', d, '--', 'sh', '-lc', 'printf %s "$HOME"'])
  const homePosix = decodeWslOutput(stdout).trim()
  const primary = buildWslUncHome('\\\\wsl.localhost', d, homePosix)
  if (fs.existsSync(primary)) return primary
  const legacy = buildWslUncHome('\\\\wsl$', d, homePosix)
  if (fs.existsSync(legacy)) return legacy
  return primary
}

export function planWslSyncIntoHome(store, { distro, uncHome, appIds = [], hostHome = os.homedir(), hostOpenclawDir = store.openclawDir } = {}) {
  validateWslDistroName(distro)
  const selected = []
  const rawList = Array.isArray(appIds) && appIds.length ? appIds : DEFAULT_WSL_APPS
  for (const raw of rawList) {
    const id = canonicalAppId(raw)
    if (findCatalogApp(id) && !selected.includes(id)) selected.push(id)
  }

  const uncHomeResolved = path.resolve(uncHome)
  const uncOpenclaw = path.join(uncHome, '.openclaw')
  const files = []
  const warnings = []

  const assertInsideUncHome = targetPath => {
    const rel = path.relative(uncHomeResolved, path.resolve(targetPath))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`安全拦截：WSL 计划路径 ${targetPath} 超出目标用户根目录 ${uncHome}`)
    }
  }

  for (const appId of selected) {
    const binding = store.getAppBinding(appId)
    const hasBinding = Boolean(
      binding && (String(binding.activeProviderId || '').trim() || binding.routeMode === 'router' || binding.routeMode === 'aggregate')
    )
    if (hasBinding) {
      if (binding.routeMode === 'router' || binding.routeMode === 'aggregate') {
        warnings.push(`${appId} 当前绑定本地路由模式 (127.0.0.1)，WSL2 若非 mirrored 网络建议切为直连渠道或宿主机网关 IP`)
      }
      try {
        const plan = planAppApply(
          store,
          {
            appId,
            routeMode: binding.routeMode,
            providerId: binding.activeProviderId,
            modelId: binding.activeModelId,
          },
          { homeDir: uncHome, openclawDir: uncOpenclaw }
        )
        if (Array.isArray(plan.warnings)) warnings.push(...plan.warnings)
        for (const pf of plan.files || []) {
          assertInsideUncHome(pf.path)
          files.push({
            appId,
            targetPath: pf.path,
            exists: pf.exists,
            changed: pf.changed,
            after: pf.after,
            diff: pf.diff,
            summary: pf.summary,
          })
        }
        continue
      } catch (err) {
        warnings.push(`${appId} 绑定渠道物化失败，回退尝试复制宿主配置: ${err?.message || err}`)
      }
    }

    const hostPref = store.getAppPreference(appId)
    const hostPaths = resolveAppPaths(appId, { homeDir: hostHome, openclawDir: hostOpenclawDir, pref: hostPref })
    const targetPaths = resolveAppPaths(appId, { homeDir: uncHome, openclawDir: uncOpenclaw, pref: null })
    for (const [src, dst, label] of [
      [hostPaths.primaryConfig, targetPaths.primaryConfig, '主配置文件'],
      [hostPaths.mcpFile, targetPaths.mcpFile, 'MCP 配置文件'],
    ]) {
      if (!src || !dst) continue
      if (files.some(f => f.targetPath === dst)) continue
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) continue
      if (fs.statSync(src).size > MAX_COPY_BYTES) {
        warnings.push(`${appId} 的 ${label} 超过 512KB 上限，已跳过复制`)
        continue
      }
      assertInsideUncHome(dst)
      const after = fs.readFileSync(src, 'utf8')
      const before = fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : ''
      const diff = unifiedDiff(path.basename(dst), before, after)
      files.push({
        appId,
        targetPath: dst,
        exists: fs.existsSync(dst),
        changed: before !== after,
        after,
        diff,
        summary: `从宿主机同步 ${appId} ${label} 至 WSL`,
      })
    }
  }

  return { files, warnings }
}

function serializePlanFiles(files) {
  return files.map(({ after: _after, ...rest }) => rest)
}

export function wslListDistros() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      reason: '仅 Windows 环境支持 WSL2 发行版配置同步',
      distros: [],
    }
  }
  try {
    const buf = runWslHidden(['--list', '--verbose'])
    return {
      supported: true,
      distros: parseWslListOutput(buf),
    }
  } catch (err) {
    return {
      supported: false,
      reason: String(err?.stderr ? decodeWslOutput(err.stderr) : (err?.message || err)),
      distros: [],
    }
  }
}

export function wslPlanSync(store, { distro = '', appIds = [] } = {}) {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      distro: '',
      files: [],
      warnings: ['当前非 Windows 环境，无法规划 WSL 同步'],
    }
  }
  const d = validateWslDistroName(distro)
  const uncHome = resolveDistroUncHome(d)
  const { files, warnings } = planWslSyncIntoHome(store, { distro: d, uncHome, appIds })
  return {
    supported: true,
    distro: d,
    uncHome,
    files: serializePlanFiles(files),
    warnings,
  }
}

export function wslApplySync(store, { distro = '', appIds = [] } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('当前非 Windows 环境，不支持执行 WSL 同步')
  }
  const d = validateWslDistroName(distro)
  const uncHome = resolveDistroUncHome(d)
  const { files, warnings } = planWslSyncIntoHome(store, { distro: d, uncHome, appIds })
  const homeRoot = path.resolve(uncHome)
  let appliedCount = 0
  const snapshotIds = []
  for (const f of files) {
    if (!f.changed && f.exists) continue
    const rel = path.relative(homeRoot, path.resolve(f.targetPath))
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('安全拦截：WSL 写入路径越界')
    }
    const snap = captureSnapshot(store, f.appId, f.targetPath, `wsl:${d}:${f.appId}`)
    snapshotIds.push(snap.id)
    writeTextAtomic(f.targetPath, f.after, { sensitive: true })
    appliedCount++
  }
  return {
    ok: true,
    supported: true,
    distro: d,
    uncHome,
    appliedCount,
    snapshotIds,
    files: serializePlanFiles(files),
    warnings,
  }
}
