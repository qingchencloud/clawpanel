/**
 * 跨工具全局 Prompts / 规则预设引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/prompts.rs` 保持完全等价的预设管理：
 * - 物理路径共享应用同步更新 `activeApps`（`codex`+`chatgpt`、`gemini-cli`+`antigravity`）
 * - Cursor `.mdc` 规则自动保留/注入 `alwaysApply: true` Frontmatter
 * - 严格 UTF-8 解码（拒绝非 UTF-8 静默变空串）、剥离 BOM 且保留原有 CRLF 行尾
 * - 重复导入/重名新建自动生成唯一 ID，绝不静默覆盖已有预设与 `activeApps`
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { APP_CATALOG, findCatalogApp, resolveAppPaths } from './catalog.js'
import { captureSnapshot, restoreSnapshot, unifiedDiff, writeTextAtomic } from './snapshot.js'

export const BUILTIN_PROMPT_TEMPLATES = [
  {
    id: 'engineering-concise',
    name: '高效工程实践（精简中文）',
    description: '强调直接定位根因、最小改动、验证后再汇报',
    content: '# 全局开发准则\n\n- 优先阅读现有代码与上下文，再提出修改方案。\n- 改动保持最小且原子化，禁止无故重构无关模块。\n- 所有代码注释使用中文，保持接口向后兼容。\n- 修改完成后必须运行构建或测试验证结果，如实汇报未覆盖项。\n',
  },
  {
    id: 'architect-review',
    name: '架构审查与安全护栏',
    description: '偏重边界条件、并发安全、凭据脱敏与错误处理',
    content: '# 架构与安全约束\n\n- 严禁将 API Key、Token 或私钥硬编码或写入日志。\n- 所有外部输入必须先校验边界条件与路径穿越。\n- 文件写入优先采用原子替换并在写入前留存快照。\n- 给出修改建议时同步说明风险面与回滚路径。\n',
  },
]

function canonicalPathKey(p) {
  const s = String(p || '').replace(/\\/g, '/')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(String(content || ''), 'utf8').digest('hex')
}

function stripBom(raw) {
  return String(raw || '').replace(/^\uFEFF/, '')
}

function normalizePromptText(raw) {
  const text = stripBom(raw).replace(/\r\n/g, '\n')
  if (!text || text.endsWith('\n')) return text
  return `${text}\n`
}

function sanitizePresetId(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || `prompt-${Date.now()}`
}

function allocateUniquePresetId(existingIds, baseId) {
  if (!existingIds.has(baseId)) return baseId
  let idx = 2
  while (existingIds.has(`${baseId}-${idx}`)) idx++
  return `${baseId}-${idx}`
}

function isCursorMdcPath(filePath) {
  return /\.mdc$/i.test(String(filePath || '').trim())
}

/** 为 Cursor `.mdc` 文件保留或注入 `alwaysApply: true` YAML Frontmatter */
function ensureCursorMdcFrontmatter(normalizedLf) {
  const text = normalizePromptText(normalizedLf)
  if (text.startsWith('---\n')) {
    const rest = text.slice(4)
    let endIdx = rest.indexOf('\n---\n')
    let closeLen = 5
    if (endIdx < 0 && rest.endsWith('\n---')) {
      endIdx = rest.length - 4
      closeLen = 4
    }
    if (endIdx < 0 && rest.startsWith('---\n')) {
      // 空 frontmatter: ---\n---\n
      return `---\nalwaysApply: true\n---\n${rest.slice(4)}`
    }
    if (endIdx >= 0) {
      const fmRaw = rest.slice(0, endIdx)
      const body = rest.slice(endIdx + closeLen)
      const fmLines = fmRaw ? fmRaw.split('\n') : []
      let hasAlwaysApply = false
      const nextFm = fmLines.map(line => {
        if (/^\s*alwaysApply\s*:/.test(line)) {
          hasAlwaysApply = true
          return 'alwaysApply: true'
        }
        return line
      })
      if (!hasAlwaysApply) nextFm.push('alwaysApply: true')
      const out = `---\n${nextFm.join('\n')}\n---\n${body}`
      return out.endsWith('\n') ? out : `${out}\n`
    }
  }
  if (!text) return '---\nalwaysApply: true\n---\n'
  return `---\nalwaysApply: true\n---\n\n${text}`
}

function renderPromptForPath(filePath, normalizedLf) {
  if (isCursorMdcPath(filePath)) return ensureCursorMdcFrontmatter(normalizedLf)
  return normalizedLf
}

/** 严格按 UTF-8 读取 Prompt 文件；遇到 GBK/UTF-16 等非 UTF-8 编码直接抛出明确错误 */
function readPromptFileStrict(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, raw: '', bytes: 0 }
  const buf = fs.readFileSync(filePath)
  let raw
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
  } catch {
    throw new Error(`Prompt 文件 ${filePath} 不是有效的 UTF-8 编码，请先转换为 UTF-8 后再操作`)
  }
  return { exists: true, raw, bytes: buf.length }
}

/** 统计每个物理 Prompt 文件路径下共享的所有支持 Prompt 的应用列表 */
function buildPathToSiblingApps(prefs, { homeDir, openclawDir }) {
  const pathToApps = new Map()
  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.prompt) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.promptFile) continue
    const key = canonicalPathKey(paths.promptFile)
    if (!pathToApps.has(key)) pathToApps.set(key, [])
    pathToApps.get(key).push(meta.id)
  }
  return pathToApps
}

export function listPromptsOverview(store, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const presets = store.listPromptPresets()
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))

  const liveApps = []
  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.prompt) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.promptFile) continue

    const exists = fs.existsSync(paths.promptFile)
    let raw = ''
    let bytes = 0
    let nonUtf8 = false
    if (exists) {
      const buf = fs.readFileSync(paths.promptFile)
      bytes = buf.length
      try {
        raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
      } catch {
        nonUtf8 = true
      }
    }
    const digest = exists && !nonUtf8 ? sha256Hex(normalizePromptText(raw)) : ''
    let matchedPresetId = ''
    if (exists && !nonUtf8) {
      // 同哈希优先匹配当前已激活该应用的预设，其次匹配最新更新的预设（presets 已按 updated_at DESC 排序）
      const hashMatches = p => {
        const normContent = normalizePromptText(p.content)
        const rawHash = sha256Hex(normContent)
        if (rawHash === digest) return true
        if (isCursorMdcPath(paths.promptFile)) {
          return sha256Hex(renderPromptForPath(paths.promptFile, normContent)) === digest
        }
        return false
      }
      const activeMatch = presets.find(p => Array.isArray(p.activeApps) && p.activeApps.includes(meta.id) && hashMatches(p))
      const firstMatch = activeMatch || presets.find(hashMatches)
      if (firstMatch) matchedPresetId = firstMatch.id
    }

    liveApps.push({
      appId: meta.id,
      name: meta.name,
      glyph: meta.glyph,
      promptFile: paths.promptFile,
      exists,
      bytes,
      nonUtf8,
      sha256Short: digest.slice(0, 10),
      matchedPresetId,
    })
  }
  return { presets, liveApps, templates: BUILTIN_PROMPT_TEMPLATES }
}

export function savePromptPreset(store, payload) {
  const requestedId = String(payload?.id || '').trim()
  const existing = requestedId ? store.getPromptPreset(requestedId) : null
  const name = String(payload?.name ?? existing?.name ?? '').trim()
  if (!name) throw new Error('Prompt 预设名称不能为空')

  let id
  if (requestedId) {
    id = sanitizePresetId(requestedId)
  } else {
    const existingIds = new Set(store.listPromptPresets().map(p => p.id))
    id = allocateUniquePresetId(existingIds, sanitizePresetId(name))
  }
  const description = String(payload?.description ?? existing?.description ?? '').trim()
  const content = payload?.content != null ? String(payload.content) : (existing?.content ?? '')

  const targetSet = new Set()
  const srcTargets = Array.isArray(payload?.targetApps) ? payload.targetApps : (existing?.targetApps || [])
  for (const appId of srcTargets) {
    const trimmed = String(appId || '').trim()
    if (trimmed && findCatalogApp(trimmed)?.capabilities?.prompt) targetSet.add(trimmed)
  }

  const rec = {
    id,
    name,
    description,
    content,
    targetApps: Array.from(targetSet).sort(),
    activeApps: existing?.activeApps || [],
    updatedAt: new Date().toISOString(),
  }
  store.upsertPromptPreset(rec)
  return { preset: rec }
}

export function applyPromptPreset(
  store,
  { presetId, appIds = [], dryRun = false, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}
) {
  const preset = store.getPromptPreset(presetId)
  if (!preset) throw new Error(`Prompt 预设不存在: ${presetId}`)
  const targets = Array.isArray(appIds) && appIds.length ? appIds : preset.targetApps
  if (!targets.length) throw new Error('请至少选择一个目标应用')

  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const pathToSiblings = buildPathToSiblingApps(prefs, { homeDir, openclawDir })
  const normalizedLf = normalizePromptText(preset.content)

  const byPath = new Map()
  for (const rawId of targets) {
    const meta = findCatalogApp(rawId)
    if (!meta?.capabilities?.prompt) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.promptFile) continue
    const key = canonicalPathKey(paths.promptFile)
    if (!byPath.has(key)) {
      byPath.set(key, {
        filePath: paths.promptFile,
        appIds: pathToSiblings.get(key) || [meta.id],
      })
    }
  }

  const plan = []
  for (const { filePath, appIds: owners } of byPath.values()) {
    const { exists, raw: before } = readPromptFileStrict(filePath)
    const renderedLf = renderPromptForPath(filePath, normalizedLf)
    const preserveCrlf = exists && before.includes('\r\n')
    const after = preserveCrlf ? renderedLf.replace(/\n/g, '\r\n') : renderedLf
    plan.push({
      appIds: owners,
      path: filePath,
      exists,
      changed: before !== after,
      after,
      diff: unifiedDiff(path.basename(filePath), before, after),
    })
  }

  if (dryRun) {
    return { ok: true, dryRun: true, files: plan.map(({ after: _a, ...rest }) => rest) }
  }

  const snapshots = []
  const filesWritten = []
  try {
    for (const item of plan) {
      if (!item.changed) continue
      const snap = captureSnapshot(store, item.appIds[0] || 'prompt', item.path, `prompt:${preset.id}`)
      snapshots.push(snap)
      writeTextAtomic(item.path, item.after, { sensitive: false })
      filesWritten.push(item.path)
    }
  } catch (err) {
    for (const snap of snapshots.reverse()) {
      try { restoreSnapshot(store, snap.id) } catch {}
    }
    throw err
  }

  // 将本次写入涉及的物理文件的全部兄弟应用同步到 activeApps
  const appliedSet = new Set(plan.flatMap(p => p.appIds))
  for (const other of store.listPromptPresets()) {
    if (other.id === preset.id) continue
    const nextActive = (other.activeApps || []).filter(a => !appliedSet.has(a))
    if (nextActive.length !== (other.activeApps || []).length) {
      store.upsertPromptPreset({ ...other, activeApps: nextActive })
    }
  }
  const nextActive = Array.from(new Set([...(preset.activeApps || []), ...appliedSet])).sort()
  const updated = { ...preset, activeApps: nextActive, updatedAt: new Date().toISOString() }
  store.upsertPromptPreset(updated)

  return {
    ok: true,
    dryRun: false,
    preset: updated,
    filesWritten,
    snapshots,
    files: plan.map(({ after: _a, ...rest }) => rest),
  }
}

export function importPromptFromApp(store, { appId, name = '', homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const meta = findCatalogApp(appId)
  if (!meta) throw new Error(`未知应用: ${appId}`)
  if (!meta.capabilities?.prompt) throw new Error(`${meta.name} 不支持全局 Prompt 文件`)
  const pref = store.getAppPreference(meta.id)
  const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref })
  if (!paths.promptFile || !fs.existsSync(paths.promptFile)) {
    throw new Error(`文件不存在: ${paths.promptFile || '(未配置)'}`)
  }
  const { raw } = readPromptFileStrict(paths.promptFile)
  const content = stripBom(raw)
  const customTitle = String(name || '').trim()
  const title = customTitle || `${meta.name} 现有规则`
  const baseId = sanitizePresetId(`imported-${meta.id}`)

  const existingPresets = store.listPromptPresets()
  const existingIds = new Set(existingPresets.map(p => p.id))
  const baseExisting = store.getPromptPreset(baseId)
  let id = baseId
  let targetApps = [meta.id]
  let activeApps = [meta.id]

  if (baseExisting) {
    const sameContent = normalizePromptText(baseExisting.content) === normalizePromptText(content)
    const sameName = !customTitle || customTitle === baseExisting.name
    if (sameContent && sameName) {
      id = baseExisting.id
      targetApps = Array.from(new Set([...(baseExisting.targetApps || []), meta.id])).sort()
      activeApps = Array.from(new Set([...(baseExisting.activeApps || []), meta.id])).sort()
    } else {
      id = allocateUniquePresetId(existingIds, baseId)
    }
  }

  const rec = {
    id,
    name: title,
    description: `从 ${paths.promptFile} 导入`,
    content,
    targetApps,
    activeApps,
    updatedAt: new Date().toISOString(),
  }
  store.upsertPromptPreset(rec)
  return { ok: true, preset: rec }
}
