/**
 * 跨工具 Skills 统一中心仓与安全分发引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/skills_hub.rs` 保持 100% 行为一致：
 * - 中心仓 SSOT：`openclawDir/clawpanel/skills/<slug>/`
 * - 支持显式 `installMode`（`symlink` | `copy`），Unix 优先 symlink、Windows 优先 NTFS Junction
 * - 严格防止自导入删源、原生目录误删，支持重复安装保留并刷新已分发工具与 Hermes 分类子目录扫描
 * - ZIP 安全校验：50MB 解压总上限（防 Zip-Bomb）、拒绝 symlink/加密条目、完整 ZIP64 与路径边界防护
 * - GitHub 仓自动探测默认分支（`main` -> `master` 回退）、URL 路径编码、500 文件上限、`truncated`/限流提示与更新检测
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { APP_CATALOG, findCatalogApp, resolveAppPaths } from './catalog.js'
import { proxyAwareRequest } from './presets-net.js'

const MANAGED_MARKER = '.clawpanel-managed.json'
const META_SKILL_REPOS = 'skill_repos'
const META_SKILL_REPO_VERSIONS = 'skill_repo_versions'
const MAX_ZIP_COMPRESSED_BYTES = 25 * 1024 * 1024
const MAX_ZIP_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
const MAX_ZIP_FILES = 2000
const MAX_REPO_SKILL_FILES = 500
const SKILLHUB_COS_BASE = 'https://skillhub-1388575217.cos.ap-guangzhou.myqcloud.com'
const SKILLHUB_API_BASE = 'https://lightmake.site/api/v1'

export function centralSkillsDir(openclawDir) {
  return path.join(openclawDir, 'clawpanel', 'skills')
}

export function sanitizeSlug(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!cleaned || cleaned.includes('..') || cleaned.includes('/') || cleaned.includes('\\')) {
    throw new Error(`无效的 Skill 标识: ${raw}`)
  }
  return cleaned
}

function normalizeInstallMode(rawMode, fallback = 'symlink') {
  const m = String(rawMode || '').trim().toLowerCase()
  if (m === 'copy') return 'copy'
  if (m === 'symlink' || m === 'junction') return 'symlink'
  return fallback === 'copy' ? 'copy' : 'symlink'
}

function canonicalDirKey(p) {
  if (!p) return ''
  let resolved
  try {
    resolved = fs.realpathSync(p)
  } catch {
    resolved = path.resolve(p)
  }
  const norm = resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function isSameOrNestedDir(srcPath, destPath) {
  const srcKey = canonicalDirKey(srcPath)
  const destKey = canonicalDirKey(destPath)
  if (!srcKey || !destKey) return { same: false, nested: false }
  if (srcKey === destKey) return { same: true, nested: false }
  if (srcKey.startsWith(`${destKey}/`) || destKey.startsWith(`${srcKey}/`)) {
    return { same: false, nested: true }
  }
  return { same: false, nested: false }
}

/** 从 SKILL.md 文本提取 Frontmatter 的 name、description 及是否显式声明 name */
export function parseSkillFrontmatterText(rawText, fallbackSlug) {
  const raw = String(rawText || '')
  let name = fallbackSlug
  let description = ''
  let hasExplicitName = false
  const trimmed = raw.replace(/^\uFEFF/, '')
  if (trimmed.startsWith('---')) {
    const end = trimmed.indexOf('\n---', 3)
    if (end > 0) {
      const fm = trimmed.slice(3, end)
      for (const line of fm.split(/\r?\n/)) {
        const idx = line.indexOf(':')
        if (idx < 0) continue
        const k = line.slice(0, idx).trim()
        const v = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
        if (k === 'name' && v) {
          name = v
          hasExplicitName = true
        } else if (k === 'description' && v) {
          description = v
        }
      }
    }
  }
  if (!description) {
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim()
      if (l && !l.startsWith('---') && !l.startsWith('#')) {
        description = l.slice(0, 140)
        break
      }
    }
  }
  return { name, description, hasExplicitName }
}

export function parseSkillFrontmatter(skillDir, fallbackSlug) {
  let raw = ''
  try { raw = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8') } catch {}
  const { name, description } = parseSkillFrontmatterText(raw, fallbackSlug)
  return { name, description }
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === MANAGED_MARKER) continue
    const from = path.join(src, entry.name)
    const to = path.join(dst, entry.name)
    if (entry.isDirectory()) copyDirRecursive(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

/** 安全原子替换目录：先拷贝/准备暂存目录，再借助临时备份完成替换 */
function swapStagingDirIntoDest(stagingDir, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  let hasOld = false
  try { fs.lstatSync(dest); hasOld = true } catch {}
  if (!hasOld) {
    fs.renameSync(stagingDir, dest)
    return
  }
  const bakDir = path.join(path.dirname(dest), `.tmp-bak-${path.basename(dest)}-${process.pid}-${Date.now()}`)
  fs.renameSync(dest, bakDir)
  try {
    fs.renameSync(stagingDir, dest)
  } catch (err) {
    try { fs.renameSync(bakDir, dest) } catch {}
    throw err
  }
  fs.rmSync(bakDir, { recursive: true, force: true })
}

function isSymlinkOrJunction(target) {
  try {
    return fs.lstatSync(target).isSymbolicLink()
  } catch {
    return false
  }
}

function removeManagedTarget(dst) {
  let exists = false
  try { fs.lstatSync(dst); exists = true } catch {}
  if (!exists) return false
  if (isSymlinkOrJunction(dst)) {
    fs.unlinkSync(dst)
    return true
  }
  if (fs.existsSync(path.join(dst, MANAGED_MARKER))) {
    fs.rmSync(dst, { recursive: true, force: true })
    return true
  }
  return false
}

function sameSkillMarkdownContent(dirA, dirB) {
  try {
    const a = fs.readFileSync(path.join(dirA, 'SKILL.md'))
    const b = fs.readFileSync(path.join(dirB, 'SKILL.md'))
    return a.equals(b)
  } catch {
    return false
  }
}

function isManagedNativeSkill(src, target, sourceUrl) {
  if (!fs.existsSync(path.join(target, 'SKILL.md'))) return false
  if (sourceUrl && canonicalDirKey(target) === canonicalDirKey(sourceUrl)) return true
  return sameSkillMarkdownContent(src, target)
}

function findHermesCategorizedNativeDir(skillsDir, slug, sourceUrl) {
  if (!fs.existsSync(skillsDir)) return null
  let entries = []
  try { entries = fs.readdirSync(skillsDir, { withFileTypes: true }) } catch { return null }
  for (const cat of entries) {
    if (!cat.isDirectory() || cat.name.startsWith('.') || cat.name === 'node_modules') continue
    const catDir = path.join(skillsDir, cat.name)
    if (fs.existsSync(path.join(catDir, 'SKILL.md'))) continue
    const candidate = path.join(catDir, slug)
    if (fs.existsSync(path.join(candidate, 'SKILL.md')) && !isSymlinkOrJunction(candidate) && !fs.existsSync(path.join(candidate, MANAGED_MARKER))) {
      return candidate
    }
  }
  return null
}

function linkOrCopySkill(src, dst, slug, preferredMode = 'symlink') {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  let exists = false
  try { fs.lstatSync(dst); exists = true } catch {}
  if (exists) {
    if (isSymlinkOrJunction(dst) || fs.existsSync(path.join(dst, MANAGED_MARKER))) {
      removeManagedTarget(dst)
    } else {
      throw new Error(`目标目录已存在未纳管的原生 Skill（${dst}），已跳过以保护原文件`)
    }
  }

  if (preferredMode !== 'copy') {
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      fs.symlinkSync(src, dst, linkType)
      return process.platform === 'win32' ? 'junction' : 'symlink'
    } catch {
      // 权限受限时优雅降级为受控目录复制
    }
  }

  copyDirRecursive(src, dst)
  fs.writeFileSync(
    path.join(dst, MANAGED_MARKER),
    JSON.stringify({ managedBy: 'clawpanel', slug, sourcePath: src }, null, 2),
    'utf8'
  )
  return 'copy'
}

function tryReadInstalledSkillDirs(skillsDir, meta, managedSlugs, seen, discovered, category = '') {
  if (!fs.existsSync(skillsDir)) return
  let entries = []
  try { entries = fs.readdirSync(skillsDir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = path.join(skillsDir, entry.name)
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory() } catch {}
    }
    if (!isDir) continue

    if (fs.existsSync(path.join(full, 'SKILL.md'))) {
      let slug = ''
      try { slug = sanitizeSlug(entry.name) } catch { continue }
      if (managedSlugs.has(slug)) continue
      const dedup = `${meta.id}:${slug}`
      if (seen.has(dedup)) continue
      seen.add(dedup)
      const { name, description } = parseSkillFrontmatter(full, slug)
      const item = {
        slug,
        name,
        description,
        sourceAppId: meta.id,
        sourceAppName: meta.name,
        sourcePath: full,
      }
      if (category) item.category = category
      discovered.push(item)
    } else if (!category && meta.id === 'hermes' && !entry.isSymbolicLink()) {
      // Hermes 支持按分类组织技能目录：~/.hermes/skills/<category>/<skill>/SKILL.md
      tryReadInstalledSkillDirs(full, meta, managedSlugs, seen, discovered, entry.name)
    }
  }
}

export function listSkillsOverview(store, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const central = centralSkillsDir(openclawDir)
  const managed = store.listSkillRegistry()
  const managedSlugs = new Set(managed.map(s => s.slug))
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))

  const discovered = []
  const seen = new Set()
  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.skills) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    const scanDirs = [paths.skillsDir, ...(paths.extraSkillsDirs || [])].filter(Boolean)
    for (const dir of scanDirs) {
      tryReadInstalledSkillDirs(dir, meta, managedSlugs, seen, discovered)
    }
  }

  return {
    centralDir: central,
    skills: managed,
    discovered,
    supportedApps: APP_CATALOG.filter(a => a.capabilities?.skills).map(a => ({
      id: a.id,
      name: a.name,
      glyph: a.glyph,
    })),
  }
}

export function scanImportSkill(
  store,
  {
    sourcePath,
    sourceAppId = '',
    slug: explicitSlug = '',
    sourceType = 'imported',
    sourceUrl = '',
    installMode = '',
    homeDir = os.homedir(),
    openclawDir = store.openclawDir,
  } = {}
) {
  if (!sourcePath || !fs.existsSync(path.join(sourcePath, 'SKILL.md'))) {
    throw new Error(`目录不含有效的 SKILL.md: ${sourcePath}`)
  }
  const slug = sanitizeSlug(explicitSlug || path.basename(sourcePath))
  const central = centralSkillsDir(openclawDir)
  const dest = path.join(central, slug)
  fs.mkdirSync(central, { recursive: true })

  // 防止自导入（源即中心仓自身或是指向中心仓的 symlink/junction）误删源文件
  const { same, nested } = isSameOrNestedDir(sourcePath, dest)
  if (nested) {
    throw new Error(`源目录与中心仓目标目录存在嵌套包含关系，已取消导入以防损坏: ${sourcePath}`)
  }
  let copiedNewFiles = false
  if (!same) {
    const staging = path.join(central, `.tmp-import-${slug}-${process.pid}-${Date.now()}`)
    try {
      copyDirRecursive(sourcePath, staging)
      swapStagingDirIntoDest(staging, dest)
      copiedNewFiles = true
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true })
      throw err
    }
  }

  const existing = store.getSkillBySlug(slug)
  const { name, description } = parseSkillFrontmatter(dest, slug)
  const enabledSet = new Set(existing?.enabledApps || [])
  const cleanAppId = String(sourceAppId || '').trim()
  if (cleanAppId && findCatalogApp(cleanAppId)?.capabilities?.skills) {
    enabledSet.add(cleanAppId)
  }
  const chosenMode = installMode
    ? normalizeInstallMode(installMode)
    : normalizeInstallMode(existing?.installMode, 'symlink')

  const rec = {
    id: `sk-${slug}`,
    slug,
    name,
    description,
    sourceType: String(sourceType || existing?.sourceType || 'imported'),
    sourceUrl: String(sourceUrl || sourcePath || existing?.sourceUrl || ''),
    storeRelPath: `skills/${slug}`,
    enabledApps: Array.from(enabledSet).sort(),
    installMode: chosenMode,
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)

  if (copiedNewFiles && rec.enabledApps.length > 0) {
    return toggleSkillApps(store, {
      slug,
      enabledApps: rec.enabledApps,
      installMode: chosenMode,
      forceRefresh: true,
      homeDir,
      openclawDir,
    })
  }
  return { ok: true, skill: rec, warnings: [] }
}

export function toggleSkillApps(
  store,
  { slug, enabledApps = [], installMode = '', forceRefresh = false, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}
) {
  const rec = store.getSkillBySlug(slug)
  if (!rec) throw new Error(`未在中心仓找到 Skill: ${slug}`)
  const src = path.join(centralSkillsDir(openclawDir), rec.slug)
  if (!fs.existsSync(src)) throw new Error(`中心仓目录缺失: ${src}`)

  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const desired = new Set(
    (Array.isArray(enabledApps) ? enabledApps : [])
      .map(s => String(s || '').trim())
      .filter(s => findCatalogApp(s)?.capabilities?.skills)
  )
  const warnings = []
  const targetMode = installMode
    ? normalizeInstallMode(installMode)
    : normalizeInstallMode(rec.installMode, 'symlink')
  const modeChanged = Boolean(installMode) && targetMode !== normalizeInstallMode(rec.installMode, 'symlink')
  let usedMode = targetMode

  for (const oldApp of rec.enabledApps || []) {
    if (desired.has(oldApp)) continue
    let paths
    try { paths = resolveAppPaths(oldApp, { homeDir, openclawDir, pref: prefs.get(oldApp) || null }) } catch { continue }
    if (!paths.skillsDir) continue
    const target = path.join(paths.skillsDir, rec.slug)
    let exists = false
    try { fs.lstatSync(target); exists = true } catch {}
    if (exists) {
      try {
        const removed = removeManagedTarget(target)
        if (!removed) warnings.push(`${oldApp} 中的 ${rec.slug} 为非托管原生目录，已保留未删除`)
      } catch (err) {
        warnings.push(err.message)
      }
    } else if (oldApp === 'hermes' && findHermesCategorizedNativeDir(paths.skillsDir, rec.slug, rec.sourceUrl)) {
      warnings.push(`${oldApp} 中的 ${rec.slug} 为非托管原生目录，已保留未删除`)
    }
  }

  const finalEnabled = new Set()
  for (const appId of desired) {
    const paths = resolveAppPaths(appId, { homeDir, openclawDir, pref: prefs.get(appId) || null })
    if (!paths.skillsDir) continue
    const target = path.join(paths.skillsDir, rec.slug)
    let exists = false
    try { fs.lstatSync(target); exists = true } catch {}
    const isManaged = exists && (isSymlinkOrJunction(target) || fs.existsSync(path.join(target, MANAGED_MARKER)))

    if (exists && !isManaged) {
      // 已纳管或同源原生目录重新启用时直接放行，绝不报「目标目录已存在未纳管原生 Skill」错
      if ((rec.enabledApps || []).includes(appId) || isManagedNativeSkill(src, target, rec.sourceUrl)) {
        finalEnabled.add(appId)
        continue
      }
    }
    if (!exists && appId === 'hermes' && findHermesCategorizedNativeDir(paths.skillsDir, rec.slug, rec.sourceUrl)) {
      finalEnabled.add(appId)
      continue
    }

    if (isManaged && (rec.enabledApps || []).includes(appId) && !forceRefresh && !modeChanged) {
      finalEnabled.add(appId)
      continue
    }

    try {
      usedMode = linkOrCopySkill(src, target, rec.slug, targetMode)
      finalEnabled.add(appId)
    } catch (err) {
      warnings.push(err.message)
      if (fs.existsSync(target)) finalEnabled.add(appId)
    }
  }

  const updated = {
    ...rec,
    enabledApps: Array.from(finalEnabled).sort(),
    installMode: targetMode === 'copy' ? 'copy' : usedMode,
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(updated)
  return { ok: true, skill: updated, warnings }
}

function readRepoVersionsMap(store) {
  const raw = store.getMetaJson(META_SKILL_REPO_VERSIONS)
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
}

function writeRepoVersionsMap(store, map) {
  store.setMetaJson(META_SKILL_REPO_VERSIONS, map)
}

function detectSingleZipRootDir(entries) {
  let root = null
  for (const e of entries) {
    const first = e.name.split('/')[0]
    if (!first) continue
    const prefix = `${first}/`
    if (root === null) root = prefix
    else if (!e.name.startsWith(prefix)) return null
  }
  return root
}

/** 从 SkillHub 拉取真实 ZIP 包解压至中心仓（遵循全局出站代理与全部 ZIP 安全校验） */
async function installSkillHub(store, payload = {}, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const slug = sanitizeSlug(payload?.slug || payload?.name || '')
  const enabledApps = Array.isArray(payload?.enabledApps) ? payload.enabledApps : []
  const requestedMode = payload?.installMode ? normalizeInstallMode(payload.installMode) : ''

  const cosUrl = `${SKILLHUB_COS_BASE}/skills/${encodeURIComponent(slug)}.zip`
  let zipBuf = null
  try {
    const resp = await proxyAwareRequest(store, cosUrl, {
      method: 'GET',
      headers: { 'user-agent': 'ClawPanel-SkillHub/1.0' },
      timeoutMs: 30000,
    })
    if (resp.ok && resp.buffer?.length) zipBuf = resp.buffer
  } catch {}
  if (!zipBuf) {
    const apiUrl = `${SKILLHUB_API_BASE}/download?slug=${encodeURIComponent(slug)}`
    const resp = await proxyAwareRequest(store, apiUrl, {
      method: 'GET',
      headers: { 'user-agent': 'ClawPanel-SkillHub/1.0' },
      timeoutMs: 30000,
    })
    if (!resp.ok) throw new Error(`SkillHub 下载失败: HTTP ${resp.status}`)
    zipBuf = resp.buffer
  }
  if (!zipBuf?.length) throw new Error('SkillHub 返回空压缩包')
  if (zipBuf.length > MAX_ZIP_COMPRESSED_BYTES) throw new Error('SkillHub 压缩包超过 25MB 安全上限')

  const entries = extractZipEntries(zipBuf)
  if (!entries.length) throw new Error('SkillHub 压缩包中无有效文件')
  const stripPrefix = detectSingleZipRootDir(entries)

  const central = centralSkillsDir(openclawDir)
  fs.mkdirSync(central, { recursive: true })
  const dest = path.join(central, slug)
  const staging = path.join(central, `.tmp-skillhub-${slug}-${process.pid}-${Date.now()}`)
  const resolvedStaging = path.resolve(staging)

  try {
    fs.mkdirSync(staging, { recursive: true })
    for (const e of entries) {
      let rel = e.name
      if (stripPrefix) {
        if (!rel.startsWith(stripPrefix)) continue
        rel = rel.slice(stripPrefix.length)
      }
      if (!rel) continue
      const outPath = path.join(staging, rel)
      const resolvedOut = path.resolve(outPath)
      if (resolvedOut !== resolvedStaging && !resolvedOut.startsWith(resolvedStaging + path.sep)) {
        throw new Error('ZIP 包含非法路径穿越条目，已拒绝导入')
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, e.data)
    }
    swapStagingDirIntoDest(staging, dest)
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw err
  }

  const existing = store.getSkillBySlug(slug)
  const { name, description } = parseSkillFrontmatter(dest, slug)
  const mergedApps = enabledApps.length ? enabledApps : (existing?.enabledApps || [])
  const installMode = requestedMode || normalizeInstallMode(existing?.installMode, 'symlink')

  const rec = {
    id: `sk-${slug}`,
    slug,
    name,
    description,
    sourceType: 'skillhub',
    sourceUrl: `skillhub://${slug}`,
    storeRelPath: `skills/${slug}`,
    enabledApps: Array.from(new Set(mergedApps)).sort(),
    installMode,
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)
  if (rec.enabledApps.length) {
    return toggleSkillApps(store, {
      slug,
      enabledApps: rec.enabledApps,
      installMode,
      forceRefresh: true,
      homeDir,
      openclawDir,
    })
  }
  return { ok: true, skill: rec, warnings: [] }
}

export function installSkill(store, payload = {}, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const sourceType = String(payload?.sourceType || 'custom').trim().toLowerCase()
  const enabledApps = Array.isArray(payload?.enabledApps) ? payload.enabledApps : []
  const requestedMode = payload?.installMode ? normalizeInstallMode(payload.installMode) : ''

  if (sourceType === 'skillhub') {
    return installSkillHub(store, payload, { homeDir, openclawDir })
  }

  if (sourceType === 'local') {
    const imported = scanImportSkill(store, {
      sourcePath: payload?.sourcePath,
      installMode: requestedMode,
      homeDir,
      openclawDir,
    })
    if (enabledApps.length) {
      return toggleSkillApps(store, {
        slug: imported.skill.slug,
        enabledApps,
        installMode: requestedMode || imported.skill.installMode,
        forceRefresh: true,
        homeDir,
        openclawDir,
      })
    }
    return { ...imported, warnings: imported.warnings || [] }
  }

  const slug = sanitizeSlug(payload?.slug || payload?.name || '')
  const name = String(payload?.name || slug).trim()
  const description = String(payload?.description || '').trim()
  const rawContent = String(payload?.content || '').trim()
  const central = centralSkillsDir(openclawDir)
  fs.mkdirSync(central, { recursive: true })
  const dest = path.join(central, slug)
  const staging = path.join(central, `.tmp-custom-${slug}-${process.pid}-${Date.now()}`)
  const body = rawContent.startsWith('---')
    ? rawContent
    : `---\nname: ${name}\ndescription: ${description}\n---\n\n${rawContent}\n`

  try {
    fs.mkdirSync(staging, { recursive: true })
    fs.writeFileSync(path.join(staging, 'SKILL.md'), body, 'utf8')
    swapStagingDirIntoDest(staging, dest)
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw err
  }

  const existing = store.getSkillBySlug(slug)
  const mergedApps = enabledApps.length ? enabledApps : (existing?.enabledApps || [])
  const installMode = requestedMode || normalizeInstallMode(existing?.installMode, 'symlink')

  const rec = {
    id: `sk-${slug}`,
    slug,
    name,
    description,
    sourceType: 'local',
    sourceUrl: String(payload?.sourceUrl || ''),
    storeRelPath: `skills/${slug}`,
    enabledApps: Array.from(new Set(mergedApps)).sort(),
    installMode,
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)
  if (rec.enabledApps.length) {
    return toggleSkillApps(store, {
      slug,
      enabledApps: rec.enabledApps,
      installMode,
      forceRefresh: true,
      homeDir,
      openclawDir,
    })
  }
  return { ok: true, skill: rec, warnings: [] }
}

export function deleteSkill(store, { slug, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const rec = store.getSkillBySlug(slug)
  if (!rec) return { ok: true, deleted: false, warnings: [] }
  const toggleRes = toggleSkillApps(store, { slug: rec.slug, enabledApps: [], homeDir, openclawDir })
  const dir = path.join(centralSkillsDir(openclawDir), rec.slug)
  fs.rmSync(dir, { recursive: true, force: true })
  const deleted = store.deleteSkillRegistry(rec.slug)
  const versions = readRepoVersionsMap(store)
  if (Object.hasOwn(versions, rec.slug)) {
    delete versions[rec.slug]
    writeRepoVersionsMap(store, versions)
  }
  return { ok: true, deleted, warnings: toggleRes?.warnings || [] }
}

const DEFAULT_SKILL_REPOS = [
  { id: 'anthropics-skills', name: 'Anthropic Official Skills', owner: 'anthropics', repo: 'skills', branch: 'main', subpath: 'skills' },
  { id: 'vercel-agent-skills', name: 'Vercel Labs Agent Skills', owner: 'vercel-labs', repo: 'agent-skills', branch: 'main', subpath: 'skills' },
  { id: 'baoyu-skills', name: 'Baoyu Skills（中文效率技能集）', owner: 'JimLiu', repo: 'baoyu-skills', branch: 'main', subpath: 'skills' },
]

export function listSkillRepos(store) {
  const saved = store.getMetaJson(META_SKILL_REPOS)
  const repos = Array.isArray(saved) && saved.length ? saved : DEFAULT_SKILL_REPOS
  return { repos }
}

export function saveSkillRepos(store, repos) {
  if (!Array.isArray(repos)) throw new Error('仓库列表必须是数组')
  const cleaned = []
  const seen = new Set()
  for (const item of repos) {
    const owner = String(item?.owner || '').trim()
    const repo = String(item?.repo || '').trim()
    if (!owner || !repo) continue
    const subpath = String(item?.subpath || '').trim().replace(/^\/+|\/+$/g, '')
    // 使用 (owner, repo, subpath) 三元组去重，支持同一 Monorepo 配置多个子目录
    const dedupKey = `${owner.toLowerCase()}/${repo.toLowerCase()}#${subpath}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const defaultId = subpath
      ? `${owner}-${repo}-${subpath.replace(/[^a-zA-Z0-9_-]+/g, '-')}`.toLowerCase()
      : `${owner}-${repo}`.toLowerCase()
    cleaned.push({
      id: String(item?.id || defaultId).trim().toLowerCase(),
      name: String(item?.name || (subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`)).trim(),
      owner,
      repo,
      branch: String(item?.branch || '').trim(),
      subpath,
    })
  }
  store.setMetaJson(META_SKILL_REPOS, cleaned)
  return { ok: true, repos: cleaned }
}

function encodeUrlPath(rawPath) {
  return String(rawPath || '').split('/').filter(Boolean).map(seg => encodeURIComponent(seg)).join('/')
}

function buildGithubHeaders() {
  const headers = {
    'user-agent': 'ClawPanel-SwitchHub',
    accept: 'application/vnd.github+json',
  }
  const token = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

function formatGithubError(resp) {
  const status = resp.status
  const headers = resp.headers || {}
  const remaining = String(headers['x-ratelimit-remaining'] ?? '')
  const resetRaw = Number(headers['x-ratelimit-reset'] || 0)
  const text = String(resp.text || '')
  if (status === 429 || (status === 403 && (remaining === '0' || /rate limit/i.test(text)))) {
    let hint = '请稍后重试'
    if (Number.isFinite(resetRaw) && resetRaw > 0) {
      const waitMins = Math.max(1, Math.ceil((resetRaw * 1000 - Date.now()) / 60000))
      hint = `约 ${waitMins} 分钟后重置`
    }
    return `GitHub API 触发速率限制 (HTTP ${status}，${hint})；可配置环境变量 GITHUB_TOKEN 提升配额`
  }
  return `GitHub API 返回 HTTP ${status}: ${text.slice(0, 200)}`
}

/** 自动探测默认分支并拉取文件树（空分支或 `main` 返回 404 时查 `/repos` 并按 `main` -> `master` 回退） */
async function resolveGithubBranchAndTree(store, owner, repo, requestedBranch) {
  const headers = buildGithubHeaders()
  const encOwner = encodeURIComponent(owner)
  const encRepo = encodeURIComponent(repo)
  const reqBr = String(requestedBranch || '').trim()

  const fetchTree = async br => {
    const url = `https://api.github.com/repos/${encOwner}/${encRepo}/git/trees/${encodeUrlPath(br)}?recursive=1`
    return await proxyAwareRequest(store, url, { method: 'GET', headers, timeoutMs: 25000 })
  }

  const detectDefaultBranch = async () => {
    try {
      const metaUrl = `https://api.github.com/repos/${encOwner}/${encRepo}`
      const metaResp = await proxyAwareRequest(store, metaUrl, { method: 'GET', headers, timeoutMs: 15000 })
      if (metaResp.ok) {
        const metaDoc = JSON.parse(metaResp.text)
        const def = String(metaDoc?.default_branch || '').trim()
        if (def) return def
      } else if (metaResp.status === 403 || metaResp.status === 429) {
        throw new Error(formatGithubError(metaResp))
      }
    } catch (err) {
      if (err.message?.includes('速率限制')) throw err
    }
    return ''
  }

  const candidates = []
  if (!reqBr || reqBr.toLowerCase() === 'auto' || reqBr.toUpperCase() === 'HEAD') {
    const detected = await detectDefaultBranch()
    if (detected) candidates.push(detected)
    for (const fb of ['main', 'master']) {
      if (!candidates.includes(fb)) candidates.push(fb)
    }
  } else {
    candidates.push(reqBr)
  }

  let firstResp = await fetchTree(candidates[0])
  if (firstResp.ok) {
    return { branch: candidates[0], doc: JSON.parse(firstResp.text) }
  }
  if (firstResp.status === 404 && reqBr.toLowerCase() === 'main') {
    const detected = await detectDefaultBranch()
    const fallbacks = [detected, 'master'].filter(b => b && !candidates.includes(b))
    for (const fb of fallbacks) {
      const r = await fetchTree(fb)
      if (r.ok) return { branch: fb, doc: JSON.parse(r.text) }
      firstResp = r
    }
  } else if (firstResp.status === 404 && candidates.length > 1) {
    for (const fb of candidates.slice(1)) {
      const r = await fetchTree(fb)
      if (r.ok) return { branch: fb, doc: JSON.parse(r.text) }
      firstResp = r
    }
  }
  throw new Error(formatGithubError(firstResp))
}

export async function browseSkillRepo(store, { owner, repo, branch = '', subpath = '' } = {}) {
  const o = String(owner || '').trim()
  const r = String(repo || '').trim()
  const sub = String(subpath || '').trim().replace(/^\/+|\/+$/g, '')
  if (!o || !r) throw new Error('缺少 GitHub 仓库 owner 或 repo')

  const { branch: resolvedBranch, doc } = await resolveGithubBranchAndTree(store, o, r, branch)
  const tree = Array.isArray(doc?.tree) ? doc.tree : []
  const treeTruncated = Boolean(doc?.truncated)
  const installed = new Set(store.listSkillRegistry().map(s => s.slug))
  const versions = readRepoVersionsMap(store)

  const dirShaMap = new Map()
  const mdEntries = []
  for (const entry of tree) {
    const p = String(entry?.path || '')
    if (entry?.type === 'tree') {
      dirShaMap.set(p, String(entry.sha || ''))
      continue
    }
    if (entry?.type !== 'blob') continue
    if (!(p === 'SKILL.md' || p.endsWith('/SKILL.md'))) continue
    if (sub && !p.startsWith(`${sub}/`) && p !== `${sub}/SKILL.md`) continue
    mdEntries.push(entry)
  }

  // 浅层优先排序，跳过外层技能内部嵌套模板自带的 SKILL.md
  mdEntries.sort((a, b) => {
    const da = String(a.path).split('/').length
    const db = String(b.path).split('/').length
    return (da - db) || String(a.path).localeCompare(String(b.path))
  })

  const acceptedDirs = []
  const skills = []
  for (const entry of mdEntries) {
    const p = String(entry.path || '')
    const dir = p.endsWith('/SKILL.md') ? p.slice(0, -'/SKILL.md'.length) : ''
    if (acceptedDirs.some(parentDir => parentDir && dir.startsWith(`${parentDir}/`))) {
      continue
    }
    acceptedDirs.push(dir)
    const nameCand = (dir.split('/').filter(Boolean).pop()) || r
    let slug
    try { slug = sanitizeSlug(nameCand) } catch { slug = nameCand }
    const remoteSha = String(dirShaMap.get(dir) || entry.sha || '')
    const savedVer = versions[slug] || null
    const isInstalled = installed.has(slug)
    const installedSha = String(savedVer?.dirSha || savedVer?.skillMdSha || '')
    const hasUpdate = Boolean(
      isInstalled && savedVer && savedVer.owner === o && savedVer.repo === r && installedSha && remoteSha && installedSha !== remoteSha
    )
    skills.push({
      slug,
      name: nameCand,
      description: '',
      skillDir: dir,
      skillMdPath: p,
      owner: o,
      repo: r,
      branch: resolvedBranch,
      remoteSha,
      skillMdSha: String(entry.sha || ''),
      installedSha,
      installed: isInstalled,
      hasUpdate,
    })
  }

  // 并发拉取 SKILL.md 描述预览（上限 30 个、并发 8，单项失败不影响整体浏览）
  const previewTargets = skills.slice(0, 30)
  const encOwner = encodeURIComponent(o)
  const encRepo = encodeURIComponent(r)
  const encBranch = encodeUrlPath(resolvedBranch)
  for (let i = 0; i < previewTargets.length; i += 8) {
    const batch = previewTargets.slice(i, i + 8)
    await Promise.all(batch.map(async sk => {
      try {
        const rawUrl = `https://raw.githubusercontent.com/${encOwner}/${encRepo}/${encBranch}/${encodeUrlPath(sk.skillMdPath)}`
        const resp = await proxyAwareRequest(store, rawUrl, {
          method: 'GET',
          headers: { 'user-agent': 'ClawPanel-SwitchHub' },
          timeoutMs: 8000,
        })
        if (resp.ok && resp.text) {
          const parsed = parseSkillFrontmatterText(resp.text, sk.name)
          sk.name = parsed.name || sk.name
          sk.description = parsed.description || ''
        }
      } catch {}
    }))
  }

  skills.sort((a, b) => a.slug.localeCompare(b.slug))
  return {
    owner: o,
    repo: r,
    branch: resolvedBranch,
    truncated: treeTruncated,
    count: skills.length,
    skills,
  }
}

export async function installRepoSkill(
  store,
  { owner, repo, branch = '', skillDir = '', enabledApps = [], installMode = '', homeDir = os.homedir(), openclawDir = store.openclawDir } = {}
) {
  const o = String(owner || '').trim()
  const r = String(repo || '').trim()
  const dirClean = String(skillDir || '').trim().replace(/^\/+|\/+$/g, '')
  const slug = sanitizeSlug((dirClean.split('/').filter(Boolean).pop()) || r)

  const { branch: resolvedBranch, doc } = await resolveGithubBranchAndTree(store, o, r, branch)
  const treeTruncated = Boolean(doc?.truncated)
  const tree = Array.isArray(doc?.tree) ? doc.tree : []
  const dirEntry = tree.find(e => e?.type === 'tree' && String(e?.path || '') === dirClean)
  const prefix = dirClean ? `${dirClean}/` : ''

  const allFiles = []
  let skillMdSha = ''
  for (const entry of tree) {
    if (entry?.type !== 'blob') continue
    const p = String(entry.path || '')
    const rel = prefix ? (p.startsWith(prefix) ? p.slice(prefix.length) : '') : p
    if (!rel || rel.includes('..') || rel.startsWith('/')) continue
    if (rel === 'SKILL.md') skillMdSha = String(entry.sha || '')
    allFiles.push({ repoPath: p, rel })
  }
  if (!allFiles.length) throw new Error('目标 Skill 目录中未找到可下载文件')

  // SKILL.md 始终置顶，避免大仓库截断时漏掉关键清单文件
  allFiles.sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel)))
  const truncated = treeTruncated || allFiles.length > MAX_REPO_SKILL_FILES
  const files = allFiles.slice(0, MAX_REPO_SKILL_FILES)

  const central = centralSkillsDir(openclawDir)
  fs.mkdirSync(central, { recursive: true })
  const destRoot = path.join(central, slug)
  const staging = path.join(central, `.tmp-repo-${slug}-${process.pid}-${Date.now()}`)
  const encOwner = encodeURIComponent(o)
  const encRepo = encodeURIComponent(r)
  const encBranch = encodeUrlPath(resolvedBranch)

  try {
    fs.mkdirSync(staging, { recursive: true })
    const resolvedStaging = path.resolve(staging)
    for (const f of files) {
      const rawUrl = `https://raw.githubusercontent.com/${encOwner}/${encRepo}/${encBranch}/${encodeUrlPath(f.repoPath)}`
      const resp = await proxyAwareRequest(store, rawUrl, {
        method: 'GET',
        headers: { 'user-agent': 'ClawPanel-SwitchHub' },
        timeoutMs: 30000,
      })
      if (!resp.ok) throw new Error(`下载 ${f.rel} 返回 HTTP ${resp.status}`)
      const outPath = path.join(staging, f.rel)
      const resolvedOut = path.resolve(outPath)
      if (!resolvedOut.startsWith(resolvedStaging + path.sep)) {
        throw new Error(`仓库文件包含非法路径: ${f.rel}`)
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, resp.buffer)
    }
    swapStagingDirIntoDest(staging, destRoot)
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw err
  }

  const existing = store.getSkillBySlug(slug)
  const mergedApps = (Array.isArray(enabledApps) && enabledApps.length)
    ? enabledApps
    : (existing?.enabledApps || [])
  const resolvedMode = installMode
    ? normalizeInstallMode(installMode)
    : normalizeInstallMode(existing?.installMode, 'symlink')

  const meta = parseSkillFrontmatter(destRoot, slug)
  const rec = {
    id: `sk-${slug}`,
    slug,
    name: meta.name,
    description: meta.description,
    sourceType: 'github',
    sourceUrl: `https://github.com/${o}/${r}/tree/${resolvedBranch}/${dirClean}`,
    storeRelPath: `skills/${slug}`,
    enabledApps: Array.from(new Set(mergedApps)).sort(),
    installMode: resolvedMode,
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)

  const versions = readRepoVersionsMap(store)
  versions[slug] = {
    owner: o,
    repo: r,
    branch: resolvedBranch,
    skillDir: dirClean,
    dirSha: String(dirEntry?.sha || skillMdSha),
    skillMdSha,
    updatedAt: rec.updatedAt,
  }
  writeRepoVersionsMap(store, versions)

  if (rec.enabledApps.length) {
    const toggled = toggleSkillApps(store, {
      slug,
      enabledApps: rec.enabledApps,
      installMode: resolvedMode,
      forceRefresh: true,
      homeDir,
      openclawDir,
    })
    return { ...toggled, filesCount: files.length, branch: resolvedBranch, truncated }
  }
  return { ok: true, skill: rec, filesCount: files.length, branch: resolvedBranch, truncated, warnings: [] }
}

/** 批量检查已安装 GitHub Skills 是否存在远端更新 */
export async function checkSkillUpdates(store) {
  const versions = readRepoVersionsMap(store)
  const skills = store.listSkillRegistry().filter(s => s.sourceType === 'github' && versions[s.slug])
  const byRepo = new Map()
  for (const sk of skills) {
    const v = versions[sk.slug]
    const key = `${v.owner}/${v.repo}@${v.branch || ''}`
    if (!byRepo.has(key)) byRepo.set(key, { ...v, items: [] })
    byRepo.get(key).items.push({ skill: sk, version: v })
  }

  const updates = []
  for (const group of byRepo.values()) {
    try {
      const { branch, doc } = await resolveGithubBranchAndTree(store, group.owner, group.repo, group.branch)
      const tree = Array.isArray(doc?.tree) ? doc.tree : []
      for (const { skill, version } of group.items) {
        const dirClean = String(version.skillDir || '').replace(/^\/+|\/+$/g, '')
        const mdPath = dirClean ? `${dirClean}/SKILL.md` : 'SKILL.md'
        const dirNode = dirClean ? tree.find(e => e?.type === 'tree' && e.path === dirClean) : null
        const mdNode = tree.find(e => e?.type === 'blob' && e.path === mdPath)
        const remoteSha = String(dirNode?.sha || mdNode?.sha || '')
        const localSha = String(version.dirSha || version.skillMdSha || '')
        updates.push({
          slug: skill.slug,
          owner: version.owner,
          repo: version.repo,
          branch,
          localSha,
          remoteSha,
          hasUpdate: Boolean(localSha && remoteSha && localSha !== remoteSha),
        })
      }
    } catch (err) {
      for (const { skill, version } of group.items) {
        updates.push({
          slug: skill.slug,
          owner: version.owner,
          repo: version.repo,
          branch: version.branch,
          hasUpdate: false,
          error: err.message,
        })
      }
    }
  }
  return { ok: true, updates }
}

/** 从 ZIP64 扩展信息 Extra Field（0x0001）读取 64 位长度 */
function parseZip64Extra(extraBuf, needUncomp, needComp, needOffset) {
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos)
    const size = extraBuf.readUInt16LE(pos + 2)
    if (headerId === 0x0001 && pos + 4 + size <= extraBuf.length) {
      let inner = pos + 4
      let uncomp = null
      let comp = null
      let lho = null
      if (needUncomp && inner + 8 <= pos + 4 + size) {
        uncomp = Number(extraBuf.readBigUInt64LE(inner))
        inner += 8
      }
      if (needComp && inner + 8 <= pos + 4 + size) {
        comp = Number(extraBuf.readBigUInt64LE(inner))
        inner += 8
      }
      if (needOffset && inner + 8 <= pos + 4 + size) {
        lho = Number(extraBuf.readBigUInt64LE(inner))
      }
      return { uncomp, comp, lho }
    }
    pos += 4 + size
  }
  return { uncomp: null, comp: null, lho: null }
}

/** 零外部依赖解析 ZIP / ZIP64 缓冲（校验中央目录、拒绝 symlink/加密/路径穿越与 Zip-Bomb 50MB 上限） */
function extractZipEntries(buf) {
  let eocdOffset = -1
  const minOffset = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 压缩包（未找到目录尾）')

  let totalEntries = buf.readUInt16LE(eocdOffset + 10)
  let offset = buf.readUInt32LE(eocdOffset + 16)

  // 检测 ZIP64 End of Central Directory Locator (0x07064b50)
  if ((totalEntries === 0xffff || offset === 0xffffffff) && eocdOffset >= 20) {
    const locOffset = eocdOffset - 20
    if (buf.readUInt32LE(locOffset) === 0x07064b50) {
      const eocd64Offset = Number(buf.readBigUInt64LE(locOffset + 8))
      if (eocd64Offset >= 0 && eocd64Offset + 56 <= buf.length && buf.readUInt32LE(eocd64Offset) === 0x06064b50) {
        totalEntries = Number(buf.readBigUInt64LE(eocd64Offset + 32))
        offset = Number(buf.readBigUInt64LE(eocd64Offset + 48))
      }
    }
  }

  if (totalEntries > MAX_ZIP_FILES) {
    throw new Error(`ZIP 文件数量超过 ${MAX_ZIP_FILES} 安全上限`)
  }

  const entries = []
  let totalUncompressed = 0

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录格式损坏')
    }
    const versionMadeBy = buf.readUInt16LE(offset + 4)
    const gpFlag = buf.readUInt16LE(offset + 8)
    const method = buf.readUInt16LE(offset + 10)
    let compSize = buf.readUInt32LE(offset + 20)
    let uncompSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const extAttr = buf.readUInt32LE(offset + 38)
    let localHeaderOffset = buf.readUInt32LE(offset + 42)

    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    const extraBuf = buf.subarray(offset + 46 + nameLen, offset + 46 + nameLen + extraLen)
    offset += 46 + nameLen + extraLen + commentLen

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      const z64 = parseZip64Extra(extraBuf, uncompSize === 0xffffffff, compSize === 0xffffffff, localHeaderOffset === 0xffffffff)
      if (z64.uncomp !== null) uncompSize = z64.uncomp
      if (z64.comp !== null) compSize = z64.comp
      if (z64.lho !== null) localHeaderOffset = z64.lho
    }

    if ((gpFlag & 0x0001) !== 0) {
      throw new Error('不支持加密的 ZIP 压缩包')
    }

    // 拦截 Unix / macOS 符号链接条目（S_IFLNK = 0o120000）
    const madeByOs = versionMadeBy >> 8
    const unixMode = (extAttr >>> 16) & 0o170000
    if (unixMode === 0o120000 && (madeByOs === 3 || madeByOs === 19 || (extAttr >>> 16) !== 0)) {
      throw new Error('ZIP 包含符号链接条目，已拒绝导入')
    }

    const norm = name.replace(/\\/g, '/')
    if (
      !norm
      || norm.includes('\0')
      || norm.startsWith('/')
      || norm.split('/').includes('..')
      || /^[a-zA-Z]:/.test(norm)
    ) {
      throw new Error('ZIP 包含非法路径穿越条目，已拒绝导入')
    }
    if (norm.endsWith('/')) continue

    const remaining = MAX_ZIP_UNCOMPRESSED_BYTES - totalUncompressed
    if (uncompSize > remaining) {
      throw new Error('ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）')
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头格式损坏')
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    if (dataStart + compSize > buf.length) {
      throw new Error('ZIP 数据区越界损坏')
    }
    const slice = buf.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) {
      if (slice.length > remaining) {
        throw new Error('ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）')
      }
      data = Buffer.from(slice)
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(slice, { maxOutputLength: remaining + 1 })
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error('ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）')
        }
        throw err
      }
      if (data.length > remaining) {
        throw new Error('ZIP 解压后总大小超过 50MB 安全上限（疑似 Zip-Bomb）')
      }
    } else {
      throw new Error(`不支持的 ZIP 压缩算法: ${method}`)
    }
    totalUncompressed += data.length
    entries.push({ name: norm, data })
  }
  return entries
}

function resolveZipSkillSlug(skillDir, tmpDir, fallbackSlug) {
  if (skillDir !== tmpDir) {
    try { return sanitizeSlug(path.basename(skillDir)) } catch {}
  }
  try {
    const rawMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')
    const { name, hasExplicitName } = parseSkillFrontmatterText(rawMd, fallbackSlug)
    if (hasExplicitName) {
      try { return sanitizeSlug(name) } catch {}
    }
  } catch {}
  try { return sanitizeSlug(fallbackSlug) } catch {}
  return 'zip-skill'
}

export function installZipSkills(
  store,
  { filename = 'skill.zip', zipBase64 = '', enabledApps = [], installMode = '', homeDir = os.homedir(), openclawDir = store.openclawDir } = {}
) {
  const rawB64 = String(zipBase64 || '').includes(',')
    ? String(zipBase64).split(',')[1].trim()
    : String(zipBase64 || '').trim()
  const buf = Buffer.from(rawB64, 'base64')
  if (!buf.length) throw new Error('ZIP 内容为空')
  if (buf.length > MAX_ZIP_COMPRESSED_BYTES) throw new Error('ZIP 技能包超过 25MB 安全上限')

  const entries = extractZipEntries(buf)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-skill-zip-'))
  const resolvedTmp = path.resolve(tmpDir)
  try {
    for (const e of entries) {
      const outPath = path.join(tmpDir, e.name)
      const resolvedOut = path.resolve(outPath)
      if (resolvedOut !== resolvedTmp && !resolvedOut.startsWith(resolvedTmp + path.sep)) {
        throw new Error('ZIP 包含非法路径穿越条目，已拒绝导入')
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, e.data)
    }

    const skillDirs = []
    const walk = (dir, depth) => {
      if (depth <= 0) return
      if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
        skillDirs.push(dir)
        return
      }
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory() && !d.name.startsWith('__MACOSX')) {
          walk(path.join(dir, d.name), depth - 1)
        }
      }
    }
    walk(tmpDir, 4)
    if (!skillDirs.length) throw new Error('压缩包中未发现包含 SKILL.md 的有效技能目录')

    const fallbackSlug = path.basename(String(filename || 'zip-skill'), path.extname(String(filename || ''))) || 'zip-skill'
    const requestedMode = installMode ? normalizeInstallMode(installMode) : ''
    const installed = []
    for (const sdir of skillDirs) {
      const desiredSlug = resolveZipSkillSlug(sdir, tmpDir, fallbackSlug)
      const res = scanImportSkill(store, {
        sourcePath: sdir,
        slug: desiredSlug,
        sourceAppId: '',
        sourceUrl: `zip://${path.basename(String(filename || 'skill.zip'))}`,
        installMode: requestedMode,
        homeDir,
        openclawDir,
      })
      if (Array.isArray(enabledApps) && enabledApps.length) {
        const mergedApps = Array.from(new Set([...(res.skill.enabledApps || []), ...enabledApps]))
        const t = toggleSkillApps(store, {
          slug: res.skill.slug,
          enabledApps: mergedApps,
          installMode: requestedMode || res.skill.installMode,
          forceRefresh: true,
          homeDir,
          openclawDir,
        })
        installed.push(t.skill)
      } else {
        installed.push(res.skill)
      }
    }
    return { ok: true, count: installed.length, skills: installed }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}
