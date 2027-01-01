/**
 * 跨工具全局 Prompts / 规则预设引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/prompts.rs` 保持完全等价的预设管理、
 * 物理路径去重、SHA-256 快照与一键反向导入能力。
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

function normalizePromptText(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n')
  if (!text || text.endsWith('\n')) return text
  return `${text}\n`
}

function sanitizePresetId(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || `prompt-${Date.now()}`
}

export function listPromptsOverview(store, { homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  const presets = store.listPromptPresets()
  const prefs = new Map(store.listAppPreferences().map(p => [p.appId, p]))
  const hashToPreset = new Map()
  for (const p of presets) {
    hashToPreset.set(sha256Hex(normalizePromptText(p.content)), p.id)
  }

  const liveApps = []
  for (const meta of APP_CATALOG) {
    if (!meta.capabilities?.prompt) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.promptFile) continue
    const exists = fs.existsSync(paths.promptFile)
    let raw = ''
    if (exists) {
      try { raw = fs.readFileSync(paths.promptFile, 'utf8') } catch {}
    }
    const digest = exists ? sha256Hex(normalizePromptText(raw)) : ''
    liveApps.push({
      appId: meta.id,
      name: meta.name,
      glyph: meta.glyph,
      promptFile: paths.promptFile,
      exists,
      bytes: Buffer.byteLength(raw, 'utf8'),
      sha256Short: digest.slice(0, 10),
      matchedPresetId: exists ? (hashToPreset.get(digest) || '') : '',
    })
  }
  return { presets, liveApps, templates: BUILTIN_PROMPT_TEMPLATES }
}

export function savePromptPreset(store, payload) {
  const existing = payload?.id ? store.getPromptPreset(payload.id) : null
  const name = String(payload?.name ?? existing?.name ?? '').trim()
  if (!name) throw new Error('Prompt 预设名称不能为空')
  const id = sanitizePresetId(payload?.id || existing?.id || name)
  const description = String(payload?.description ?? existing?.description ?? '').trim()
  const content = payload?.content !== undefined ? String(payload.content) : (existing?.content ?? '')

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
  const after = normalizePromptText(preset.content)

  const byPath = new Map()
  for (const rawId of targets) {
    const meta = findCatalogApp(rawId)
    if (!meta?.capabilities?.prompt) continue
    const paths = resolveAppPaths(meta.id, { homeDir, openclawDir, pref: prefs.get(meta.id) || null })
    if (!paths.promptFile) continue
    const key = canonicalPathKey(paths.promptFile)
    if (!byPath.has(key)) byPath.set(key, { filePath: paths.promptFile, appIds: [] })
    byPath.get(key).appIds.push(meta.id)
  }

  const plan = []
  for (const { filePath, appIds: owners } of byPath.values()) {
    let before = ''
    try { before = fs.readFileSync(filePath, 'utf8') } catch {}
    plan.push({
      appIds: owners,
      path: filePath,
      exists: fs.existsSync(filePath),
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
  const content = fs.readFileSync(paths.promptFile, 'utf8')
  const rec = {
    id: sanitizePresetId(`imported-${meta.id}`),
    name: String(name || '').trim() || `${meta.name} 现有规则`,
    description: `从 ${paths.promptFile} 导入`,
    content,
    targetApps: [meta.id],
    activeApps: [meta.id],
    updatedAt: new Date().toISOString(),
  }
  store.upsertPromptPreset(rec)
  return { ok: true, preset: rec }
}
