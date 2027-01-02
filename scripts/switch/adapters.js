/**
 * 17 大 AI CLI / IDE / 受管引擎统一适配器（Node Web 端）
 *
 * 元数据与跨平台路径统一由 `catalog.js`（读取 `scripts/switch/app-catalog.json`）驱动，
 * 严格遵循「Dry-run Diff 预览 -> 原子快照备份 -> 精准 Patch -> 回读校验 -> 失败自动回滚」闭环。
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { captureSnapshot, restoreSnapshot, unifiedDiff, writeTextAtomic } from './snapshot.js'
import { formatTomlKey, patchTomlDocument, readSimpleToml } from './toml-patch.js'
import { scanEnvConflicts } from './env-check.js'
import { proxyAwareRequest, resolveOfficialProvider, validateOutboundUrl } from './presets-net.js'
import { streamCheckProvider } from './probe.js'

const _require = createRequire(import.meta.url)
let _yamlMod
function getYamlLib() {
  if (_yamlMod !== undefined) return _yamlMod
  try {
    _yamlMod = _require('yaml')
  } catch {
    _yamlMod = null
  }
  return _yamlMod
}
import {
  APP_CATALOG,
  allInstallPkgs,
  appLifecycleFlags,
  canonicalAppId,
  detectDesktopAppInstalled,
  detectInstallSource,
  findCatalogApp,
  legacyAppAliases,
  resolveAppPaths,
  resolveInstallMethod,
} from './catalog.js'

export { APP_CATALOG, resolveAppPaths }

const WIN_EXE_EXT_PRIORITY = ['.exe', '.com', '.cmd', '.bat']
const VERSION_CACHE_TTL_MS = 20_000
const VERSION_PROBE_TIMEOUT_MS = 5000
const VERSION_CACHE = new Map()

/** 安装 / 升级 / 重装 / 卸载后清空版本与占位脚本探测缓存，保证下一次状态检测读到真实结果 */
export function clearVersionCache() {
  VERSION_CACHE.clear()
}

const WIN_PROGRAM_SUBDIRS = {
  qoder: ['Qoder\\bin', 'Qoder\\resources\\app\\bin'],
  kimi: ['Kimi Code\\bin', 'Kimi Code\\resources\\app\\bin'],
  zcode: ['ZCode\\bin', 'ZCode\\resources\\app\\bin'],
  opencode: ['@opencode-aidesktop\\resources\\app\\bin', 'OpenCode\\bin'],
  openclaw: ['OpenClaw'],
  devin: ['Devin\\bin', 'Devin Desktop\\bin'],
  grok: ['Grok Desktop\\bin', 'Grok Build\\bin', 'Grok\\bin'],
  windsurf: ['Windsurf\\bin'],
  cursor: ['cursor\\resources\\app\\bin'],
  kiro: ['Kiro\\bin', 'Kiro\\resources\\app\\bin'],
  codebuddy: ['CodeBuddy\\bin', 'WorkBuddy\\bin'],
}

/** Windows `where` 候选列表按 `.exe > .com > .cmd > .bat` 严格排序选择，彻底忽略无扩展名 POSIX sh 脚本 */
export function selectWindowsBinary(candidates = []) {
  const cleaned = (Array.isArray(candidates) ? candidates : [])
    .map(s => String(s || '').trim())
    .filter(Boolean)
  for (const ext of WIN_EXE_EXT_PRIORITY) {
    const match = cleaned.find(p => p.toLowerCase().endsWith(ext))
    if (match) return match
  }
  return null
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isDirEntry(parentDir, entry) {
  if (entry.isDirectory()) return true
  if (entry.isSymbolicLink()) {
    try {
      return fs.statSync(path.join(parentDir, entry.name)).isDirectory()
    } catch {
      return false
    }
  }
  return false
}

function collectWindowsFallbackDirs(binName, homeDir = os.homedir()) {
  const dirs = []
  const pushDir = d => {
    const clean = String(d || '').trim()
    if (clean && !dirs.includes(clean)) dirs.push(clean)
  }
  pushDir(path.join(homeDir, '.local', 'bin'))
  const appData = String(process.env.APPDATA || '').trim()
  if (appData) pushDir(path.join(appData, 'npm'))
  const npmPrefix = String(process.env.NPM_CONFIG_PREFIX || '').trim()
  if (npmPrefix) pushDir(npmPrefix)
  pushDir(path.join(homeDir, '.npm-global'))
  pushDir(path.join(homeDir, '.npm-global', 'bin'))
  pushDir(path.join(homeDir, '.volta', 'bin'))

  const localAppData = String(process.env.LOCALAPPDATA || '').trim()
  if (localAppData) {
    pushDir(path.join(localAppData, 'Microsoft', 'WinGet', 'Links'))
    const programs = path.join(localAppData, 'Programs')
    // 仅探测 CLI bin 子目录，避免将 Electron 桌面端 GUI 主程序（如 Kimi.exe / ZCode.exe）误识别为 CLI
    pushDir(path.join(programs, binName, 'bin'))
    pushDir(path.join(programs, binName, 'resources', 'app', 'bin'))
    for (const rel of WIN_PROGRAM_SUBDIRS[binName.toLowerCase()] || []) {
      pushDir(path.join(programs, rel))
    }
    if (binName.toLowerCase() === 'xtcli') {
      pushDir(path.join(localAppData, '心甜Claw'))
    }
  }
  if (binName.toLowerCase() === 'qoder') {
    for (const envKey of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const pf = String(process.env[envKey] || '').trim()
      if (pf) pushDir(path.join(pf, 'Qoder IDE', 'bin'))
    }
  }
  return dirs
}

function findWindowsFallbackBinary(binName, homeDir = os.homedir()) {
  const dirs = collectWindowsFallbackDirs(binName, homeDir)
  const lower = binName.toLowerCase()
  const hasExplicitExt = WIN_EXE_EXT_PRIORITY.some(ext => lower.endsWith(ext))
  if (hasExplicitExt) {
    for (const dir of dirs) {
      const candidate = path.join(dir, binName)
      if (isRegularFile(candidate)) return candidate
    }
    return null
  }
  for (const ext of WIN_EXE_EXT_PRIORITY) {
    for (const dir of dirs) {
      const candidate = path.join(dir, `${binName}${ext}`)
      if (isRegularFile(candidate)) return candidate
    }
  }
  return null
}

export function findBinaryInPath(binName, opts = {}) {
  const cleanName = String(binName || '').trim()
  if (!cleanName) return null
  const homeDir = opts.homeDir || os.homedir()
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('where', [cleanName], {
        encoding: 'utf8',
        timeout: VERSION_PROBE_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      if (r.stdout) {
        const picked = selectWindowsBinary(String(r.stdout).split(/\r?\n/))
        if (picked) return picked
      }
    } catch {}
    return findWindowsFallbackBinary(cleanName, homeDir)
  }
  try {
    const out = execFileSync('which', [cleanName], {
      encoding: 'utf8',
      timeout: VERSION_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean)
    if (first) return first
  } catch {}
  const localBin = path.join(homeDir, '.local', 'bin', cleanName)
  return isRegularFile(localBin) ? localBin : null
}

function buildVersionCacheKey(binPath) {
  let cacheKey = binPath
  try {
    const st = fs.statSync(binPath)
    cacheKey = `${binPath}|${st.mtimeMs}|${st.size}`
  } catch {}
  return cacheKey
}

function probeCommandOutput(binPath, args = ['--version'], timeoutMs = VERSION_PROBE_TIMEOUT_MS, extraEnv = null) {
  if (!binPath) return { ok: false, status: null, stdout: '', stderr: '' }
  try {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)
    const cmd = isWinCmd ? (process.env.ComSpec || 'cmd.exe') : binPath
    const cmdArgs = isWinCmd ? ['/d', '/c', binPath, ...args] : args
    const r = spawnSync(cmd, cmdArgs, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    })
    return {
      ok: !r.error && r.status === 0,
      status: r.status,
      stdout: String(r.stdout || ''),
      stderr: String(r.stderr || ''),
    }
  } catch {
    return { ok: false, status: null, stdout: '', stderr: '' }
  }
}

/** 拦截 Qoder IDE 附带的假 CLI 占位脚本（退出码 127 且提示 not installed） */
export function isBrokenCliStub(appId, binPath) {
  if (appId !== 'qoder-cli' || !binPath) return false
  const cacheKey = `stub|${buildVersionCacheKey(binPath)}`
  const now = Date.now()
  const cached = VERSION_CACHE.get(cacheKey)
  if (cached && now < cached.expiresAt) {
    return cached.version === '1'
  }
  const r = probeCommandOutput(binPath, ['--version'], VERSION_PROBE_TIMEOUT_MS)
  const combined = `${r.stdout}\n${r.stderr}`
  const isStub = !r.ok && (r.status === 127 || /not installed/i.test(combined))
  if (VERSION_CACHE.size > 256) VERSION_CACHE.clear()
  VERSION_CACHE.set(cacheKey, { version: isStub ? '1' : '0', expiresAt: now + VERSION_CACHE_TTL_MS })
  return isStub
}

/** Windows PE ProductVersion/FileVersion 兜底读取（仅当 CLI 与缓存均不可用时触发，结果带缓存） */
function readWindowsExeVersionFast(exePath) {
  if (process.platform !== 'win32' || !exePath || !isRegularFile(exePath)) return ''
  const cacheKey = `pever|${buildVersionCacheKey(exePath)}`
  const now = Date.now()
  const cached = VERSION_CACHE.get(cacheKey)
  if (cached && now < cached.expiresAt) {
    return cached.version
  }
  let version = ''
  const psScript = '$v=(Get-Item -LiteralPath $env:CLAWPANEL_PE_TARGET).VersionInfo; if($v.ProductVersion){$v.ProductVersion}elseif($v.FileVersion){$v.FileVersion}'
  const r = probeCommandOutput(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    2000,
    { CLAWPANEL_PE_TARGET: exePath }
  )
  if (r.ok) {
    version = extractSemver(r.stdout.trim())
  }
  if (VERSION_CACHE.size > 256) VERSION_CACHE.clear()
  VERSION_CACHE.set(cacheKey, { version, expiresAt: now + VERSION_CACHE_TTL_MS })
  return version
}

/** 当慢启动 npm CLI（如低配 Linux 上的 gemini-cli）执行 `--version` 超时时，从邻近 package.json 毫秒级兜底读取版本号 */
export function readNpmPackageVersionFallback(binPath, meta) {
  if (!binPath || !meta || resolveInstallMethod(meta) !== 'npm') return ''
  const pkgs = allInstallPkgs(meta)
  if (!pkgs.length) return ''
  const binDir = path.dirname(binPath)
  const candidates = []
  for (const pkg of pkgs) {
    const segs = pkg.split('/')
    candidates.push(path.join(binDir, 'node_modules', ...segs, 'package.json'))
    candidates.push(path.join(binDir, '..', 'lib', 'node_modules', ...segs, 'package.json'))
  }
  try {
    const real = fs.realpathSync(binPath)
    let cur = path.dirname(real)
    for (let depth = 0; depth < 4; depth++) {
      candidates.push(path.join(cur, 'package.json'))
      const parent = path.dirname(cur)
      if (!parent || parent === cur) break
      cur = parent
    }
  } catch {}
  for (const pkgJson of candidates) {
    if (!isRegularFile(pkgJson)) continue
    try {
      const doc = JSON.parse(fs.readFileSync(pkgJson, 'utf8'))
      const name = String(doc?.name || '').trim()
      const ver = String(doc?.version || '').trim()
      if (ver && (!name || pkgs.includes(name))) {
        return ver
      }
    } catch {}
  }
  return ''
}

export function readVersionFast(binPath, args = ['--version'], timeoutMs = VERSION_PROBE_TIMEOUT_MS) {
  if (!binPath) return ''
  const cacheKey = buildVersionCacheKey(binPath)
  const argsKey = `${cacheKey}|${args.join('\0')}`
  const now = Date.now()
  const cached = VERSION_CACHE.get(argsKey)
  if (cached && now < cached.expiresAt) {
    return cached.version
  }

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : VERSION_PROBE_TIMEOUT_MS
  let version = ''
  const r = probeCommandOutput(binPath, args, effectiveTimeout)
  // 严格仅接受退出码为 0 的输出，拒绝诸如 qoder.cmd exit 127 或损坏 Python shim exit 103 的报错文本
  if (r.ok) {
    const first = r.stdout.trim().split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
    version = first.slice(0, 64)
  }

  if (VERSION_CACHE.size > 256) VERSION_CACHE.clear()
  VERSION_CACHE.set(argsKey, { version, expiresAt: now + VERSION_CACHE_TTL_MS })
  return version
}

function readTextOrEmpty(filePath) {
  try { return fs.readFileSync(filePath, 'utf8') } catch { return '' }
}

/** 剥离 JSONC 注释与尾随逗号（仅在字符串外生效） */
export function stripJsonc(raw) {
  const input = String(raw || '').replace(/^\uFEFF/, '')
  let noComments = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inString) {
      noComments += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      noComments += ch
      continue
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 1
      while (i + 1 < input.length && input[i + 1] !== '\n') {
        i += 1
      }
      continue
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 1
      while (i + 1 < input.length) {
        if (input[i + 1] === '\n') noComments += '\n'
        if (input[i + 1] === '*' && input[i + 2] === '/') {
          i += 2
          break
        }
        i += 1
      }
      continue
    }
    noComments += ch
  }

  let out = ''
  inString = false
  escaped = false
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < noComments.length && /\s/.test(noComments[j])) j += 1
      if (j < noComments.length && (noComments[j] === '}' || noComments[j] === ']')) {
        continue
      }
    }
    out += ch
  }
  return out
}

/** 严格解析 JSON/JSONC 对象，语法损坏时直接中止写入防止清零 */
export function parseJsoncObject(raw, label = 'config') {
  const trimmed = String(raw || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) return {}
  const cleaned = stripJsonc(raw)
  if (!cleaned.trim()) return {}
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch (err) {
    throw new Error(`配置文件 ${label} 不是合法的 JSON/JSONC（已中止写入以防覆盖原配置）: ${err.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件 ${label} 根节点必须是 JSON 对象（已中止写入以防覆盖原配置）`)
  }
  return parsed
}

function readJsonObjectStrict(filePath) {
  let raw = ''
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return {}
    throw new Error(`读取配置文件 ${filePath} 失败: ${err.message}`)
  }
  return parseJsoncObject(raw, filePath)
}

function readJsonObjectBestEffort(filePath) {
  try {
    return readJsonObjectStrict(filePath)
  } catch {
    return {}
  }
}

/** 检测文本在 JSON 字符串外是否包含 // 行注释或块注释 */
export function hasJsoncComments(raw) {
  const s = String(raw || '')
  let inString = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) return true
  }
  return false
}

function jsoncSkipTrivia(s, i) {
  while (i < s.length) {
    const ch = s[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && s[i + 1] === '/') {
      i += 2
      while (i < s.length && s[i] !== '\n') i++
      continue
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2
      while (i + 1 < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++
      i = Math.min(i + 2, s.length)
      continue
    }
    break
  }
  return i
}

function jsoncScanStringEnd(s, start) {
  let i = start + 1
  let escaped = false
  while (i < s.length) {
    const ch = s[i]
    if (escaped) escaped = false
    else if (ch === '\\') escaped = true
    else if (ch === '"') return i + 1
    i++
  }
  return s.length
}

function jsoncScanCompoundEnd(s, start, openCh, closeCh) {
  let i = start
  let depth = 0
  let inString = false
  let escaped = false
  while (i < s.length) {
    const ch = s[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') { inString = true; i++; continue }
    if (ch === '/' && s[i + 1] === '/') {
      i += 2
      while (i < s.length && s[i] !== '\n') i++
      continue
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2
      while (i + 1 < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++
      i = Math.min(i + 2, s.length)
      continue
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth = Math.max(0, depth - 1)
      if (depth === 0) return i + 1
    }
    i++
  }
  return s.length
}

function jsoncScanValueEnd(s, start) {
  if (start >= s.length) return start
  const ch = s[start]
  if (ch === '"') return jsoncScanStringEnd(s, start)
  if (ch === '{') return jsoncScanCompoundEnd(s, start, '{', '}')
  if (ch === '[') return jsoncScanCompoundEnd(s, start, '[', ']')
  let i = start
  while (i < s.length) {
    const c = s[i]
    if (/\s/.test(c) || c === ',' || c === '}' || c === ']' || (c === '/' && (s[i + 1] === '/' || s[i + 1] === '*'))) {
      break
    }
    i++
  }
  return i
}

function jsoncScanObjectLayout(s, openBrace) {
  if (s[openBrace] !== '{') return null
  let i = jsoncSkipTrivia(s, openBrace + 1)
  const props = []
  while (i < s.length) {
    if (s[i] === '}') return { closeBrace: i, props }
    if (s[i] !== '"') return null
    const keyStart = i
    const keyEnd = jsoncScanStringEnd(s, keyStart)
    let key
    try {
      key = JSON.parse(s.slice(keyStart, keyEnd))
    } catch {
      return null
    }
    const afterKey = jsoncSkipTrivia(s, keyEnd)
    if (s[afterKey] !== ':') return null
    const valStart = jsoncSkipTrivia(s, afterKey + 1)
    const valEnd = jsoncScanValueEnd(s, valStart)
    const afterVal = jsoncSkipTrivia(s, valEnd)
    let commaIdx = -1
    if (s[afterVal] === ',') {
      commaIdx = afterVal
      i = jsoncSkipTrivia(s, afterVal + 1)
    } else {
      i = afterVal
    }
    props.push({ key, keyStart, valStart, valEnd, commaIdx })
  }
  return null
}

function jsoncLineIndentAt(s, pos) {
  const nl = s.lastIndexOf('\n', pos - 1)
  const lineStart = nl >= 0 ? nl + 1 : 0
  const m = s.slice(lineStart, pos).match(/^[ \t]*/)
  return m ? m[0] : ''
}

function formatJsonIndented(val, propIndent, eol) {
  return JSON.stringify(val, null, 2).replace(/\n/g, `${eol}${propIndent}`)
}

function jsonDeepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, idx) => jsonDeepEqual(v, b[idx]))
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && jsonDeepEqual(a[k], b[k]))
  }
  return false
}

function collectJsoncDiffEdits(raw, objOpen, beforeObj, afterObj, parentIndent, eol, edits, seqRef) {
  const layout = jsoncScanObjectLayout(raw, objOpen)
  if (!layout) return false
  const firstIndent = layout.props.length ? jsoncLineIndentAt(raw, layout.props[0].keyStart) : ''
  const propIndent = firstIndent || `${parentIndent}  `

  const existingKeys = new Set()
  const keptProps = []
  for (const p of layout.props) {
    existingKeys.add(p.key)
    if (Object.hasOwn(afterObj, p.key)) keptProps.push(p)
  }

  for (const prop of layout.props) {
    if (Object.hasOwn(afterObj, prop.key)) continue
    const nl = raw.lastIndexOf('\n', prop.keyStart - 1)
    const lineStart = nl >= 0 ? nl + 1 : 0
    const prefixWs = /^[ \t]*$/.test(raw.slice(lineStart, prop.keyStart))
    const start = prefixWs ? lineStart : prop.keyStart
    let end = prop.commaIdx >= 0 ? prop.commaIdx + 1 : prop.valEnd
    const nlAfter = raw.indexOf('\n', end)
    if (nlAfter >= 0 && raw.slice(end, nlAfter).trim() === '') {
      end = nlAfter + 1
    }
    edits.push({ start, end, text: '', order: ++seqRef.n })
  }

  for (const prop of layout.props) {
    if (!Object.hasOwn(afterObj, prop.key)) continue
    const oldVal = beforeObj[prop.key]
    const newVal = afterObj[prop.key]
    if (jsonDeepEqual(oldVal, newVal)) continue
    if (isPlainObject(oldVal) && isPlainObject(newVal) && raw[prop.valStart] === '{') {
      if (!collectJsoncDiffEdits(raw, prop.valStart, oldVal, newVal, propIndent, eol, edits, seqRef)) {
        return false
      }
      continue
    }
    const useIndent = jsoncLineIndentAt(raw, prop.keyStart) || propIndent
    edits.push({
      start: prop.valStart,
      end: prop.valEnd,
      text: formatJsonIndented(newVal, useIndent, eol),
      order: ++seqRef.n,
    })
  }

  const addedKeys = Object.keys(afterObj).filter(k => !existingKeys.has(k))
  if (addedKeys.length) {
    const block = addedKeys
      .map(k => `${propIndent}${JSON.stringify(k)}: ${formatJsonIndented(afterObj[k], propIndent, eol)}`)
      .join(`,${eol}`)
    if (keptProps.length) {
      const lastKept = keptProps[keptProps.length - 1]
      if (lastKept.commaIdx < 0) {
        edits.push({ start: lastKept.valEnd, end: lastKept.valEnd, text: ',', order: ++seqRef.n })
      }
      const closeNl = raw.lastIndexOf('\n', layout.closeBrace - 1)
      const closeLineStart = closeNl >= 0 ? closeNl + 1 : layout.closeBrace
      const insertAt = /^[ \t]*$/.test(raw.slice(closeLineStart, layout.closeBrace))
        ? closeLineStart
        : layout.closeBrace
      const prefix = insertAt > 0 && !raw.slice(0, insertAt).endsWith('\n') ? eol : ''
      edits.push({ start: insertAt, end: insertAt, text: `${prefix}${block}${eol}`, order: ++seqRef.n })
    } else {
      edits.push({ start: objOpen + 1, end: layout.closeBrace, text: `${eol}${block}${eol}${parentIndent}`, order: ++seqRef.n })
    }
  }
  return true
}

function serializeJsonPreservingComments(beforeRaw, beforeDoc, afterDoc) {
  const eol = String(beforeRaw || '').includes('\r\n') ? '\r\n' : '\n'
  if (!hasJsoncComments(beforeRaw)) {
    const pretty = JSON.stringify(afterDoc, null, 2).replace(/\n/g, eol)
    return pretty + eol
  }
  if (jsonDeepEqual(beforeDoc, afterDoc)) return beforeRaw
  if (!isPlainObject(beforeDoc) || !isPlainObject(afterDoc)) {
    return JSON.stringify(afterDoc, null, 2) + '\n'
  }
  const hasBom = String(beforeRaw).startsWith('\uFEFF')
  const clean = hasBom ? beforeRaw.slice(1) : beforeRaw
  const rootOpen = jsoncSkipTrivia(clean, 0)
  const edits = []
  if (!collectJsoncDiffEdits(clean, rootOpen, beforeDoc, afterDoc, '', eol, edits, { n: 0 })) {
    return JSON.stringify(afterDoc, null, 2) + '\n'
  }
  edits.sort((a, b) => (b.start - a.start) || (b.end - a.end) || (b.order - a.order))
  let out = clean
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end)
  }
  if (out && !out.endsWith('\n')) out += eol
  return (hasBom ? '\uFEFF' : '') + out
}

/** 局部修补 JSONC 配置（支持嵌套对象合并与 `null` 删键，保留原文件中的单行与块注释） */
export function patchJsoncText(source, patch = {}, label = 'config.jsonc') {
  const beforeDoc = parseJsoncObject(source, label)
  const mergeWithNullDelete = (base, overlay) => {
    const out = { ...base }
    for (const [k, v] of Object.entries(overlay || {})) {
      if (v === null) {
        delete out[k]
      } else if (isPlainObject(v)) {
        out[k] = mergeWithNullDelete(isPlainObject(out[k]) ? out[k] : {}, v)
      } else {
        out[k] = v
      }
    }
    return out
  }
  const afterDoc = mergeWithNullDelete(beforeDoc, patch)
  return serializeJsonPreservingComments(source, beforeDoc, afterDoc)
}

/** 纯 JS 轻量 YAML Mapping 语法检查兜底（用于无 node_modules 的独立脚本/测试环境） */
function fallbackValidateYamlMapping(raw, label) {
  const lines = String(raw || '').split(/\r?\n/)
  let hasMappingKey = false
  let inBlockScalarIndent = null
  let bracketDepth = 0
  let braceDepth = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue
    const indent = line.length - line.trimStart().length
    if (inBlockScalarIndent !== null) {
      if (indent > inBlockScalarIndent) continue
      inBlockScalarIndent = null
    }
    if (line.includes('\t') && /^\s*\t/.test(line)) {
      throw new Error(`YAML 配置 ${label} 第 ${i + 1} 行包含非法 Tab 缩进（已中止写入以防覆盖原配置）`)
    }
    // 跳过处于多行 flow 容器内部的行，仅跟踪括号配对
    if (bracketDepth > 0 || braceDepth > 0) {
      for (const ch of trimmed) {
        if (ch === '[') bracketDepth++
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
        else if (ch === '{') braceDepth++
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
      }
      continue
    }
    if (indent === 0 && trimmed.startsWith('-')) {
      throw new Error(`YAML 配置 ${label} 根节点必须是键值映射，不能是列表（已中止写入以防覆盖原配置）`)
    }
    if (trimmed.startsWith('[')) {
      if (!trimmed.endsWith(']')) {
        throw new Error(`YAML 配置 ${label} 第 ${i + 1} 行存在未闭合方括号（已中止写入以防覆盖原配置）`)
      }
      if (indent === 0) {
        throw new Error(`YAML 配置 ${label} 根节点必须是键值映射（已中止写入以防覆盖原配置）`)
      }
      continue
    }
    if (trimmed.startsWith('{')) {
      if (!trimmed.endsWith('}')) {
        throw new Error(`YAML 配置 ${label} 第 ${i + 1} 行存在未闭合花括号（已中止写入以防覆盖原配置）`)
      }
      hasMappingKey = true
      continue
    }
    if (trimmed.startsWith('- ') || trimmed === '-') continue
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) {
      throw new Error(`YAML 配置 ${label} 第 ${i + 1} 行缺少有效键值分隔符 ':'（已中止写入以防覆盖原配置）`)
    }
    const rest = trimmed.slice(colonIdx + 1).trim()
    if ((rest.startsWith('"') && !/^"([^"\\]|\\.)*"(\s+#.*)?$/.test(rest))
      || (rest.startsWith("'") && !/^'([^']|'')*'(\s+#.*)?$/.test(rest))) {
      throw new Error(`YAML 配置 ${label} 第 ${i + 1} 行存在未闭合引号（已中止写入以防覆盖原配置）`)
    }
    if (rest.startsWith('[') || rest.startsWith('{')) {
      let inQ = ''
      for (let j = 0; j < rest.length; j++) {
        const ch = rest[j]
        if (inQ) {
          if (ch === '\\' && inQ === '"') { j++; continue }
          if (ch === inQ) inQ = ''
          continue
        }
        if (ch === '"' || ch === "'") inQ = ch
        else if (ch === '#') break
        else if (ch === '[') bracketDepth++
        else if (ch === ']') bracketDepth--
        else if (ch === '{') braceDepth++
        else if (ch === '}') braceDepth--
      }
      if (bracketDepth < 0 || braceDepth < 0) {
        throw new Error(`YAML 配置 ${label} 第 ${i + 1} 行括号不匹配（已中止写入以防覆盖原配置）`)
      }
    }
    if (rest.startsWith('|') || rest.startsWith('>')) inBlockScalarIndent = indent
    hasMappingKey = true
  }
  if (bracketDepth !== 0 || braceDepth !== 0) {
    throw new Error(`YAML 配置 ${label} 存在未闭合的流式括号（已中止写入以防覆盖原配置）`)
  }
  if (!hasMappingKey) {
    throw new Error(`YAML 配置 ${label} 根节点必须是键值映射（已中止写入以防覆盖原配置）`)
  }
}

function validateYamlMappingStrict(raw, label = 'config.yaml') {
  const cleaned = String(raw || '').replace(/^\uFEFF/, '')
  if (!cleaned.trim()) return
  const yamlLib = getYamlLib()
  if (yamlLib) {
    let parsed
    try {
      parsed = yamlLib.parse(cleaned)
    } catch (err) {
      throw new Error(`YAML 配置 ${label} 解析失败（已中止写入以防覆盖原配置）: ${err.message}`)
    }
    if (parsed !== null && parsed !== undefined && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      throw new Error(`YAML 配置 ${label} 根节点必须是键值映射（已中止写入以防覆盖原配置）`)
    }
    return
  }
  // 只有注释行时视为空文档放行
  const nonComment = cleaned.split(/\r?\n/).some(l => {
    const t = l.trim()
    return t && !t.startsWith('#') && t !== '---' && t !== '...'
  })
  if (!nonComment) return
  fallbackValidateYamlMapping(cleaned, label)
}

const COMMON_CONFIG_META_KEY = 'common_config_snippets'

function validateCommonSnippetValue(appId, value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const isTomlApp = appId === 'codex' || appId === 'chatgpt' || appId === 'kimi-code' || appId === 'grok-cli'
    if (isTomlApp && !trimmed.startsWith('{')) {
      readSimpleToml(trimmed)
      return value
    }
    return parseJsoncObject(value, '通用配置片段')
  }
  throw new Error('通用配置片段必须是 JSON 对象或合法的 JSONC/TOML 文本')
}

export function getCommonConfig(store, appId = '') {
  const raw = store.getMetaJson(COMMON_CONFIG_META_KEY)
  const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const globalCfg = doc.global && typeof doc.global === 'object' && !Array.isArray(doc.global) ? doc.global : {}
  const appsCfg = doc.apps && typeof doc.apps === 'object' && !Array.isArray(doc.apps) ? doc.apps : {}
  const cleanApp = String(appId || '').trim()
  const snippet = cleanApp ? (appsCfg[cleanApp] ?? {}) : globalCfg
  return { global: globalCfg, apps: appsCfg, appId: cleanApp, snippet }
}

export function saveCommonConfig(store, { appId = '', snippet, global, apps } = {}) {
  const current = getCommonConfig(store, appId)
  let nextGlobal = current.global
  let nextApps = { ...current.apps }

  if (global !== undefined) {
    const v = validateCommonSnippetValue('', global)
    nextGlobal = v === null ? {} : v
  }
  if (apps !== undefined) {
    if (!apps || typeof apps !== 'object' || Array.isArray(apps)) {
      throw new Error('apps 通用配置必须为对象')
    }
    const cleaned = {}
    for (const [k, val] of Object.entries(apps)) {
      const ck = String(k || '').trim()
      if (!ck) continue
      const v = validateCommonSnippetValue(ck, val)
      if (v !== null) cleaned[ck] = v
    }
    nextApps = cleaned
  }
  const cleanApp = String(appId || '').trim()
  if (snippet !== undefined) {
    if (!cleanApp) {
      const v = validateCommonSnippetValue('', snippet)
      nextGlobal = v === null ? {} : v
    } else {
      const v = validateCommonSnippetValue(cleanApp, snippet)
      if (v === null) delete nextApps[cleanApp]
      else nextApps[cleanApp] = v
    }
  }
  store.setMetaJson(COMMON_CONFIG_META_KEY, { global: nextGlobal, apps: nextApps })
  return getCommonConfig(store, cleanApp)
}

function deepMergeJsonObjects(base, overlay) {
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return base
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) }
  for (const [k, v] of Object.entries(overlay)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergeJsonObjects(out[k], v)
    } else {
      out[k] = v
    }
  }
  return out
}

function applyCommonJsonSnippets(doc, commonDoc, appId) {
  let out = doc
  if (commonDoc?.global && typeof commonDoc.global === 'object' && !Array.isArray(commonDoc.global)) {
    out = deepMergeJsonObjects(out, commonDoc.global)
  }
  const appSnip = commonDoc?.apps?.[appId]
  if (appSnip && typeof appSnip === 'object' && !Array.isArray(appSnip)) {
    out = deepMergeJsonObjects(out, appSnip)
  }
  return out
}

function collectCommonEnvPairs(commonDoc, appId) {
  const out = {}
  for (const src of [commonDoc?.global, commonDoc?.apps?.[appId]]) {
    if (src?.env && typeof src.env === 'object' && !Array.isArray(src.env)) {
      for (const [k, v] of Object.entries(src.env)) {
        if (typeof v === 'string') out[k] = v
      }
    }
  }
  return out
}

function applyCommonTomlSnippets(beforeToml, commonDoc, appId) {
  let nextToml = beforeToml
  for (const snip of [commonDoc?.global, commonDoc?.apps?.[appId]]) {
    if (!snip) continue
    if (typeof snip === 'string' && snip.trim()) {
      const parsed = readSimpleToml(snip)
      const root = {}
      const sections = {}
      for (const [k, v] of Object.entries(parsed.root || {})) {
        if (isPlainObject(v)) {
          sections[formatTomlKey(k)] = v
        } else if (v !== undefined && v !== null) {
          root[k] = v
        }
      }
      const entries = Array.isArray(parsed.sectionEntries)
        ? parsed.sectionEntries
        : Object.entries(parsed.sections || {}).map(([sec, values]) => ({
            segments: sec.split('.'),
            values,
          }))
      for (const entry of entries) {
        const quotedPath = entry.segments.map(formatTomlKey).join('.')
        if (quotedPath && entry.values && Object.keys(entry.values).length) {
          sections[quotedPath] = entry.values
        }
      }
      if (Object.keys(root).length || Object.keys(sections).length) {
        nextToml = patchTomlDocument(nextToml, { root, sections })
      }
    } else if (typeof snip === 'object' && !Array.isArray(snip) && Object.keys(snip).length > 0) {
      const root = {}
      const sections = {}
      for (const [k, v] of Object.entries(snip)) {
        if (isPlainObject(v)) sections[formatTomlKey(k)] = v
        else if (v !== undefined && v !== null) root[k] = v
      }
      if (Object.keys(root).length || Object.keys(sections).length) {
        nextToml = patchTomlDocument(nextToml, { root, sections })
      }
    }
  }
  return nextToml
}

export function isWslUncPath(filePath) {
  const lower = String(filePath || '').trim().toLowerCase()
  return lower.startsWith('\\\\wsl.localhost\\')
    || lower.startsWith('\\\\wsl$\\')
    || lower.startsWith('//wsl.localhost/')
    || lower.startsWith('//wsl$/')
}

/** 保留注释与无关行的 .env 精准补丁 */
export function patchEnvFile(source, updates = {}) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []
  const remaining = new Map(Object.entries(updates))

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/)
    if (!m) continue
    const key = m[2]
    if (!remaining.has(key)) continue
    const val = remaining.get(key)
    remaining.delete(key)
    if (val === null || val === undefined || val === '') {
      lines[i] = null
    } else {
      const formatted = /[\s#"'`]/.test(String(val)) ? JSON.stringify(String(val)) : String(val)
      lines[i] = `${m[1]}${key}=${formatted}`
    }
  }
  const filtered = lines.filter(l => l !== null)
  for (const [key, val] of remaining.entries()) {
    if (val === null || val === undefined || val === '') continue
    const formatted = /[\s#"'`]/.test(String(val)) ? JSON.stringify(String(val)) : String(val)
    filtered.push(`${key}=${formatted}`)
  }
  const joined = filtered.join(eol)
  return joined && !joined.endsWith(eol) ? joined + eol : joined
}

function readSimpleEnv(source) {
  const out = {}
  for (const line of String(source || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out
}

function slugifyProvider(provider) {
  const preset = String(provider?.presetKey || '').trim()
  if (preset) return preset
  const slug = String(provider?.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || provider?.id || 'provider'
}

/** 轻量 YAML 顶级区块精准补丁（面向 Hermes `model:` 与 MiniMax `custom_provider:`） */
function patchYamlSection(source, sectionName, pairs = {}) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const reHeader = new RegExp(`^${sectionName}:\\s*(#.*)?$`)
  const reScalarHeader = new RegExp(`^${sectionName}:(?:\\s+[^#].*)$`)
  let headerIdx = -1
  let scalarHeaderIdx = -1
  let endIdx = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s/.test(line)) continue
    if (reHeader.test(line)) {
      headerIdx = i
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && !/^\s+/.test(lines[j]) && !lines[j].trim().startsWith('#')) {
          endIdx = j
          break
        }
      }
      break
    }
    if (reScalarHeader.test(line)) {
      scalarHeaderIdx = i
      break
    }
  }
  const updates = new Map()
  for (const [k, v] of Object.entries(pairs)) {
    updates.set(k, (v === null || v === undefined || v === '') ? null : v)
  }
  if (scalarHeaderIdx >= 0) {
    // 标量简写（如 `model: "gpt-4o"`）原地展开为标准子映射块，避免产生重复顶层键
    const replacement = [`${sectionName}:`]
    for (const [k, v] of updates.entries()) {
      if (v !== null) replacement.push(`  ${k}: ${JSON.stringify(v)}`)
    }
    lines.splice(scalarHeaderIdx, 1, ...replacement)
  } else if (headerIdx < 0) {
    const nonEmpty = Array.from(updates.entries()).filter(([, v]) => v !== null)
    if (nonEmpty.length) {
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('')
      lines.push(`${sectionName}:`)
      for (const [k, v] of nonEmpty) lines.push(`  ${k}: ${JSON.stringify(v)}`)
    }
  } else {
    // 仅操作区块的直接子缩进层级，绝不误改嵌套子孙键
    let directIndent = '  '
    for (let i = headerIdx + 1; i < endIdx; i++) {
      const t = lines[i].trim()
      if (t && !t.startsWith('#')) {
        directIndent = (lines[i].match(/^(\s*)/)[1]) || '  '
        break
      }
    }
    for (let i = headerIdx + 1; i < endIdx; i++) {
      if (lines[i] === null) continue
      const indentMatch = lines[i].match(/^(\s*)([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (!indentMatch || indentMatch[1] !== directIndent || lines[i].trimStart().startsWith('#')) continue
      const key = indentMatch[2]
      if (!updates.has(key)) continue
      const nextVal = updates.get(key)
      updates.delete(key)
      if (nextVal === null) {
        lines[i] = null
      } else {
        lines[i] = `${directIndent}${key}: ${JSON.stringify(nextVal)}`
      }
    }
    let insertAt = endIdx
    while (insertAt > headerIdx + 1 && (lines[insertAt - 1] === null || lines[insertAt - 1].trim() === '')) insertAt--
    for (const [k, v] of updates.entries()) {
      if (v !== null) {
        lines.splice(insertAt, 0, `${directIndent}${k}: ${JSON.stringify(v)}`)
        insertAt++
      }
    }
  }
  const filtered = lines.filter(l => l !== null)
  const joined = filtered.join(eol)
  return joined && !joined.endsWith(eol) ? joined + eol : joined
}

function patchHermesModelYaml(source, { provider, model }) {
  return patchYamlSection(source, 'model', { provider: provider || null, default: model || null })
}

function readYamlSimpleValue(source, sectionName, key) {
  let inSection = false
  const reHeader = new RegExp(`^${sectionName}:\\s*(#.*)?$`)
  for (const line of String(source || '').split(/\r?\n/)) {
    if (reHeader.test(line)) { inSection = true; continue }
    if (inSection) {
      if (line.trim() && !/^\s+/.test(line) && !line.trim().startsWith('#')) break
      const m = line.match(/^\s+([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (m && m[1] === key) {
        let v = m[2].trim()
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1)
        }
        return v
      }
    }
  }
  return ''
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function normalizeAssetId(raw) {
  return String(raw || '').trim().toLowerCase()
}

function sanitizeMcpSlug(raw) {
  const cleaned = normalizeAssetId(raw).replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || normalizeAssetId(raw)
}

function normalizeSkillSlug(raw) {
  const cleaned = normalizeAssetId(raw).replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || normalizeAssetId(raw)
}

function extractHermesMcpKeysFallback(raw) {
  const keys = []
  const lines = String(raw || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  let inMcp = false
  let srvIndent = -1
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue
    const indent = rawLine.match(/^(\s*)/)[1].length
    if (indent === 0) {
      if (inMcp) break
      const m = rawLine.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:/)
      if (m) {
        const k = m[1].replace(/^['"]|['"]$/g, '').trim()
        if (k === 'mcp_servers') inMcp = true
      }
      continue
    }
    if (!inMcp) continue
    if (srvIndent < 0 || indent <= srvIndent) {
      const m = rawLine.match(/^\s+([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:/)
      if (m) {
        srvIndent = indent
        const k = m[1].replace(/^['"]|['"]$/g, '').trim()
        if (k) keys.push(k)
      }
    }
  }
  return keys
}

/** 只读扫描应用磁盘原生 MCP 服务器 ID 集合（小写去重） */
export function collectNativeMcpIds(meta, paths, homeDir) {
  const ids = new Set()
  if (!meta?.capabilities?.mcp || meta.mcpFormat === 'none') return ids
  const mcpFile = paths?.mcpFile

  if (meta.mcpFormat === 'json-mcp-servers' || meta.mcpFormat === 'gemini-json') {
    if (mcpFile && isRegularFile(mcpFile)) {
      const doc = readJsonObjectBestEffort(mcpFile)
      if (isPlainObject(doc.mcpServers)) {
        for (const [k, v] of Object.entries(doc.mcpServers)) {
          if (isPlainObject(v)) {
            const norm = normalizeAssetId(k)
            if (norm) ids.add(norm)
          }
        }
      }
      if (meta.mcpFormat === 'json-mcp-servers' && isPlainObject(doc.mcp?.servers)) {
        for (const [k, v] of Object.entries(doc.mcp.servers)) {
          if (isPlainObject(v)) {
            const norm = normalizeAssetId(k)
            if (norm) ids.add(norm)
          }
        }
      }
    }
    if (meta.id === 'antigravity') {
      const pluginMcpDir = path.join(homeDir, '.gemini', 'antigravity', 'mcp')
      try {
        for (const entry of fs.readdirSync(pluginMcpDir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          if (!isDirEntry(pluginMcpDir, entry)) continue
          const norm = normalizeAssetId(entry.name)
          if (norm) ids.add(norm)
        }
      } catch {}
    }
  } else if (meta.mcpFormat === 'codex-toml') {
    if (mcpFile && isRegularFile(mcpFile)) {
      const parsed = readSimpleToml(readTextOrEmpty(mcpFile))
      for (const entry of parsed.sectionEntries || []) {
        if (entry.segments[0] !== 'mcp_servers') continue
        if (entry.segments.length >= 2) {
          const norm = normalizeAssetId(entry.segments[1])
          if (norm) ids.add(norm)
        } else if (entry.segments.length === 1) {
          for (const [k, v] of Object.entries(entry.values || {})) {
            if (isPlainObject(v)) {
              const norm = normalizeAssetId(k)
              if (norm) ids.add(norm)
            }
          }
        }
      }
    }
  } else if (meta.mcpFormat === 'opencode-json') {
    if (mcpFile && isRegularFile(mcpFile)) {
      const doc = readJsonObjectBestEffort(mcpFile)
      if (isPlainObject(doc.mcp)) {
        for (const [k, v] of Object.entries(doc.mcp)) {
          if (isPlainObject(v)) {
            const norm = normalizeAssetId(k)
            if (norm) ids.add(norm)
          }
        }
      }
    }
  } else if (meta.mcpFormat === 'zed-json') {
    if (mcpFile && isRegularFile(mcpFile)) {
      const doc = readJsonObjectBestEffort(mcpFile)
      if (isPlainObject(doc.context_servers)) {
        for (const [k, v] of Object.entries(doc.context_servers)) {
          if (isPlainObject(v)) {
            const norm = normalizeAssetId(k)
            if (norm) ids.add(norm)
          }
        }
      }
    }
  } else if (meta.mcpFormat === 'hermes-yaml') {
    if (mcpFile && isRegularFile(mcpFile)) {
      const raw = readTextOrEmpty(mcpFile)
      if (raw.trim()) {
        const yamlLib = getYamlLib()
        if (yamlLib) {
          try {
            const doc = yamlLib.parse(raw)
            if (isPlainObject(doc?.mcp_servers)) {
              for (const [k, v] of Object.entries(doc.mcp_servers)) {
                if (isPlainObject(v)) {
                  const norm = normalizeAssetId(k)
                  if (norm) ids.add(norm)
                }
              }
            }
          } catch {}
        } else {
          for (const k of extractHermesMcpKeysFallback(raw)) {
            const norm = normalizeAssetId(k)
            if (norm) ids.add(norm)
          }
        }
      }
    }
  }
  return ids
}

/** 只读扫描应用磁盘原生 Skills 目录（含 Hermes 一级分类子目录） */
export function collectNativeSkillSlugs(meta, paths) {
  const slugs = new Set()
  if (!meta?.capabilities?.skills) return slugs
  const dirs = [paths?.skillsDir, ...(paths?.extraSkillsDirs || [])].filter(Boolean)

  const scanDir = (dir, allowCategoryNesting) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      if (!isDirEntry(dir, entry)) continue
      const full = path.join(dir, entry.name)
      if (isRegularFile(path.join(full, 'SKILL.md'))) {
        const slug = normalizeSkillSlug(entry.name)
        if (slug) slugs.add(slug)
      } else if (allowCategoryNesting && meta.id === 'hermes' && !entry.isSymbolicLink()) {
        scanDir(full, false)
      }
    }
  }

  for (const dir of dirs) {
    scanDir(dir, true)
  }
  return slugs
}

function hasNonEmptyFile(filePath) {
  if (!filePath) return false
  try {
    const st = fs.statSync(filePath)
    return st.isFile() && st.size > 0
  } catch {
    return false
  }
}

function fileMtimeIso(filePath) {
  if (!filePath) return ''
  try {
    const st = fs.statSync(filePath)
    return st.mtime instanceof Date && !Number.isNaN(st.mtime.getTime())
      ? st.mtime.toISOString()
      : ''
  } catch {
    return ''
  }
}

export function detectAllApps(store, opts = {}) {
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir
  const routerSettings = store.getRouterSettings()
  const bindings = new Map(store.listAppBindings().map(b => [b.appId, b]))
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const providers = new Map(store.listProvidersPrivate().map(p => [p.id, p]))
  const mcpList = store.listMcpServers()
  const skillList = store.listSkillRegistry()
  const promptPresets = typeof store.listPromptPresets === 'function' ? store.listPromptPresets() : []
  const detectBins = opts.detectBinaries !== false

  return APP_CATALOG.map((meta, idx) => {
    const legacyAliases = legacyAppAliases(meta.id)
    const pref = prefs.get(meta.id)
      || legacyAliases.map(a => prefs.get(a)).find(Boolean)
      || {
        appId: meta.id,
        visible: meta.defaultVisible !== false,
        pinned: false,
        customConfigDir: '',
        edition: '',
        sortOrder: (idx + 1) * 10,
        installedAt: '',
        updatedAt: '',
      }
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref })
    let binPath = detectBins && meta.binary ? findBinaryInPath(meta.binary, { homeDir }) : null
    if (detectBins && !binPath) {
      const legacyBin = meta.id === 'grok-build'
        ? 'cursor'
        : (meta.id === 'devin-desktop' ? 'windsurf' : '')
      if (legacyBin) binPath = findBinaryInPath(legacyBin, { homeDir })
    }
    if (detectBins && !binPath && paths.cliPath && isRegularFile(paths.cliPath)) {
      binPath = paths.cliPath
    }
    if (detectBins && binPath && isBrokenCliStub(meta.id, binPath)) {
      binPath = null
    }
    // CLI 工具默认要求真实可执行命令，仅对提供对应桌面端形态的入口（kimi-code / codebuddy）与非 CLI 工具开放桌面目录回退
    const allowDesktopFallback = meta.kind !== 'cli' || meta.id === 'kimi-code' || meta.id === 'codebuddy'
    let installed = Boolean(binPath) || (detectBins && allowDesktopFallback && detectDesktopAppInstalled(meta.id, homeDir))
    let configExists = false
    let detectedBaseUrl = ''
    let detectedModel = ''
    let liveMode = 'unmanaged'
    let running = false
    let launchPath = ''
    let resolvedVersion = ''

    if (meta.id === 'claude-code') {
      configExists = isRegularFile(paths.settings) || Boolean(paths.mcpFile && isRegularFile(paths.mcpFile))
      const cfg = readJsonObjectBestEffort(paths.settings)
      detectedBaseUrl = String(cfg?.env?.ANTHROPIC_BASE_URL || '')
      detectedModel = String(
        cfg?.model
        || cfg?.env?.ANTHROPIC_MODEL
        || cfg?.env?.ANTHROPIC_DEFAULT_SONNET_MODEL
        || cfg?.env?.ANTHROPIC_SMALL_FAST_MODEL
        || ''
      ).trim()
    } else if (meta.id === 'codex' || meta.id === 'chatgpt') {
      const tomlExists = isRegularFile(paths.configToml)
      const toml = readSimpleToml(readTextOrEmpty(paths.configToml))
      const hasDesktopSection = Boolean(
        toml.sections?.desktop || (toml.sectionEntries || []).some(e => e.segments[0] === 'desktop')
      )
      if (meta.id === 'chatgpt') {
        // ChatGPT Desktop 仅当检测到桌面端本体或 config.toml 实际含有 [desktop] 节时才判为已安装
        if (hasDesktopSection) installed = true
        configExists = installed && tomlExists
      } else {
        configExists = tomlExists
      }
      const mp = String(toml.root.model_provider || '')
      detectedModel = String(toml.root.model || '')
      detectedBaseUrl = String(toml.sections[`model_providers.${mp}`]?.base_url || '')
    } else if (meta.id === 'gemini-cli') {
      configExists = isRegularFile(paths.envFile) || isRegularFile(paths.settings)
      const env = readSimpleEnv(readTextOrEmpty(paths.envFile))
      detectedBaseUrl = String(env.GOOGLE_GEMINI_BASE_URL || '')
      detectedModel = String(env.GEMINI_MODEL || '')
    } else if (meta.id === 'qwen-code') {
      configExists = isRegularFile(paths.envFile) || isRegularFile(paths.settings)
      const env = readSimpleEnv(readTextOrEmpty(paths.envFile))
      detectedBaseUrl = String(env.OPENAI_BASE_URL || '')
      detectedModel = String(env.OPENAI_MODEL || '')
    } else if (meta.id === 'kimi-code') {
      configExists = isRegularFile(paths.configToml) || Boolean(paths.mcpFile && isRegularFile(paths.mcpFile))
      const toml = readSimpleToml(readTextOrEmpty(paths.configToml))
      detectedModel = String(toml.root.default_model || '')
      const provKey = String(toml.sections[`models.${detectedModel}`]?.provider || '')
      if (provKey) detectedBaseUrl = String(toml.sections[`providers.${provKey}`]?.base_url || '')
      // 严禁仅凭 config.toml 内容将 CLI 工具判为已安装，必须检测到真实二进制或桌面客户端本体
    } else if (meta.id === 'minimax-code') {
      configExists = isRegularFile(paths.configYaml) || Boolean(paths.mcpFile && isRegularFile(paths.mcpFile))
      const yaml = readTextOrEmpty(paths.configYaml)
      detectedBaseUrl = readYamlSimpleValue(yaml, 'custom_provider', 'base_url')
      detectedModel = readYamlSimpleValue(yaml, 'custom_provider', 'model')
    } else if (['qoder-cli', 'zcode', 'step-code'].includes(meta.id)) {
      // 严禁仅因 ~/.qoder 或 ~/.zcode 残留目录就把 CLI 工具标为已安装，必须有真实可用可执行文件
      configExists = isRegularFile(paths.settings)
      const cfg = readJsonObjectBestEffort(paths.settings)
      detectedBaseUrl = String(cfg?.baseUrl || cfg?.provider?.baseUrl || '')
      detectedModel = String(cfg?.model || cfg?.provider?.model || '')
    } else if (meta.id === 'antigravity') {
      configExists = Boolean(
        (paths.mcpFile && isRegularFile(paths.mcpFile))
        || fs.existsSync(path.join(paths.configDir, 'antigravity'))
      )
      if (configExists) installed = true
    } else if (meta.id === 'grok-cli') {
      configExists = isRegularFile(paths.primaryConfig) || Boolean(paths.secondaryFile && isRegularFile(paths.secondaryFile))
      const toml = readSimpleToml(readTextOrEmpty(paths.primaryConfig))
      detectedBaseUrl = String(toml.root.base_url || '')
      detectedModel = String(toml.root.model || '')
    } else if (meta.id === 'grok-build') {
      configExists = Boolean(
        (paths.mcpFile && isRegularFile(paths.mcpFile))
        || (paths.promptFile && isRegularFile(paths.promptFile))
        || (path.basename(paths.configDir).toLowerCase() === '.cursor' && fs.existsSync(paths.configDir))
      )
      if (configExists) installed = true
    } else if (['claude-desktop', 'devin-desktop', 'cline', 'roo-code', 'kiro', 'trae', 'zed', 'workbuddy-ai'].includes(meta.id)) {
      configExists = Boolean(
        (paths.mcpFile && isRegularFile(paths.mcpFile))
        || (paths.promptFile && isRegularFile(paths.promptFile))
        || ((meta.id === 'devin-desktop' || meta.id === 'claude-desktop' || meta.id === 'trae' || meta.id === 'workbuddy-ai') && fs.existsSync(paths.configDir))
      )
      if (configExists) installed = true
    } else if (['copilot-cli', 'codebuddy', 'factory-droid'].includes(meta.id)) {
      // 纯 CLI 工具严禁因 ~/.copilot、~/.factory 等目录存在而误判为已安装
      configExists = Boolean(
        (paths.mcpFile && isRegularFile(paths.mcpFile))
        || (paths.promptFile && isRegularFile(paths.promptFile))
      )
    } else if (meta.id === 'aider') {
      configExists = isRegularFile(paths.primaryConfig)
      const yaml = readTextOrEmpty(paths.primaryConfig)
      const mBase = yaml.match(/^openai-api-base:\s*(.+)$/m)
      const mModel = yaml.match(/^model:\s*(.+)$/m)
      detectedBaseUrl = mBase ? mBase[1].trim().replace(/^['"]|['"]$/g, '') : ''
      detectedModel = mModel ? mModel[1].trim().replace(/^['"]|['"]$/g, '') : ''
    } else if (meta.id === 'openclaw') {
      configExists = isRegularFile(paths.config)
      // OpenClaw 是 npm CLI 工具：卸载后保留 ~/.openclaw/openclaw.json 时不得误判为已安装
      const cfg = readJsonObjectBestEffort(paths.config)
      const primary = String(cfg?.agents?.defaults?.model?.primary || '')
      detectedModel = primary
      const [provKey] = primary.split('/')
      detectedBaseUrl = String(cfg?.models?.providers?.[provKey]?.baseUrl || '')
    } else if (meta.id === 'hermes') {
      configExists = isRegularFile(paths.configYaml) || isRegularFile(paths.envFile)
      if (configExists) installed = true
      const yamlRaw = readTextOrEmpty(paths.configYaml)
      let yamlProv = ''
      const yamlLib = getYamlLib()
      if (yamlLib && yamlRaw.trim()) {
        try {
          const doc = yamlLib.parse(yamlRaw)
          yamlProv = String(doc?.model?.provider || '')
          detectedModel = String(doc?.model?.default || '')
        } catch {}
      } else {
        yamlProv = readYamlSimpleValue(yamlRaw, 'model', 'provider')
        detectedModel = readYamlSimpleValue(yamlRaw, 'model', 'default')
      }
      const env = readSimpleEnv(readTextOrEmpty(paths.envFile))
      if (env.OPENAI_BASE_URL) {
        detectedBaseUrl = String(env.OPENAI_BASE_URL)
      } else if (yamlProv === 'anthropic' && env.ANTHROPIC_API_KEY) {
        detectedBaseUrl = 'https://api.anthropic.com'
      } else if (yamlProv === 'gemini' && env.GOOGLE_API_KEY) {
        detectedBaseUrl = 'https://generativelanguage.googleapis.com'
      }
    } else if (meta.id === 'opencode') {
      configExists = isRegularFile(paths.config)
      if (fs.existsSync(path.join(paths.managedRoot, 'runtime'))) installed = true
      const cfg = readJsonObjectBestEffort(paths.config)
      detectedModel = String(cfg?.model || '')
      const modelProv = detectedModel.includes('/') ? detectedModel.split('/')[0] : ''
      const provObj = cfg?.provider && typeof cfg.provider === 'object' ? cfg.provider : {}
      const activeProvKey = (modelProv && provObj[modelProv])
        ? modelProv
        : (provObj['clawpanel-router'] ? 'clawpanel-router' : (Object.keys(provObj)[0] || ''))
      detectedBaseUrl = activeProvKey ? String(provObj[activeProvKey]?.options?.baseURL || '') : ''
    } else if (meta.id === 'deepseek-harness') {
      // 要求真实 dsh 命令或包含可执行 @deepseek-ai/dsh/lib/bin.js 的受管目录，拒绝因残留 package.json 或桌面空壳误报
      const runtimeDshExists = isRegularFile(path.join(paths.managedRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
        || isRegularFile(path.join(paths.managedRoot, 'runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
      configExists = Boolean(paths.primaryConfig && isRegularFile(paths.primaryConfig)) || runtimeDshExists
      installed = Boolean(binPath) || runtimeDshExists
      const cfg = paths.primaryConfig ? readJsonObjectBestEffort(paths.primaryConfig) : {}
      detectedBaseUrl = String(cfg?.baseURL || cfg?.baseUrl || '')
      detectedModel = String(cfg?.defaultModel || cfg?.model || '')
    } else if (meta.id === 'pi') {
      const settingsPath = path.join(paths.configDir, 'settings.json')
      // Pi 仅在存在 PATH 可执行命令，或 ClawPanel Pi 运行时已完整初始化（含 pi-coding-agent 包与 config.json）时判为已安装
      const piRuntimeExists = Boolean(
        paths.managedRoot
        && fs.existsSync(path.join(paths.managedRoot, 'runtime', 'node_modules', '@earendil-works', 'pi-coding-agent'))
        && isRegularFile(path.join(paths.managedRoot, 'config.json'))
      )
      configExists = isRegularFile(paths.modelsJson) || isRegularFile(settingsPath)
      installed = Boolean(binPath) || piRuntimeExists
      const modelsDoc = readJsonObjectBestEffort(paths.modelsJson)
      const settingsDoc = readJsonObjectBestEffort(settingsPath)
      const defProv = String(settingsDoc?.defaultProvider || '')
      detectedModel = String(settingsDoc?.defaultModel || '')
      const provs = modelsDoc?.providers && typeof modelsDoc.providers === 'object' ? modelsDoc.providers : {}
      const targetProv = (defProv && provs[defProv])
        ? defProv
        : (provs['clawpanel-router'] ? 'clawpanel-router' : (Object.keys(provs)[0] || ''))
      if (targetProv) detectedBaseUrl = String(provs[targetProv]?.baseUrl || '')
    } else if (meta.id === 'oh-my-pi') {
      const settingsPath = path.join(paths.configDir, 'settings.json')
      configExists = isRegularFile(paths.modelsJson) || isRegularFile(settingsPath)
      const modelsDoc = readJsonObjectBestEffort(paths.modelsJson)
      const settingsDoc = readJsonObjectBestEffort(settingsPath)
      const defProv = String(settingsDoc?.defaultProvider || '')
      detectedModel = String(settingsDoc?.defaultModel || '')
      const provs = modelsDoc?.providers && typeof modelsDoc.providers === 'object' ? modelsDoc.providers : {}
      const targetProv = (defProv && provs[defProv])
        ? defProv
        : (provs['clawpanel-router'] ? 'clawpanel-router' : (Object.keys(provs)[0] || ''))
      if (targetProv) detectedBaseUrl = String(provs[targetProv]?.baseUrl || '')
    } else if (meta.id === 'xintian-claw') {
      const debugFile = path.join(paths.configDir, 'runtime', 'debug-server.json')
      const promptsCacheFile = path.join(paths.configDir, 'remote_prompts_cache.json')
      configExists = Boolean(
        (paths.primaryConfig && isRegularFile(paths.primaryConfig))
        || isRegularFile(debugFile)
        || isRegularFile(promptsCacheFile)
      )
      if (paths.launchPath && fs.existsSync(paths.launchPath)) {
        launchPath = paths.launchPath
      }
      if (configExists || Boolean(launchPath)) installed = true
      const xtState = resolveXintianClientState(paths, binPath, detectBins)
      running = xtState.running
      resolvedVersion = xtState.version
    }

    const isCodexSiblingRouter = (meta.id === 'codex' || meta.id === 'chatgpt')
      && (detectedBaseUrl.includes(`127.0.0.1:${routerSettings.port}/app/codex`)
        || detectedBaseUrl.includes(`127.0.0.1:${routerSettings.port}/app/chatgpt`))
    if (detectedBaseUrl.includes(`127.0.0.1:${routerSettings.port}/app/${meta.id}`) || isCodexSiblingRouter) {
      liveMode = 'router'
    } else if (detectedBaseUrl) {
      liveMode = 'direct'
    }

    const version = meta.id === 'xintian-claw'
      ? resolvedVersion
      : (binPath ? (readVersionFast(binPath) || readNpmPackageVersionFallback(binPath, meta)) : '')
    const binding = bindings.get(meta.id)
      || legacyAliases.map(a => bindings.get(a)).find(Boolean)
      || {
        appId: meta.id,
        routeMode: liveMode === 'router' ? 'router' : 'direct',
        activeProviderId: '',
        activeModelId: detectedModel,
        tierModels: {},
        failoverChain: [],
        failoverEnabled: true,
        officialFallback: false,
        lastSyncedHash: '',
        updatedAt: '',
      }
    const activeProvider = binding.activeProviderId ? providers.get(binding.activeProviderId) : null

    const managedMcpIds = mcpList
      .filter(m => Array.isArray(m.enabledApps) && m.enabledApps.some(a => canonicalAppId(a) === meta.id))
      .map(m => normalizeAssetId(m.id))
      .filter(Boolean)
    const mcpEnabledCount = managedMcpIds.length
    const nativeMcpSet = collectNativeMcpIds(meta, paths, homeDir)
    const nativeMcpCount = nativeMcpSet.size
    const mcpUnion = new Set(managedMcpIds)
    for (const nativeId of nativeMcpSet) {
      const sanitized = sanitizeMcpSlug(nativeId)
      if (!mcpUnion.has(sanitized)) mcpUnion.add(nativeId)
    }
    const mcpTotalCount = mcpUnion.size

    const managedSkillSlugs = skillList
      .filter(s => Array.isArray(s.enabledApps) && s.enabledApps.some(a => canonicalAppId(a) === meta.id))
      .map(s => normalizeSkillSlug(s.slug))
      .filter(Boolean)
    const skillsEnabledCount = managedSkillSlugs.length
    const nativeSkillSet = collectNativeSkillSlugs(meta, paths)
    const nativeSkillsCount = nativeSkillSet.size
    const skillsTotalCount = new Set([...managedSkillSlugs, ...nativeSkillSet]).size

    const activePrompt = meta.capabilities?.prompt
      ? promptPresets.find(p => Array.isArray(p.activeApps) && p.activeApps.some(a => canonicalAppId(a) === meta.id))
      : null
    const activePromptName = activePrompt?.name || ''
    const promptExists = Boolean(meta.capabilities?.prompt && (
      hasNonEmptyFile(paths.promptFile)
      || (meta.id === 'antigravity' && hasNonEmptyFile(path.join(paths.configDir, 'config', 'AGENTS.md')))
    ))

    const installedAt = String(pref.installedAt || '').trim()
      || (installed ? (fileMtimeIso(binPath) || fileMtimeIso(launchPath)) : '')
    const srcInfo = installed ? detectInstallSource(binPath || '', meta) : { source: '', label: '' }

    return {
      ...meta,
      ...appLifecycleFlags(meta),
      installed,
      installedAt,
      installSource: srcInfo.source,
      installSourceLabel: srcInfo.label,
      binaryPath: binPath || '',
      version,
      running,
      launchPath,
      configExists,
      configDir: paths.configDir || '',
      primaryConfig: paths.primaryConfig || '',
      mcpFile: paths.mcpFile || '',
      promptFile: paths.promptFile || '',
      skillsDir: paths.skillsDir || '',
      liveMode,
      detectedBaseUrl,
      detectedModel,
      binding,
      preference: pref,
      activeProviderName: activeProvider?.name || '',
      mcpEnabledCount,
      nativeMcpCount,
      mcpTotalCount,
      skillsEnabledCount,
      nativeSkillsCount,
      skillsTotalCount,
      promptExists,
      activePromptName,
    }
  })
}

/** 计划写入目标工具的精准文件变更（Dry-run，零磁盘副作用） */
export function planAppApply(store, intent, opts = {}) {
  const appId = canonicalAppId(intent?.appId)
  const providerId = String(intent?.providerId || '').trim()
  const warnings = []
  let routeMode = intent?.routeMode === 'router'
    ? 'router'
    : (intent?.routeMode === 'aggregate' ? 'aggregate' : 'direct')
  if (routeMode === 'direct' && providerId === 'clawpanel-official') {
    routeMode = 'router'
    warnings.push('官方通道凭据受本机保险库保护，已自动切换为本地路由模式接入')
  }
  const usesRouter = routeMode === 'router' || routeMode === 'aggregate'
  const tierModels = intent?.tierModels && typeof intent.tierModels === 'object' ? intent.tierModels : {}
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store.openclawDir

  const provider = providerId && providerId !== 'clawpanel-official' ? store.getProviderPrivate(providerId) : null
  if (routeMode === 'direct' && !provider) {
    throw new Error('直连模式必须选择一个有效的模型渠道')
  }
  const router = store.getRouterSettings()
  const activePort = Number(opts.activeRouterPort) || router.port
  const firstModelId = String(provider?.models?.find(m => String(m?.id || '').trim())?.id || '').trim()
  const modelId = String(intent?.modelId || provider?.defaultModel || firstModelId || '').trim()
  const storedPref = store.getAppPreference(appId)
  const customDirOverride = String(opts.customConfigDir || '').trim()
  const pref = customDirOverride
    ? { ...(storedPref || {}), appId, customConfigDir: customDirOverride }
    : storedPref
  const commonDoc = getCommonConfig(store, appId)
  const commonEnvPairs = collectCommonEnvPairs(commonDoc, appId)
  const paths = resolveAppPaths(appId, { homeDir, openclawDir, pref })

  const plannedFiles = []

  const pushFile = (filePath, before, after, summary) => {
    plannedFiles.push({
      path: filePath,
      exists: fs.existsSync(filePath),
      changed: before !== after,
      before,
      after,
      diff: unifiedDiff(path.basename(filePath), before, after),
      summary,
    })
  }

  if (appId === 'claude-code') {
    const before = readTextOrEmpty(paths.settings)
    const doc = applyCommonJsonSnippets(readJsonObjectStrict(paths.settings), commonDoc, appId)
    const env = doc.env && typeof doc.env === 'object' && !Array.isArray(doc.env) ? { ...doc.env } : {}
    if (usesRouter) {
      env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${activePort}/app/claude-code`
      env.ANTHROPIC_AUTH_TOKEN = router.token
      delete env.ANTHROPIC_API_KEY
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    } else {
      env.ANTHROPIC_BASE_URL = provider.baseUrl
      const rawKeyField = String(provider?.providerConfig?.apiKeyField || '').trim()
      const keyField = rawKeyField === 'ANTHROPIC_API_KEY' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'
      const otherField = keyField === 'ANTHROPIC_API_KEY' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'
      env[keyField] = provider.apiKey
      delete env[otherField]
      if (provider?.providerConfig?.disableNonessentialTraffic === false) {
        delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
      } else {
        env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
      }
      if (provider.protocol !== 'anthropic-messages') {
        warnings.push('所选渠道协议非 Anthropic Messages，建议切换为「代理模式」启用自动协议互转')
      }
    }
    if (modelId) env.ANTHROPIC_MODEL = modelId
    else delete env.ANTHROPIC_MODEL
    for (const [k, envK] of [
      ['haiku', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
      ['sonnet', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
      ['opus', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
    ]) {
      const val = String(tierModels[k] || '').trim()
      if (val) env[envK] = val
      else if (!Object.hasOwn(commonEnvPairs, envK)) delete env[envK]
    }
    const nextDoc = { ...doc, env }
    if (modelId) nextDoc.model = modelId
    else delete nextDoc.model
    pushFile(paths.settings, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 Claude Code ${usesRouter ? '本地路由' : '直连'}配置`)

    if (paths.mcpFile) {
      const beforeMcp = readTextOrEmpty(paths.mcpFile)
      const mcpDoc = readJsonObjectStrict(paths.mcpFile)
      if (mcpDoc.hasCompletedOnboarding !== true) {
        const nextMcp = { ...mcpDoc, hasCompletedOnboarding: true }
        pushFile(paths.mcpFile, beforeMcp, JSON.stringify(nextMcp, null, 2) + '\n', '写入 Claude Code hasCompletedOnboarding 跳过首次引导')
      }
    }
  } else if (appId === 'codex' || appId === 'chatgpt') {
    const beforeToml = readTextOrEmpty(paths.configToml)
    const preToml = applyCommonTomlSnippets(beforeToml, commonDoc, appId)
    const providerKey = usesRouter ? 'clawpanel' : slugifyProvider(provider)
    const baseUrl = usesRouter
      ? `http://127.0.0.1:${activePort}/app/${appId}/v1`
      : provider.baseUrl
    const wireApi = usesRouter || provider.protocol === 'openai-responses' ? 'responses' : 'chat'
    const nextToml = patchTomlDocument(preToml, {
      root: {
        model_provider: providerKey,
        model: modelId || null,
      },
      sections: {
        [`model_providers.${providerKey}`]: {
          name: usesRouter ? 'ClawPanel Smart Router' : provider.name,
          base_url: baseUrl,
          wire_api: wireApi,
          requires_openai_auth: true,
        },
      },
    })
    pushFile(
      paths.configToml,
      beforeToml,
      nextToml,
      appId === 'chatgpt'
        ? '无损更新 ChatGPT / Codex 桌面端 config.toml（保留全部注释与自定义配置）'
        : '无损更新 Codex config.toml（保留全部注释与自定义配置）'
    )

    const beforeAuth = readTextOrEmpty(paths.authJson)
    const authDoc = readJsonObjectStrict(paths.authJson)
    const nextAuth = {
      ...authDoc,
      OPENAI_API_KEY: usesRouter ? router.token : provider.apiKey,
    }
    delete nextAuth.tokens
    delete nextAuth.last_refresh
    if (nextAuth.auth_mode === 'chatgpt') delete nextAuth.auth_mode
    pushFile(paths.authJson, beforeAuth, JSON.stringify(nextAuth, null, 2) + '\n', '更新 Codex auth.json 鉴权密钥（清理过期 OAuth 残留）')
  } else if (appId === 'gemini-cli') {
    const beforeEnv = readTextOrEmpty(paths.envFile)
    const nextEnv = patchEnvFile(beforeEnv, {
      ...commonEnvPairs,
      GOOGLE_GEMINI_BASE_URL: usesRouter
        ? `http://127.0.0.1:${activePort}/app/gemini-cli`
        : provider.baseUrl,
      GEMINI_API_KEY: usesRouter ? router.token : provider.apiKey,
      GEMINI_MODEL: modelId || null,
    })
    pushFile(paths.envFile, beforeEnv, nextEnv, '精准更新 Gemini CLI .env')

    const beforeSettings = readTextOrEmpty(paths.settings)
    const beforeSettingsDoc = readJsonObjectStrict(paths.settings)
    const settingsDoc = applyCommonJsonSnippets(beforeSettingsDoc, commonDoc, appId)
    const nextSettings = {
      ...settingsDoc,
      security: {
        ...(settingsDoc.security || {}),
        auth: {
          ...(settingsDoc.security?.auth || {}),
          selectedType: 'gemini-api-key',
        },
      },
    }
    pushFile(
      paths.settings,
      beforeSettings,
      serializeJsonPreservingComments(beforeSettings, beforeSettingsDoc, nextSettings),
      '确保 Gemini CLI 使用 API Key 认证模式'
    )
  } else if (appId === 'qwen-code') {
    const beforeEnv = readTextOrEmpty(paths.envFile)
    const nextEnv = patchEnvFile(beforeEnv, {
      ...commonEnvPairs,
      OPENAI_BASE_URL: usesRouter
        ? `http://127.0.0.1:${activePort}/app/qwen-code/v1`
        : provider.baseUrl,
      OPENAI_API_KEY: usesRouter ? router.token : provider.apiKey,
      OPENAI_MODEL: modelId || null,
    })
    pushFile(paths.envFile, beforeEnv, nextEnv, '精准更新 Qwen Code .env')

    const beforeSettings = readTextOrEmpty(paths.settings)
    const settingsDoc = applyCommonJsonSnippets(readJsonObjectStrict(paths.settings), commonDoc, appId)
    const nextSettings = {
      ...settingsDoc,
      security: {
        ...(settingsDoc.security || {}),
        auth: {
          ...(settingsDoc.security?.auth || {}),
          selectedType: 'openai',
        },
      },
    }
    if (modelId) {
      nextSettings.model = { ...(settingsDoc.model && typeof settingsDoc.model === 'object' ? settingsDoc.model : {}), name: modelId }
    } else if (nextSettings.model && typeof nextSettings.model === 'object') {
      const nextModel = { ...nextSettings.model }
      delete nextModel.name
      if (Object.keys(nextModel).length) nextSettings.model = nextModel
      else delete nextSettings.model
    }
    pushFile(paths.settings, beforeSettings, JSON.stringify(nextSettings, null, 2) + '\n', '更新 Qwen Code settings.json 认证与默认模型')
  } else if (appId === 'kimi-code') {
    const beforeToml = readTextOrEmpty(paths.configToml)
    const preToml = applyCommonTomlSnippets(beforeToml, commonDoc, appId)
    const providerKey = usesRouter ? 'clawpanel' : slugifyProvider(provider)
    const baseUrl = usesRouter
      ? `http://127.0.0.1:${activePort}/app/kimi-code/v1`
      : provider.baseUrl
    const apiKey = usesRouter ? router.token : provider.apiKey
    const sections = {
      [`providers.${providerKey}`]: {
        type: 'openai_legacy',
        base_url: baseUrl,
        api_key: apiKey,
      },
    }
    if (modelId) {
      sections[`models.${formatTomlKey(modelId)}`] = {
        provider: providerKey,
        model: modelId,
      }
    }
    const nextToml = patchTomlDocument(preToml, {
      root: { default_model: modelId || null },
      sections,
    })
    pushFile(paths.configToml, beforeToml, nextToml, '无损更新 Kimi Code config.toml（保留原有注释与模型表）')
  } else if (appId === 'minimax-code') {
    const beforeYaml = readTextOrEmpty(paths.configYaml)
    validateYamlMappingStrict(beforeYaml, paths.configYaml)
    const baseUrl = usesRouter
      ? `http://127.0.0.1:${activePort}/app/minimax-code`
      : provider.baseUrl
    const apiKey = usesRouter ? router.token : provider.apiKey
    const proto = usesRouter || provider.protocol === 'anthropic-messages' ? 'anthropic' : 'openai'
    const nextYaml = patchYamlSection(beforeYaml, 'custom_provider', {
      base_url: baseUrl,
      api_key: apiKey,
      model: modelId || null,
      protocol: proto,
    })
    pushFile(paths.configYaml, beforeYaml, nextYaml, '更新 MiniMax Code config.yaml 自定义渠道')
  } else if (['qoder-cli', 'zcode', 'step-code'].includes(appId)) {
    const before = readTextOrEmpty(paths.settings)
    const doc = applyCommonJsonSnippets(readJsonObjectStrict(paths.settings), commonDoc, appId)
    const baseUrl = usesRouter
      ? `http://127.0.0.1:${activePort}/app/${appId}/v1`
      : provider.baseUrl
    const apiKey = usesRouter ? router.token : provider.apiKey
    const provName = usesRouter ? 'ClawPanel Smart Router' : provider.name
    const nextProv = {
      ...(doc.provider && typeof doc.provider === 'object' ? doc.provider : {}),
      name: provName,
      baseUrl,
      apiKey,
    }
    if (modelId) nextProv.model = modelId
    else delete nextProv.model
    const nextDoc = {
      ...doc,
      baseUrl,
      apiKey,
      provider: nextProv,
    }
    if (modelId) nextDoc.model = modelId
    else delete nextDoc.model
    const appLabel = appId === 'zcode' ? 'ZCode' : (appId === 'step-code' ? 'Step Code' : 'Qoder CLI')
    pushFile(paths.settings, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 ${appLabel} settings.json 模型配置`)
  } else if (appId === 'aider') {
    const before = readTextOrEmpty(paths.primaryConfig)
    validateYamlMappingStrict(before, paths.primaryConfig)
    const baseUrl = usesRouter
      ? `http://127.0.0.1:${activePort}/app/aider/v1`
      : provider.baseUrl
    const apiKey = usesRouter ? router.token : provider.apiKey
    const formattedModel = modelId
      ? (modelId.startsWith('openai/') ? modelId : `openai/${modelId}`)
      : ''
    const eol = before.includes('\r\n') ? '\r\n' : '\n'
    const lines = before ? before.split(/\r?\n/) : []
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    const kv = new Map([
      ['openai-api-base', baseUrl],
      ['openai-api-key', apiKey],
      ['model', formattedModel || null],
    ])
    for (let i = 0; i < lines.length; i++) {
      if (/^\s/.test(lines[i]) || lines[i].trimStart().startsWith('#')) continue
      const m = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (m && kv.has(m[1])) {
        const val = kv.get(m[1])
        kv.delete(m[1])
        if (val === null) lines[i] = null
        else lines[i] = `${m[1]}: ${JSON.stringify(val)}`
      }
    }
    const filtered = lines.filter(l => l !== null)
    for (const [k, v] of kv.entries()) {
      if (v !== null) filtered.push(`${k}: ${JSON.stringify(v)}`)
    }
    const after = filtered.length ? filtered.join(eol) + eol : ''
    pushFile(paths.primaryConfig, before, after, '更新 Aider .aider.conf.yml 配置')
  } else if (appId === 'grok-cli') {
    const beforeToml = readTextOrEmpty(paths.primaryConfig)
    const preToml = applyCommonTomlSnippets(beforeToml, commonDoc, appId)
    const baseUrl = usesRouter
      ? `http://127.0.0.1:${activePort}/app/grok-cli/v1`
      : provider.baseUrl
    const apiKey = usesRouter ? router.token : provider.apiKey
    const nextToml = patchTomlDocument(preToml, {
      root: {
        base_url: baseUrl,
        model: modelId || null,
      },
    })
    pushFile(paths.primaryConfig, beforeToml, nextToml, '无损更新 Grok CLI config.toml（保留原有注释与配置）')

    if (paths.secondaryFile) {
      const beforeAuth = readTextOrEmpty(paths.secondaryFile)
      const authDoc = readJsonObjectStrict(paths.secondaryFile)
      const nextAuth = { ...authDoc, apiKey }
      pushFile(paths.secondaryFile, beforeAuth, JSON.stringify(nextAuth, null, 2) + '\n', '更新 Grok CLI auth.json API Key')
    }
  } else if ([
    'antigravity', 'grok-build', 'claude-desktop', 'copilot-cli',
    'devin-desktop', 'cline', 'roo-code', 'kiro', 'codebuddy', 'factory-droid',
    'trae', 'zed', 'workbuddy-ai', 'xintian-claw',
  ].includes(appId)) {
    warnings.push('该应用的模型账号由客户端自身安全管理，ClawPanel 不篡改其登录态；请前往「共享资产」统一管理其 MCP、规则与 Skills')
  } else if (appId === 'openclaw') {
    const before = readTextOrEmpty(paths.config)
    const doc = applyCommonJsonSnippets(readJsonObjectStrict(paths.config), commonDoc, appId)
    const providerKey = usesRouter ? 'clawpanel-router' : slugifyProvider(provider)
    // 官方通道走本地路由时需补齐 OpenClaw 兼容元数据，避免客户端注入 store/prompt_cache 等官网不接受字段
    const isOfficialTarget = usesRouter && (providerId === 'clawpanel-official' || modelId.startsWith('official/'))
    const officialProviderModels = isPlainObject(doc.models?.providers?.['clawpanel-official'])
      ? doc.models.providers['clawpanel-official'].models
      : null
    const officialCompat = {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsPromptCacheKey: false,
      maxTokensField: 'max_tokens',
    }
    const models = (provider?.models?.length ? provider.models : (modelId ? [{ id: modelId, name: modelId }] : []))
      .map(m => {
        const entry = { ...m, id: m.id, name: m.name || m.id }
        const isOfficialEntry = isOfficialTarget && (String(entry.id || '').startsWith('official/') || provider === null)
        if (!isOfficialEntry) return entry
        const officialMeta = Array.isArray(officialProviderModels)
          ? officialProviderModels.find(item => isPlainObject(item) && item.id === entry.id)
          : null
        // 复用官网通道已保存的真实上下文与输出上限；缺失或非法时回退到保守默认值
        const contextWindow = Number.isSafeInteger(officialMeta?.contextWindow) && officialMeta.contextWindow > 0
          ? officialMeta.contextWindow
          : 200000
        const rawMaxTokens = Number.isSafeInteger(officialMeta?.maxTokens) && officialMeta.maxTokens > 0
          ? officialMeta.maxTokens
          : 2048
        return {
          ...entry,
          contextWindow,
          maxTokens: Math.min(8192, Math.max(1, rawMaxTokens)),
          reasoning: false,
          input: ['text'],
          compat: { ...officialCompat },
        }
      })
    const prevProviders = doc.models?.providers && typeof doc.models.providers === 'object' ? doc.models.providers : {}
    const providerEntry = usesRouter
      ? {
          baseUrl: `http://127.0.0.1:${activePort}/app/openclaw/v1`,
          api: 'openai-completions',
          apiKey: router.token,
          models,
        }
      : {
          ...(prevProviders[providerKey] || {}),
          ...(provider.providerConfig || {}),
          baseUrl: provider.baseUrl,
          api: provider.protocol,
          apiKey: provider.apiKeyRef || provider.apiKey,
          models,
        }
    const nextDoc = {
      ...doc,
      models: {
        ...(doc.models || {}),
        providers: { ...prevProviders, [providerKey]: providerEntry },
      },
    }
    if (modelId) {
      const primary = `${providerKey}/${modelId}`
      const nextDefaults = {
        ...(doc.agents?.defaults || {}),
        model: {
          ...(doc.agents?.defaults?.model || {}),
          primary,
        },
      }
      // 仅当原有模型声明表非空时才补齐新主模型条目，避免无端创建 agents.defaults.models
      const prevAgentModels = doc.agents?.defaults?.models
      if (isPlainObject(prevAgentModels) && Object.keys(prevAgentModels).length > 0) {
        const nextAgentModels = { ...prevAgentModels }
        nextAgentModels[primary] ??= {}
        nextDefaults.models = nextAgentModels
      }
      // 若存在 modelPolicy.allow 白名单，同步纳入新主模型，避免被策略拦截
      const prevModelPolicy = doc.agents?.defaults?.modelPolicy
      if (isPlainObject(prevModelPolicy) && Array.isArray(prevModelPolicy.allow)) {
        const nextAllow = [...prevModelPolicy.allow]
        if (!nextAllow.includes(primary)) nextAllow.push(primary)
        nextDefaults.modelPolicy = { ...prevModelPolicy, allow: nextAllow }
      }
      nextDoc.agents = {
        ...(doc.agents || {}),
        defaults: nextDefaults,
      }
    } else {
      if (nextDoc.agents?.defaults?.model && typeof nextDoc.agents.defaults.model === 'object') {
        const nextModel = { ...nextDoc.agents.defaults.model }
        delete nextModel.primary
        nextDoc.agents = {
          ...nextDoc.agents,
          defaults: {
            ...nextDoc.agents.defaults,
            model: nextModel,
          },
        }
      }
      warnings.push('目标线路未指定默认模型，已清除旧模型指针「agents.defaults.model.primary」，请为 OpenClaw 选择具体模型')
    }
    pushFile(paths.config, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 OpenClaw provider「${providerKey}」`)
  } else if (appId === 'hermes') {
    const beforeYaml = readTextOrEmpty(paths.configYaml)
    validateYamlMappingStrict(beforeYaml, paths.configYaml)
    const beforeEnv = readTextOrEmpty(paths.envFile)
    const envUpdates = usesRouter
      ? {
          ...commonEnvPairs,
          OPENAI_BASE_URL: `http://127.0.0.1:${activePort}/app/hermes/v1`,
          OPENAI_API_KEY: router.token,
        }
      : (provider.protocol === 'anthropic-messages'
        ? { ...commonEnvPairs, OPENAI_BASE_URL: null, OPENAI_API_KEY: null, ANTHROPIC_API_KEY: provider.apiKey }
        : (provider.protocol === 'google-generative-ai'
          ? { ...commonEnvPairs, OPENAI_BASE_URL: null, OPENAI_API_KEY: null, GOOGLE_API_KEY: provider.apiKey }
          : { ...commonEnvPairs, OPENAI_BASE_URL: provider.baseUrl, OPENAI_API_KEY: provider.apiKey }))
    pushFile(paths.envFile, beforeEnv, patchEnvFile(beforeEnv, envUpdates), '更新 Hermes .env 凭据与地址')

    const targetProvider = usesRouter
      ? 'custom'
      : (provider.protocol === 'anthropic-messages' ? 'anthropic' : (provider.protocol === 'google-generative-ai' ? 'gemini' : 'custom'))
    pushFile(paths.configYaml, beforeYaml, patchHermesModelYaml(beforeYaml, { provider: targetProvider, model: modelId }), '更新 Hermes config.yaml 默认模型')
  } else if (appId === 'opencode') {
    const before = readTextOrEmpty(paths.config)
    const beforeDoc = readJsonObjectStrict(paths.config)
    const doc = applyCommonJsonSnippets(beforeDoc, commonDoc, appId)
    const providerKey = usesRouter ? 'clawpanel-router' : slugifyProvider(provider)
    const modelMap = {}
    for (const m of provider?.models || []) {
      if (m?.id) modelMap[m.id] = { name: m.name || m.id }
    }
    if (modelId && !modelMap[modelId]) modelMap[modelId] = { name: modelId }
    const npmPkg = usesRouter
      ? '@ai-sdk/openai-compatible'
      : (provider.protocol === 'anthropic-messages'
        ? '@ai-sdk/anthropic'
        : ((provider.protocol === 'openai-completions' || provider.protocol === 'openai-responses')
          ? '@ai-sdk/openai'
          : (provider.protocol === 'google-generative-ai' ? '@ai-sdk/google' : '@ai-sdk/openai-compatible')))
    const nextDoc = {
      ...doc,
      provider: {
        ...(doc.provider || {}),
        [providerKey]: {
          npm: npmPkg,
          name: usesRouter ? 'ClawPanel Router' : provider.name,
          options: {
            baseURL: usesRouter
              ? `http://127.0.0.1:${activePort}/app/opencode/v1`
              : provider.baseUrl,
            apiKey: usesRouter ? router.token : provider.apiKey,
          },
          models: modelMap,
        },
      },
    }
    if (modelId) {
      nextDoc.model = `${providerKey}/${modelId}`
    } else {
      delete nextDoc.model
      warnings.push('目标线路未指定默认模型，已清除旧模型指针「model」，请为 OpenCode 选择具体模型')
    }
    pushFile(paths.config, before, serializeJsonPreservingComments(before, beforeDoc, nextDoc), `更新 OpenCode 配置「${providerKey}」`)
  } else if (appId === 'pi' || appId === 'oh-my-pi') {
    const before = readTextOrEmpty(paths.modelsJson)
    const doc = applyCommonJsonSnippets(readJsonObjectStrict(paths.modelsJson), commonDoc, appId)
    const providerKey = usesRouter ? 'clawpanel-router' : slugifyProvider(provider)
    const appLabel = appId === 'oh-my-pi' ? 'Oh My Pi' : 'Pi'
    const models = (provider?.models?.length ? provider.models : (modelId ? [{ id: modelId, name: modelId }] : []))
      .map(m => ({ id: m.id, name: m.name || m.id }))
    const nextDoc = {
      ...doc,
      providers: {
        ...(doc.providers || {}),
        [providerKey]: {
          baseUrl: usesRouter
            ? `http://127.0.0.1:${activePort}/app/${appId}/v1`
            : provider.baseUrl,
          api: usesRouter ? 'openai-completions' : provider.protocol,
          apiKey: usesRouter ? router.token : provider.apiKey,
          models,
        },
      },
    }
    pushFile(paths.modelsJson, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 ${appLabel} models.json「${providerKey}」`)

    const settingsPath = path.join(paths.configDir, 'settings.json')
    const beforeSet = readTextOrEmpty(settingsPath)
    const setDoc = readJsonObjectStrict(settingsPath)
    const nextSet = {
      ...setDoc,
      defaultProvider: providerKey,
    }
    if (modelId) nextSet.defaultModel = modelId
    else delete nextSet.defaultModel
    pushFile(settingsPath, beforeSet, JSON.stringify(nextSet, null, 2) + '\n', `更新 ${appLabel} settings.json 默认模型`)
  } else if (appId === 'deepseek-harness') {
    const before = readTextOrEmpty(paths.primaryConfig)
    const doc = applyCommonJsonSnippets(readJsonObjectStrict(paths.primaryConfig), commonDoc, appId)
    const providerKey = usesRouter ? 'clawpanel-router' : slugifyProvider(provider)
    const models = (provider?.models?.length ? provider.models : (modelId ? [{ id: modelId, name: modelId }] : []))
      .map(m => ({ id: m.id, name: m.name || m.id }))
    const nextDoc = {
      ...doc,
      providerId: providerKey,
      name: usesRouter ? 'ClawPanel Smart Router' : provider.name,
      api: usesRouter ? 'openai-completions' : provider.protocol,
      baseURL: usesRouter
        ? `http://127.0.0.1:${activePort}/app/deepseek-harness/v1`
        : provider.baseUrl,
      apiKey: usesRouter ? router.token : provider.apiKey,
      models,
    }
    if (modelId) {
      nextDoc.defaultModel = modelId
      delete nextDoc.model
    } else {
      delete nextDoc.defaultModel
      delete nextDoc.model
    }
    pushFile(paths.primaryConfig, before, JSON.stringify(nextDoc, null, 2) + '\n', `更新 DeepSeek Harness switch-provider.json「${providerKey}」`)
  }

  if (usesRouter && plannedFiles.some(f => isWslUncPath(f.path))) {
    warnings.push('检测到目标配置位于 WSL 路径（\\\\wsl.localhost 或 \\\\wsl$），WSL2 默认网络下 127.0.0.1 指向子系统内部；如需代理请开启 WSL mirrored 网络模式或 localhostForwarding')
  }

  return {
    appId,
    routeMode,
    providerId,
    modelId,
    files: plannedFiles,
    warnings,
  }
}

/** 原子执行应用：快照 -> 写入 -> 回读校验（失败自动回滚） -> 持久化绑定 */
export function applyAppPlan(store, intent, opts = {}) {
  const plan = planAppApply(store, intent, opts)
  const createdSnapshots = []
  const filesWritten = []

  try {
    for (const file of plan.files) {
      if (!file.changed) continue
      const snap = captureSnapshot(store, plan.appId, file.path, `apply:${plan.routeMode}:${plan.providerId || 'router'}`)
      createdSnapshots.push(snap)
      writeTextAtomic(file.path, file.after, { sensitive: true })
      const readback = fs.readFileSync(file.path, 'utf8')
      if (readback !== file.after) {
        throw new Error(`写入后回读核对不一致: ${file.path}`)
      }
      filesWritten.push(file.path)
    }
  } catch (err) {
    // 发生任意写入错误，立即按逆序恢复本次全部快照
    for (const snap of createdSnapshots.reverse()) {
      try { restoreSnapshot(store, snap.id) } catch {}
    }
    throw err
  }

  const prev = store.getAppBinding(plan.appId) || {}
  const providerChanged = Boolean(plan.providerId) && plan.providerId !== prev.activeProviderId
  const binding = {
    appId: plan.appId,
    routeMode: plan.routeMode,
    activeProviderId: plan.providerId || prev.activeProviderId || '',
    // 切换了不同渠道且目标线路无默认模型时，绝不用旧渠道模型反向污染 switch.db
    activeModelId: plan.modelId || (providerChanged ? '' : (prev.activeModelId || '')),
    tierModels: intent?.tierModels ?? prev.tierModels ?? {},
    failoverChain: Array.isArray(intent?.failoverChain) ? intent.failoverChain : (prev.failoverChain || []),
    failoverEnabled: typeof intent?.failoverEnabled === 'boolean' ? intent.failoverEnabled : (prev.failoverEnabled ?? true),
    officialFallback: typeof intent?.officialFallback === 'boolean' ? intent.officialFallback : (prev.officialFallback ?? false),
    lastSyncedHash: createdSnapshots[0]?.sha256Before || prev.lastSyncedHash || '',
    updatedAt: new Date().toISOString(),
  }
  store.upsertAppBinding(binding)

  return {
    ok: true,
    appId: plan.appId,
    routeMode: plan.routeMode,
    snapshots: createdSnapshots,
    filesWritten,
    warnings: plan.warnings,
    binding,
  }
}

/** 提取语义化版本号（支持可选要求前置 `v` 以避开 HTML/SVG 坐标数字误匹配） */
export function extractSemver(raw, { requireVPrefix = false } = {}) {
  const s = String(raw || '')
  if (!s) return ''
  if (requireVPrefix) {
    const matches = []
    const re = /(?:^|[^A-Za-z0-9_.-])[vV](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g
    let m
    while ((m = re.exec(s)) !== null) {
      matches.push(m[1])
    }
    if (!matches.length) return ''
    matches.sort((a, b) => compareSemver(b, a))
    return matches[0]
  }
  const m = s.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)
  return m ? m[1] : ''
}

function splitSemver(ver) {
  const clean = String(ver || '').trim().replace(/^[vV]/, '')
  const dash = clean.indexOf('-')
  const coreStr = dash >= 0 ? clean.slice(0, dash) : clean
  const preStr = dash >= 0 ? clean.slice(dash + 1) : ''
  const [maj = 0, min = 0, pat = 0] = coreStr.split('.').map(n => Number.parseInt(n, 10) || 0)
  const pre = preStr ? preStr.split('.') : []
  return { maj, min, pat, pre }
}

/** SemVer 2.0 语义比较（返回 -1 / 0 / 1） */
export function compareSemver(a, b) {
  const pa = splitSemver(a)
  const pb = splitSemver(b)
  for (const k of ['maj', 'min', 'pat']) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1
  }
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i]
    const ib = pb.pre[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    if (ia === ib) continue
    const na = /^\d+$/.test(ia)
    const nb = /^\d+$/.test(ib)
    if (na && nb) {
      const va = Number(ia)
      const vb = Number(ib)
      if (va !== vb) return va < vb ? -1 : 1
    } else if (na !== nb) {
      return na ? -1 : 1
    } else {
      return ia < ib ? -1 : 1
    }
  }
  return 0
}

/**
 * 解析 心甜Claw 运行态与真实客户端版本（与 xtcli 辅助工具版本严格区分）
 * 优先级：1. xtcli health --json -> 2. xtcli version --json -> 3. remote_prompts_cache.json -> 4. Windows PE / xtcli --version 兜底
 */
export function resolveXintianClientState(paths, binPath, detectBins = true) {
  const configDir = paths?.configDir || ''
  const debugFile = path.join(configDir, 'runtime', 'debug-server.json')
  const promptsCacheFile = path.join(configDir, 'remote_prompts_cache.json')
  let running = false
  let version = ''

  if (detectBins && binPath) {
    // 1. 单次 1200ms 快速调用 xtcli health --json 同时拿到 running 与 client_version
    const h = probeCommandOutput(binPath, ['health', '--json'], 1200)
    if (h.ok && h.stdout) {
      try {
        const doc = JSON.parse(h.stdout.trim())
        running = Boolean(doc?.ok)
        version = extractSemver(doc?.client_version || doc?.clientVersion || '')
      } catch {}
    }
    // 2. 若 health 未返回 client_version，尝试 xtcli version --json
    if (!version) {
      const v = probeCommandOutput(binPath, ['version', '--json'], 1200)
      if (v.ok && v.stdout) {
        try {
          const doc = JSON.parse(v.stdout.trim())
          version = extractSemver(doc?.client_version || doc?.clientVersion || '')
        } catch {}
      }
    }
  } else {
    try {
      if (fs.existsSync(debugFile)) {
        const doc = JSON.parse(fs.readFileSync(debugFile, 'utf8'))
        const port = Number(doc?.port)
        if (Number.isInteger(port) && port > 0 && port <= 65535 && doc?.ok !== false) {
          if (!detectBins) {
            running = true
          } else {
            const pid = Number(doc?.pid)
            if (Number.isInteger(pid) && pid > 0) {
              try {
                process.kill(pid, 0)
                running = true
              } catch {}
            }
          }
        }
      }
    } catch {}
  }

  // 3. 未运行或调试服务未响应时，从 ~/.xintian-claw/remote_prompts_cache.json 读取 app_version
  if (!version && isRegularFile(promptsCacheFile)) {
    try {
      const cacheDoc = JSON.parse(fs.readFileSync(promptsCacheFile, 'utf8'))
      version = extractSemver(cacheDoc?.app_version || cacheDoc?.appVersion || '')
    } catch {}
  }
  if (!version && running && isRegularFile(debugFile)) {
    try {
      const dbgDoc = JSON.parse(fs.readFileSync(debugFile, 'utf8'))
      version = extractSemver(dbgDoc?.client_version || dbgDoc?.clientVersion || '')
    } catch {}
  }

  // 4. Windows PE ProductVersion/FileVersion 兜底；前三者皆失败时才回退 xtcli --version
  if (!version && detectBins) {
    if (paths?.launchPath) {
      version = readWindowsExeVersionFast(paths.launchPath)
    }
    if (!version && binPath) {
      const raw = readVersionFast(binPath)
      version = extractSemver(raw) || raw
    }
  }

  return { running, version }
}

/** 检查应用最新版本（支持 npm 包 CLI、PyPI 包 CLI 与 心甜Claw 官网下载页版本比对） */
export async function checkAppUpdate(store, { appId } = {}, opts = {}) {
  const id = String(appId || '').trim()
  const meta = findCatalogApp(id)
  if (!meta) throw new Error(`未知工具: ${id}`)
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store?.openclawDir || path.join(homeDir, '.openclaw')
  const pref = store?.getAppPreference?.(id) || null
  const paths = resolveAppPaths(id, { homeDir, openclawDir, pref })

  let binPath = opts.binaryPath !== undefined
    ? opts.binaryPath
    : (meta.binary ? findBinaryInPath(meta.binary, { homeDir }) : null)
  if (!binPath && paths.cliPath && isRegularFile(paths.cliPath)) {
    binPath = paths.cliPath
  }
  if (binPath && isBrokenCliStub(id, binPath)) {
    binPath = null
  }
  const currentVersion = opts.currentVersion !== undefined
    ? extractSemver(String(opts.currentVersion || ''))
    : (id === 'xintian-claw'
      ? resolveXintianClientState(paths, binPath, true).version
      : extractSemver(binPath ? (readVersionFast(binPath) || readNpmPackageVersionFallback(binPath, meta)) : ''))

  if (id === 'xintian-claw') {
    const downloadUrl = String(opts.downloadPageUrl || meta.downloadUrl || 'https://xtclaw.xtnet.cc/download').trim()
    validateOutboundUrl(downloadUrl)
    const resp = await proxyAwareRequest(store, downloadUrl, {
      method: 'GET',
      headers: { accept: 'text/html,application/xhtml+xml,*/*' },
      timeoutMs: 6000,
    })
    if (resp.status >= 400) {
      throw new Error(`获取 心甜Claw 最新版本失败: HTTP ${resp.status}`)
    }
    const latestVersion = extractSemver(resp.text, { requireVPrefix: true })
    if (!latestVersion) {
      throw new Error('未能从下载页解析 心甜Claw 最新版本号')
    }
    const hasUpdate = Boolean(currentVersion && compareSemver(currentVersion, latestVersion) < 0)
    return {
      ok: true,
      appId: id,
      currentVersion,
      latestVersion,
      hasUpdate,
      packageName: '',
      installMethod: resolveInstallMethod(meta),
      canAutoUpgrade: false,
      downloadUrl: meta.downloadUrl || 'https://xtclaw.xtnet.cc/download',
    }
  }

  if (!meta.installPkg) {
    throw new Error(`${meta.name} 未配置自动版本检查源`)
  }

  if (resolveInstallMethod(meta) === 'pip') {
    const base = String(opts.pypiBaseUrl || 'https://pypi.org').trim().replace(/\/+$/, '')
    const url = `${base}/pypi/${encodeURIComponent(meta.installPkg)}/json`
    let latestVersion = ''
    let lastErr = ''
    try {
      validateOutboundUrl(url)
      const resp = await proxyAwareRequest(store, url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 10000,
      })
      if (resp.status >= 400) {
        lastErr = `HTTP ${resp.status}`
      } else {
        latestVersion = extractSemver(JSON.parse(resp.text)?.info?.version || '')
        if (!latestVersion) lastErr = '响应缺少 info.version 字段'
      }
    } catch (err) {
      lastErr = err?.name === 'AbortError' ? '请求超时' : String(err?.message || err)
    }
    if (!latestVersion) {
      throw new Error(`检查 ${meta.name} 最新版本失败: ${lastErr || '上游不可达'}`)
    }
    return {
      ok: true,
      appId: id,
      currentVersion,
      latestVersion,
      hasUpdate: Boolean(currentVersion && compareSemver(currentVersion, latestVersion) < 0),
      packageName: meta.installPkg,
      installMethod: 'pip',
      canAutoUpgrade: true,
      downloadUrl: '',
    }
  }

  const configuredReg = opts.npmRegistry !== undefined
    ? String(opts.npmRegistry || '').trim()
    : String(process.env.npm_config_registry || '').trim()
  const registries = []
  for (const r of [configuredReg, 'https://registry.npmmirror.com', 'https://registry.npmjs.org']) {
    const clean = String(r || '').trim().replace(/\/+$/, '')
    if (clean && !registries.includes(clean)) registries.push(clean)
  }

  const rawCurrentVersion = opts.currentVersion !== undefined
    ? String(opts.currentVersion || '')
    : currentVersion
  const targetNpmPkg = (
    id === 'openclaw'
    && (currentVersion.toLowerCase().includes('-zh') || rawCurrentVersion.toLowerCase().includes('-zh'))
  )
    ? '@qingchencloud/openclaw-zh'
    : meta.installPkg

  let latestVersion = ''
  let lastErr = ''
  for (const reg of registries) {
    const url = `${reg}/${targetNpmPkg}/latest`
    try {
      validateOutboundUrl(url)
      const resp = await proxyAwareRequest(store, url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 6000,
      })
      if (resp.status >= 400) {
        lastErr = `HTTP ${resp.status}`
        continue
      }
      const doc = JSON.parse(resp.text)
      const ver = extractSemver(doc?.version || '')
      if (ver) {
        latestVersion = ver
        break
      }
      lastErr = '响应缺少 version 字段'
    } catch (err) {
      lastErr = err?.name === 'AbortError' ? '请求超时' : String(err?.message || err)
    }
  }
  if (!latestVersion) {
    throw new Error(`检查 ${meta.name} 最新版本失败: ${lastErr || '上游不可达'}`)
  }

  const hasUpdate = Boolean(currentVersion && compareSemver(currentVersion, latestVersion) < 0)
  return {
    ok: true,
    appId: id,
    currentVersion,
    latestVersion,
    hasUpdate,
    packageName: targetNpmPkg,
    installMethod: 'npm',
    canAutoUpgrade: true,
    downloadUrl: '',
  }
}

/** 独立拉起可启动的桌面端应用（如 心甜Claw） */
export function launchApp(store, { appId } = {}, opts = {}) {
  const id = String(appId || '').trim()
  const meta = findCatalogApp(id)
  if (!meta) throw new Error(`未知工具: ${id}`)
  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store?.openclawDir || path.join(homeDir, '.openclaw')
  const pref = store?.getAppPreference?.(id) || null
  const paths = resolveAppPaths(id, { homeDir, openclawDir, pref })
  const candidate = String(opts.launchPath || paths.launchPath || '').trim()

  if (!candidate || !fs.existsSync(candidate)) {
    throw new Error(`未检测到 ${meta.name} 客户端可执行文件，请先下载安装`)
  }
  if (process.platform === 'darwin' && candidate.endsWith('.app')) {
    const child = spawn('open', ['-a', candidate], {
      detached: true,
      stdio: 'ignore',
    })
    child.on('error', () => {})
    child.unref()
  } else {
    const child = spawn(candidate, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    child.on('error', () => {})
    child.unref()
  }
  return { ok: true, appId: id, launchedPath: candidate }
}

function nearestExistingDir(targetPath) {
  let cur = path.resolve(targetPath)
  while (cur) {
    if (fs.existsSync(cur)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function validateConfigSyntaxAndWritability(filePath, configDir) {
  if (!filePath) {
    const baseDir = nearestExistingDir(configDir)
    if (!baseDir) return { ok: false, detail: `配置目录不存在且无法定位上级目录: ${configDir}` }
    try {
      fs.accessSync(baseDir, fs.constants.W_OK)
      return { ok: true, detail: `配置目录可写 (${configDir})` }
    } catch (err) {
      return { ok: false, detail: `配置目录不可写 (${baseDir}): ${err.message}` }
    }
  }
  if (!fs.existsSync(filePath)) {
    const dir = nearestExistingDir(path.dirname(filePath))
    if (!dir) return { ok: false, detail: `无法创建配置目录: ${path.dirname(filePath)}` }
    try {
      fs.accessSync(dir, fs.constants.W_OK)
      return { ok: true, detail: `配置文件尚未创建，目录可写（应用后自动生成: ${path.basename(filePath)}）` }
    } catch (err) {
      return { ok: false, detail: `配置目录不可写 (${dir}): ${err.message}` }
    }
  }
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile()) {
      return { ok: false, detail: `目标路径不是普通文件: ${filePath}` }
    }
    fs.accessSync(filePath, fs.constants.R_OK | fs.constants.W_OK)
    const raw = fs.readFileSync(filePath, 'utf8')
    const lower = filePath.toLowerCase()
    if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
      parseJsoncObject(raw, filePath)
    } else if (lower.endsWith('.toml')) {
      readSimpleToml(raw, { strict: true })
    } else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      validateYamlMappingStrict(raw, filePath)
    }
    return { ok: true, detail: `配置文件语法合法且可读写 (${path.basename(filePath)})` }
  } catch (err) {
    return { ok: false, detail: String(err?.message || err) }
  }
}

/** 4 步结构化兼容性体检：配置读写/语法、环境变量冲突、协议兼容性、1-Token 真实流式测活 */
export async function appCompatCheck(store, { appId, providerId = '', modelId = '', routeMode = '' } = {}, opts = {}) {
  const id = String(appId || '').trim()
  const meta = findCatalogApp(id)
  if (!meta) throw new Error(`未知工具: ${id}`)

  const homeDir = opts.homeDir || os.homedir()
  const openclawDir = opts.openclawDir || store?.openclawDir || path.join(homeDir, '.openclaw')
  const pref = store?.getAppPreference?.(id) || null
  const paths = resolveAppPaths(id, { homeDir, openclawDir, pref })
  const binding = store?.getAppBinding?.(id) || null
  const effRouteMode = String(routeMode || binding?.routeMode || 'direct').trim() || 'direct'
  const usesRouter = effRouteMode === 'router' || effRouteMode === 'aggregate'
  const effProviderId = String(providerId || binding?.activeProviderId || '').trim()
  const effModelId = String(modelId || binding?.activeModelId || '').trim()

  const checks = []

  // 1. config: 配置文件可读性、语法合规性、可写性
  const primaryRes = validateConfigSyntaxAndWritability(paths.primaryConfig, paths.configDir)
  let secondaryRes = { ok: true, detail: '' }
  if (primaryRes.ok && paths.secondaryFile && fs.existsSync(paths.secondaryFile)) {
    secondaryRes = validateConfigSyntaxAndWritability(paths.secondaryFile, paths.configDir)
  }
  if (!primaryRes.ok || !secondaryRes.ok) {
    checks.push({
      id: 'config',
      label: '配置文件检查',
      status: 'fail',
      detail: !primaryRes.ok ? primaryRes.detail : secondaryRes.detail,
      fixAction: '',
    })
  } else {
    checks.push({
      id: 'config',
      label: '配置文件检查',
      status: 'pass',
      detail: primaryRes.detail,
      fixAction: '',
    })
  }

  // 2. env: 环境变量冲突扫描（按 appId 精确过滤）
  const envScan = scanEnvConflicts({
    homeDir,
    includeProcessEnv: opts.includeProcessEnv !== false,
  })
  const relevantEnv = (envScan.conflicts || []).filter(c => Array.isArray(c.affectedApps) && c.affectedApps.includes(id))
  if (relevantEnv.length > 0) {
    const names = Array.from(new Set(relevantEnv.map(c => c.varName)))
    checks.push({
      id: 'env',
      label: '环境变量冲突',
      status: 'warn',
      detail: `检测到 ${relevantEnv.length} 处可能覆盖 ${meta.name} 的环境变量（${names.join(', ')}），建议在「状态体检」中注释清理`,
      fixAction: '',
    })
  } else {
    checks.push({
      id: 'env',
      label: '环境变量冲突',
      status: 'pass',
      detail: `未检测到影响 ${meta.name} 的外部环境变量冲突`,
      fixAction: '',
    })
  }

  // 3. protocol: 协议兼容性检查（直连模式跨协议时提示一键切换至本地路由）
  let resolvedProv = null
  if (!meta.capabilities?.provider) {
    checks.push({
      id: 'protocol',
      label: '协议兼容性',
      status: 'pass',
      detail: `${meta.name} 由客户端自身管理模型接口，无需协议互转`,
      fixAction: '',
    })
  } else if (effProviderId === 'clawpanel-official') {
    if (!usesRouter) {
      checks.push({
        id: 'protocol',
        label: '协议兼容性',
        status: 'warn',
        detail: 'ClawPanel 官方通道受本机保险库保护，需切换为本地路由模式接入（将自动启用协议互转与纠偏）',
        fixAction: 'switch_to_router',
      })
    } else {
      checks.push({
        id: 'protocol',
        label: '协议兼容性',
        status: 'pass',
        detail: `已开启本地路由，ClawPanel 官方通道自动适配 ${meta.nativeProtocol}`,
        fixAction: '',
      })
    }
  } else if (!effProviderId) {
    checks.push({
      id: 'protocol',
      label: '协议兼容性',
      status: 'warn',
      detail: '尚未选择模型渠道，请先选择渠道后再检查协议兼容性',
      fixAction: '',
    })
  } else {
    resolvedProv = store.getProviderPrivate(effProviderId)
    if (!resolvedProv) {
      checks.push({
        id: 'protocol',
        label: '协议兼容性',
        status: 'fail',
        detail: `未找到指定的模型渠道: ${effProviderId}`,
        fixAction: '',
      })
    } else if (resolvedProv.protocol !== meta.nativeProtocol) {
      if (usesRouter) {
        checks.push({
          id: 'protocol',
          label: '协议兼容性',
          status: 'pass',
          detail: `已启用本地智能路由，将自动完成 ${meta.nativeProtocol} <-> ${resolvedProv.protocol} 协议互转与请求纠偏`,
          fixAction: '',
        })
      } else {
        checks.push({
          id: 'protocol',
          label: '协议兼容性',
          status: 'warn',
          detail: `协议不匹配：${meta.name} 原生使用 ${meta.nativeProtocol}，所选渠道「${resolvedProv.name}」为 ${resolvedProv.protocol}；建议切换至本地路由以自动协议互转与纠偏`,
          fixAction: 'switch_to_router',
        })
      }
    } else {
      checks.push({
        id: 'protocol',
        label: '协议兼容性',
        status: 'pass',
        detail: `原生协议完全匹配（${meta.nativeProtocol}）`,
        fixAction: '',
      })
    }
  }

  // 4. stream: 1-Token 真实流式测活（官方通道仅验证登录与凭证就绪）
  if (!meta.capabilities?.provider) {
    checks.push({
      id: 'stream',
      label: '1-Token 流式测活',
      status: 'pass',
      detail: '非模型接入类工具，无需执行流式测活',
      fixAction: '',
    })
  } else if (!effProviderId) {
    checks.push({
      id: 'stream',
      label: '1-Token 流式测活',
      status: 'warn',
      detail: '尚未指定渠道，跳过流式连通性测试',
      fixAction: '',
    })
  } else if (effProviderId === 'clawpanel-official') {
    const official = resolveOfficialProvider(store)
    if (official && official.baseUrl && official.apiKey) {
      const mLabel = effModelId || official.defaultModel || official.models?.[0]?.id || '默认模型'
      checks.push({
        id: 'stream',
        label: '1-Token 流式测活',
        status: 'pass',
        detail: `ClawPanel 官方通道账号与凭证就绪（目标模型: ${mLabel}）`,
        fixAction: '',
      })
    } else {
      checks.push({
        id: 'stream',
        label: '1-Token 流式测活',
        status: 'warn',
        detail: 'ClawPanel 官方通道尚未登录或凭证未同步，请先登录官方账号',
        fixAction: '',
      })
    }
  } else if (!resolvedProv) {
    checks.push({
      id: 'stream',
      label: '1-Token 流式测活',
      status: 'fail',
      detail: `未找到渠道 ${effProviderId}，无法执行流式测活`,
      fixAction: '',
    })
  } else {
    try {
      const sc = await streamCheckProvider(store, { providerId: effProviderId, modelId: effModelId })
      if (sc.ok) {
        checks.push({
          id: 'stream',
          label: '1-Token 流式测活',
          status: 'pass',
          detail: `流式响应正常（模型 ${sc.modelId}，TTFB ${sc.ttfbMs}ms）`,
          fixAction: '',
        })
      } else {
        checks.push({
          id: 'stream',
          label: '1-Token 流式测活',
          status: 'fail',
          detail: `流式测活失败: ${sc.error || `HTTP ${sc.statusCode}`}`,
          fixAction: '',
        })
      }
    } catch (err) {
      checks.push({
        id: 'stream',
        label: '1-Token 流式测活',
        status: 'fail',
        detail: `流式测活异常: ${String(err?.message || err)}`,
        fixAction: '',
      })
    }
  }

  let overall = 'pass'
  if (checks.some(c => c.status === 'fail')) overall = 'fail'
  else if (checks.some(c => c.status === 'warn')) overall = 'warn'

  return {
    ok: true,
    appId: id,
    providerId: effProviderId,
    modelId: effModelId,
    overall,
    checks,
  }
}
