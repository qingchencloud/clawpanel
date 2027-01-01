/**
 * 跨工具 Skills 统一中心仓与安全分发引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/skills_hub.rs` 保持 100% 行为一致：
 * - 中心仓 SSOT：`openclawDir/clawpanel/skills/<slug>/`
 * - Unix 优先 symlink；Windows 优先 NTFS Junction（无需管理员权限），失败优雅降级为带 `.clawpanel-managed.json` 标记的副本
 * - 取消勾选时绝不误删用户原生手写技能目录
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { APP_CATALOG, findCatalogApp, resolveAppPaths } from './catalog.js'

const MANAGED_MARKER = '.clawpanel-managed.json'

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

export function parseSkillFrontmatter(skillDir, fallbackSlug) {
  let raw = ''
  try { raw = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8') } catch {}
  let name = fallbackSlug
  let description = ''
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
        if (k === 'name' && v) name = v
        else if (k === 'description' && v) description = v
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

function linkOrCopySkill(src, dst, slug) {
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
  try {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    fs.symlinkSync(src, dst, linkType)
    return process.platform === 'win32' ? 'junction' : 'symlink'
  } catch {
    copyDirRecursive(src, dst)
    fs.writeFileSync(
      path.join(dst, MANAGED_MARKER),
      JSON.stringify({ managedBy: 'clawpanel', slug, sourcePath: src }, null, 2),
      'utf8'
    )
    return 'copy'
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
      if (!fs.existsSync(dir)) continue
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        let isDir = entry.isDirectory()
        if (!isDir && entry.isSymbolicLink()) {
          try { isDir = fs.statSync(full).isDirectory() } catch {}
        }
        if (!isDir || !fs.existsSync(path.join(full, 'SKILL.md'))) continue
        let slug = ''
        try { slug = sanitizeSlug(entry.name) } catch { continue }
        if (managedSlugs.has(slug)) continue
        const dedup = `${meta.id}:${slug}`
        if (seen.has(dedup)) continue
        seen.add(dedup)
        const { name, description } = parseSkillFrontmatter(full, slug)
        discovered.push({
          slug,
          name,
          description,
          sourceAppId: meta.id,
          sourceAppName: meta.name,
          sourcePath: full,
        })
      }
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

export function scanImportSkill(store, { sourcePath, sourceAppId = '', openclawDir = store.openclawDir } = {}) {
  if (!sourcePath || !fs.existsSync(path.join(sourcePath, 'SKILL.md'))) {
    throw new Error(`目录不含有效的 SKILL.md: ${sourcePath}`)
  }
  const slug = sanitizeSlug(path.basename(sourcePath))
  const central = centralSkillsDir(openclawDir)
  const dest = path.join(central, slug)
  fs.rmSync(dest, { recursive: true, force: true })
  copyDirRecursive(sourcePath, dest)
  const { name, description } = parseSkillFrontmatter(dest, slug)
  const enabledApps = sourceAppId && findCatalogApp(sourceAppId)?.capabilities?.skills ? [sourceAppId] : []
  const rec = {
    id: `sk-${slug}`,
    slug,
    name,
    description,
    sourceType: 'imported',
    sourceUrl: sourcePath,
    storeRelPath: `skills/${slug}`,
    enabledApps,
    installMode: 'symlink',
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)
  return { ok: true, skill: rec }
}

export function toggleSkillApps(store, { slug, enabledApps = [], homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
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
  let usedMode = rec.installMode || 'symlink'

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
    }
  }

  const finalEnabled = new Set()
  for (const appId of desired) {
    const paths = resolveAppPaths(appId, { homeDir, openclawDir, pref: prefs.get(appId) || null })
    if (!paths.skillsDir) continue
    const target = path.join(paths.skillsDir, rec.slug)
    if ((rec.enabledApps || []).includes(appId) && fs.existsSync(target)) {
      finalEnabled.add(appId)
      continue
    }
    try {
      usedMode = linkOrCopySkill(src, target, rec.slug)
      finalEnabled.add(appId)
    } catch (err) {
      warnings.push(err.message)
      if (fs.existsSync(target)) finalEnabled.add(appId)
    }
  }

  const updated = {
    ...rec,
    enabledApps: Array.from(finalEnabled).sort(),
    installMode: usedMode,
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(updated)
  return { ok: true, skill: updated, warnings }
}

export function installSkill(store, payload = {}, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const sourceType = String(payload?.sourceType || 'custom').trim().toLowerCase()
  const enabledApps = Array.isArray(payload?.enabledApps) ? payload.enabledApps : []

  if (sourceType === 'local') {
    const imported = scanImportSkill(store, { sourcePath: payload?.sourcePath, openclawDir })
    if (enabledApps.length) {
      return toggleSkillApps(store, { slug: imported.skill.slug, enabledApps, homeDir, openclawDir })
    }
    return { ...imported, warnings: [] }
  }

  const slug = sanitizeSlug(payload?.slug || payload?.name || '')
  const name = String(payload?.name || slug).trim()
  const description = String(payload?.description || '').trim()
  const rawContent = String(payload?.content || '').trim()
  const dest = path.join(centralSkillsDir(openclawDir), slug)
  fs.mkdirSync(dest, { recursive: true })
  const body = rawContent.startsWith('---')
    ? rawContent
    : `---\nname: ${name}\ndescription: ${description}\n---\n\n${rawContent}\n`
  fs.writeFileSync(path.join(dest, 'SKILL.md'), body, 'utf8')

  const rec = {
    id: `sk-${slug}`,
    slug,
    name,
    description,
    sourceType: sourceType === 'skillhub' ? 'skillhub' : 'local',
    sourceUrl: String(payload?.sourceUrl || ''),
    storeRelPath: `skills/${slug}`,
    enabledApps: [],
    installMode: 'symlink',
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)
  if (enabledApps.length) {
    return toggleSkillApps(store, { slug, enabledApps, homeDir, openclawDir })
  }
  return { ok: true, skill: rec, warnings: [] }
}

export function deleteSkill(store, { slug, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const rec = store.getSkillBySlug(slug)
  if (!rec) return { ok: true, deleted: false }
  toggleSkillApps(store, { slug: rec.slug, enabledApps: [], homeDir, openclawDir })
  const dir = path.join(centralSkillsDir(openclawDir), rec.slug)
  fs.rmSync(dir, { recursive: true, force: true })
  const deleted = store.deleteSkillRegistry(rec.slug)
  return { ok: true, deleted }
}
