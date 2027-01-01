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
import zlib from 'node:zlib'
import { APP_CATALOG, findCatalogApp, resolveAppPaths } from './catalog.js'
import { proxyAwareRequest } from './presets-net.js'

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

const DEFAULT_SKILL_REPOS = [
  { id: 'anthropics-skills', name: 'Anthropic Official Skills', owner: 'anthropics', repo: 'skills', branch: 'main', subpath: 'skills' },
  { id: 'vercel-agent-skills', name: 'Vercel Labs Agent Skills', owner: 'vercel-labs', repo: 'agent-skills', branch: 'main', subpath: 'skills' },
  { id: 'baoyu-skills', name: 'Baoyu Skills（中文效率技能集）', owner: 'JimLiu', repo: 'baoyu-skills', branch: 'main', subpath: 'skills' },
]

export function listSkillRepos(store) {
  const saved = store.getMetaJson('skill_repos')
  const repos = Array.isArray(saved) && saved.length ? saved : DEFAULT_SKILL_REPOS
  return { repos }
}

export function saveSkillRepos(store, repos) {
  if (!Array.isArray(repos)) throw new Error('仓库列表必须是数组')
  const cleaned = repos
    .map(item => {
      const owner = String(item?.owner || '').trim()
      const repo = String(item?.repo || '').trim()
      if (!owner || !repo) return null
      return {
        id: String(item?.id || `${owner}-${repo}`).trim().toLowerCase(),
        name: String(item?.name || `${owner}/${repo}`).trim(),
        owner,
        repo,
        branch: String(item?.branch || 'main').trim() || 'main',
        subpath: String(item?.subpath || '').trim().replace(/^\/+|\/+$/g, ''),
      }
    })
    .filter(Boolean)
  store.setMetaJson('skill_repos', cleaned)
  return { ok: true, repos: cleaned }
}

export async function browseSkillRepo(store, { owner, repo, branch = 'main', subpath = '' } = {}) {
  const o = String(owner || '').trim()
  const r = String(repo || '').trim()
  const br = String(branch || 'main').trim() || 'main'
  const sub = String(subpath || '').trim().replace(/^\/+|\/+$/g, '')
  if (!o || !r) throw new Error('缺少 GitHub 仓库 owner 或 repo')

  const url = `https://api.github.com/repos/${o}/${r}/git/trees/${br}?recursive=1`
  const resp = await proxyAwareRequest(store, url, {
    method: 'GET',
    headers: { 'user-agent': 'ClawPanel-SwitchHub', accept: 'application/vnd.github+json' },
    timeoutMs: 25000,
  })
  if (!resp.ok) throw new Error(`GitHub API 返回 HTTP ${resp.status}: ${resp.text.slice(0, 200)}`)
  const doc = JSON.parse(resp.text)
  const tree = Array.isArray(doc?.tree) ? doc.tree : []
  const installed = new Set(store.listSkillRegistry().map(s => s.slug))

  const skills = []
  for (const entry of tree) {
    if (entry?.type !== 'blob') continue
    const p = String(entry.path || '')
    if (!(p === 'SKILL.md' || p.endsWith('/SKILL.md'))) continue
    if (sub && !p.startsWith(`${sub}/`) && p !== `${sub}/SKILL.md`) continue
    const dir = p.endsWith('/SKILL.md') ? p.slice(0, -'/SKILL.md'.length) : ''
    const nameCand = (dir.split('/').filter(Boolean).pop()) || r
    let slug
    try { slug = sanitizeSlug(nameCand) } catch { slug = nameCand }
    skills.push({
      slug,
      name: nameCand,
      skillDir: dir,
      skillMdPath: p,
      owner: o,
      repo: r,
      branch: br,
      installed: installed.has(slug),
    })
  }
  skills.sort((a, b) => a.slug.localeCompare(b.slug))
  return { owner: o, repo: r, branch: br, count: skills.length, skills }
}

export async function installRepoSkill(
  store,
  { owner, repo, branch = 'main', skillDir = '', enabledApps = [], homeDir = os.homedir(), openclawDir = store.openclawDir } = {}
) {
  const o = String(owner || '').trim()
  const r = String(repo || '').trim()
  const br = String(branch || 'main').trim() || 'main'
  const dirClean = String(skillDir || '').trim().replace(/^\/+|\/+$/g, '')
  const slug = sanitizeSlug((dirClean.split('/').filter(Boolean).pop()) || r)

  const treeUrl = `https://api.github.com/repos/${o}/${r}/git/trees/${br}?recursive=1`
  const treeResp = await proxyAwareRequest(store, treeUrl, {
    method: 'GET',
    headers: { 'user-agent': 'ClawPanel-SwitchHub', accept: 'application/vnd.github+json' },
    timeoutMs: 30000,
  })
  if (!treeResp.ok) throw new Error(`GitHub API 返回 HTTP ${treeResp.status}`)
  const doc = JSON.parse(treeResp.text)
  const prefix = dirClean ? `${dirClean}/` : ''
  const files = []
  for (const entry of (Array.isArray(doc?.tree) ? doc.tree : [])) {
    if (entry?.type !== 'blob') continue
    const p = String(entry.path || '')
    const rel = prefix ? (p.startsWith(prefix) ? p.slice(prefix.length) : '') : p
    if (!rel || rel.includes('..')) continue
    files.push({ repoPath: p, rel })
    if (files.length >= 64) break
  }
  if (!files.length) throw new Error('目标 Skill 目录中未找到可下载文件')

  const destRoot = path.join(centralSkillsDir(openclawDir), slug)
  fs.mkdirSync(destRoot, { recursive: true })
  for (const f of files) {
    const rawUrl = `https://raw.githubusercontent.com/${o}/${r}/${br}/${f.repoPath}`
    const resp = await proxyAwareRequest(store, rawUrl, {
      method: 'GET',
      headers: { 'user-agent': 'ClawPanel-SwitchHub' },
      timeoutMs: 30000,
    })
    if (!resp.ok) throw new Error(`下载 ${f.rel} 返回 HTTP ${resp.status}`)
    const outPath = path.join(destRoot, f.rel)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, resp.buffer)
  }

  const meta = parseSkillFrontmatter(destRoot, slug)
  const rec = {
    id: `sk-${slug}`,
    slug,
    name: meta.name,
    description: meta.description,
    sourceType: 'github',
    sourceUrl: `https://github.com/${o}/${r}/tree/${br}/${dirClean}`,
    storeRelPath: `skills/${slug}`,
    enabledApps: [],
    installMode: 'symlink',
    updatedAt: new Date().toISOString(),
  }
  store.upsertSkillRegistry(rec)
  if (Array.isArray(enabledApps) && enabledApps.length) {
    return toggleSkillApps(store, { slug, enabledApps, homeDir, openclawDir })
  }
  return { ok: true, skill: rec, filesCount: files.length, warnings: [] }
}

/** 零外部依赖解析标准 ZIP 缓冲（支持 Stored=0 与 Deflate=8，严格校验路径穿越） */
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
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  let offset = buf.readUInt32LE(eocdOffset + 16)
  const entries = []

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录格式损坏')
    }
    const method = buf.readUInt16LE(offset + 10)
    const compSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    const norm = name.replace(/\\/g, '/')
    if (norm.startsWith('/') || norm.split('/').includes('..') || /^[a-zA-Z]:/.test(norm)) {
      throw new Error('ZIP 包含非法路径穿越条目，已拒绝导入')
    }
    if (norm.endsWith('/')) continue

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头格式损坏')
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
    const slice = buf.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) data = Buffer.from(slice)
    else if (method === 8) data = zlib.inflateRawSync(slice)
    else throw new Error(`不支持的 ZIP 压缩算法: ${method}`)
    entries.push({ name: norm, data })
  }
  return entries
}

export function installZipSkills(
  store,
  { filename = 'skill.zip', zipBase64 = '', enabledApps = [], homeDir = os.homedir(), openclawDir = store.openclawDir } = {}
) {
  const rawB64 = String(zipBase64 || '').includes(',')
    ? String(zipBase64).split(',')[1].trim()
    : String(zipBase64 || '').trim()
  const buf = Buffer.from(rawB64, 'base64')
  if (!buf.length) throw new Error('ZIP 内容为空')
  if (buf.length > 25 * 1024 * 1024) throw new Error('ZIP 技能包超过 25MB 安全上限')

  const entries = extractZipEntries(buf)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-skill-zip-'))
  try {
    for (const e of entries) {
      const outPath = path.join(tmpDir, e.name)
      if (!path.resolve(outPath).startsWith(path.resolve(tmpDir))) {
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
    const installed = []
    for (const sdir of skillDirs) {
      const desiredSlug = sdir === tmpDir ? fallbackSlug : path.basename(sdir)
      const res = scanImportSkill(store, { sourcePath: sdir, slug: desiredSlug, openclawDir })
      if (Array.isArray(enabledApps) && enabledApps.length) {
        const t = toggleSkillApps(store, { slug: res.skill.slug, enabledApps, homeDir, openclawDir })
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
