/**
 * 外部 CLI 配置文件的原子快照、行级 Diff 与一键回滚（Node Web 端）
 * 与 Rust 端 `src-tauri/src/commands/switch/snapshot.rs` 保持字节级等价语义。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function snapshotsRootIn(openclawDir) {
  return path.join(openclawDir, 'clawpanel', 'snapshots')
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function sanitizeSegment(appId) {
  const clean = String(appId || '').replace(/[^a-zA-Z0-9_-]/g, '')
  return clean || 'unknown'
}

function newSnapshotId() {
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  const ts = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  return `snap-${ts}-${crypto.randomBytes(4).toString('hex')}`
}

export function unifiedDiff(pathLabel, before = '', after = '') {
  if (before === after) return ''
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  const out = [`--- ${pathLabel} (before)`, `+++ ${pathLabel} (after)`]
  if (a.length * b.length > 200000) {
    out.push(`@@ -1,${a.length} +1,${b.length} @@ (file too large for full line diff)`)
    return out.join('\n')
  }
  const n = a.length
  const m = b.length
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i++ }
    else { ops.push(['+', b[j]]); j++ }
  }
  while (i < n) { ops.push(['-', a[i]]); i++ }
  while (j < m) { ops.push(['+', b[j]]); j++ }

  const keep = new Array(ops.length).fill(false)
  for (let k = 0; k < ops.length; k++) {
    if (ops[k][0] !== ' ') {
      for (let t = Math.max(0, k - 2); t < Math.min(ops.length, k + 3); t++) keep[t] = true
    }
  }
  let inHunk = false
  for (let k = 0; k < ops.length; k++) {
    if (keep[k]) {
      if (!inHunk) { out.push('@@'); inHunk = true }
      out.push(`${ops[k][0]}${ops[k][1]}`)
    } else {
      inHunk = false
    }
  }
  return out.join('\n')
}

function isWslUncPath(filePath) {
  const lower = String(filePath || '').toLowerCase()
  return (
    lower.startsWith('\\\\wsl.localhost\\')
    || lower.startsWith('\\\\wsl$\\')
    || lower.startsWith('//wsl.localhost/')
    || lower.startsWith('//wsl$/')
  )
}

function resolveWriteTarget(filePath) {
  // 若目标为符号链接（Stow/Chezmoi/Nix dotfiles），原子替换锚定至真实文件目标，绝不破坏软链
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink()) {
      try {
        return fs.realpathSync(filePath)
      } catch {
        const linkTarget = fs.readlinkSync(filePath)
        return path.isAbsolute(linkTarget) ? linkTarget : path.resolve(path.dirname(filePath), linkTarget)
      }
    }
  } catch {}
  return filePath
}

function validateBackupRelPath(rootDir, relPath) {
  const trimmed = String(relPath || '').trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || path.isAbsolute(trimmed)) {
    throw new Error(`快照相对路径非法: ${relPath}`)
  }
  const segs = trimmed.split('/')
  if (segs.some(s => !s || s === '.' || s === '..')) {
    throw new Error(`快照相对路径包含非法跳转段: ${relPath}`)
  }
  const resolvedRoot = path.resolve(rootDir)
  const full = path.resolve(resolvedRoot, trimmed)
  const rel = path.relative(resolvedRoot, full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('快照备份路径逃逸快照根目录')
  }
  if (fs.existsSync(full)) {
    const realRoot = fs.realpathSync(resolvedRoot)
    const realFull = fs.realpathSync(full)
    const realRel = path.relative(realRoot, realFull)
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('快照备份路径通过符号链接逃逸快照根目录')
    }
  }
  return full
}

export function writeTextAtomic(filePath, content, { sensitive = true } = {}) {
  const resolvedPath = resolveWriteTarget(filePath)
  const parent = path.dirname(resolvedPath)
  fs.mkdirSync(parent, { recursive: true })
  const suffix = crypto.randomBytes(4).toString('hex')
  const baseName = path.basename(resolvedPath)
  const tmp = path.join(parent, `.${baseName}.${process.pid}.${suffix}.tmp`)
  fs.writeFileSync(tmp, content, 'utf8')
  if (sensitive && process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o600) } catch {}
  }
  try {
    fs.renameSync(tmp, resolvedPath)
  } catch (err) {
    if (isWslUncPath(resolvedPath)) {
      try { fs.unlinkSync(tmp) } catch {}
      fs.writeFileSync(resolvedPath, content, 'utf8')
      return
    }
    if (process.platform === 'win32' && fs.existsSync(resolvedPath)) {
      const bakTmp = path.join(parent, `.${baseName}.${process.pid}.${suffix}.bak-tmp`)
      try { if (fs.existsSync(bakTmp)) fs.unlinkSync(bakTmp) } catch {}
      try {
        fs.renameSync(resolvedPath, bakTmp)
      } catch (bakErr) {
        try { fs.unlinkSync(tmp) } catch {}
        throw new Error(`备份原文件失败（原文件未受损）: ${err.message} / ${bakErr.message}`)
      }
      try {
        fs.renameSync(tmp, resolvedPath)
        try { fs.unlinkSync(bakTmp) } catch {}
        return
      } catch (repErr) {
        try { fs.renameSync(bakTmp, resolvedPath) } catch {}
        try { fs.unlinkSync(tmp) } catch {}
        throw new Error(`替换目标文件失败（已回滚原文件）: ${repErr.message}`)
      }
    }
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

export function captureSnapshot(store, appId, targetPath, reason = '') {
  const seg = sanitizeSegment(appId)
  const snapId = newSnapshotId()
  const root = snapshotsRootIn(store.openclawDir)
  const appDir = path.join(root, seg)
  fs.mkdirSync(appDir, { recursive: true })

  let bytes = Buffer.alloc(0)
  let existed = false
  if (fs.existsSync(targetPath)) {
    bytes = fs.readFileSync(targetPath)
    existed = true
  }
  const sha = existed ? sha256Hex(bytes) : 'ABSENT'
  const backupRelPath = `${seg}/${snapId}.bak`
  const backupPath = path.join(root, backupRelPath)
  fs.writeFileSync(backupPath, bytes)
  if (process.platform !== 'win32') {
    try { fs.chmodSync(backupPath, 0o600) } catch {}
  }

  const record = {
    id: snapId,
    appId: seg,
    filePath: targetPath,
    sha256Before: sha,
    backupRelPath,
    reason,
    createdAt: new Date().toISOString(),
  }
  store.insertSnapshot(record)
  for (const oldRel of store.pruneOldSnapshots(seg)) {
    try { fs.unlinkSync(path.join(root, oldRel)) } catch {}
  }
  return record
}

export function restoreSnapshot(store, snapshotId) {
  const snap = store.getSnapshot(snapshotId)
  if (!snap) throw new Error(`快照不存在: ${snapshotId}`)
  const root = snapshotsRootIn(store.openclawDir)
  const backupPath = validateBackupRelPath(root, snap.backupRelPath)

  // 恢复前强保障创建当前现场快照，失败则立即中止恢复防不可逆丢失
  try {
    captureSnapshot(store, snap.appId, snap.filePath, `before-restore:${snapshotId}`)
  } catch (err) {
    throw new Error(`恢复前备份当前现场失败，已安全中止恢复: ${err?.message || err}`)
  }

  if (snap.sha256Before === 'ABSENT') {
    if (fs.existsSync(snap.filePath)) fs.unlinkSync(snap.filePath)
    return snap
  }
  const bytes = fs.readFileSync(backupPath)
  if (sha256Hex(bytes) !== snap.sha256Before) {
    throw new Error('快照文件校验和不一致，已取消恢复')
  }
  writeTextAtomic(snap.filePath, bytes.toString('utf8'), { sensitive: true })
  return snap
}
