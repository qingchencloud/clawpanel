/**
 * 零依赖无损 TOML 补丁器（面向 ~/.codex/config.toml 等手写配置文件）
 *
 * 设计目标：
 * - 100% 保留原有注释（含行尾注释）、空行、无关段落与键顺序；
 * - 精准 upsert 根级键值及 `[section.sub]` 段落内的字符串/布尔/数字键；
 * - 与 Rust 端 `toml_edit` 的修改语义保持一致，并通过共享黄金用例验证。
 */

function escapeTomlString(value) {
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`
}

function formatTomlValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(', ')}]`
  return escapeTomlString(value ?? '')
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : escapeTomlString(key)
}

function parseHeaderName(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return null
  const close = trimmed.indexOf(']')
  if (close < 0) return null
  const after = trimmed.slice(close + 1).trim()
  if (after && !after.startsWith('#')) return null
  return trimmed.slice(1, close).trim()
}

function normalizeSectionSegments(sectionName) {
  const parts = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < sectionName.length; i++) {
    const ch = sectionName[i]
    if (ch === '"' && sectionName[i - 1] !== '\\') {
      inQuotes = !inQuotes
      continue
    }
    if (ch === '.' && !inQuotes) {
      parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim() || parts.length) parts.push(cur.trim())
  return parts.join('.')
}

function formatSectionHeader(sectionPath) {
  const segs = String(sectionPath).split('.').map(s => s.trim()).filter(Boolean)
  return `[${segs.map(formatTomlKey).join('.')}]`
}

function matchKeyLine(line, key) {
  const m = line.match(/^(\s*)("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)(\s*=\s*)(.*)$/)
  if (!m) return null
  let parsedKey = m[2]
  if (parsedKey.startsWith('"') && parsedKey.endsWith('"')) {
    parsedKey = parsedKey.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (parsedKey !== key) return null
  // 保留行尾注释（跳过字符串内的 #）
  const rest = m[4]
  let inStr = false
  let comment = ''
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]
    if (ch === '"' && rest[i - 1] !== '\\') inStr = !inStr
    else if (ch === '#' && !inStr) {
      comment = ' ' + rest.slice(i).trimEnd()
      break
    }
  }
  return { indent: m[1], keyRaw: m[2], eq: m[3], comment }
}

/**
 * 在指定段落（`''` 表示根级）中无损 upsert 若干键值对。
 * 值为 `null` 或 `undefined` 表示删除该键。
 */
export function patchTomlDocument(source, { root = {}, sections = {} } = {}) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source ? source.split(/\r?\n/) : []

  const applyToRange = (startIdx, endIdx, entries) => {
    let insertAt = endIdx
    // 回退跳过尾部空行，把新键插在当前段落最后一行有效内容之后
    while (insertAt > startIdx && lines[insertAt - 1].trim() === '') insertAt--

    let delta = 0
    for (const [key, val] of Object.entries(entries)) {
      let foundIdx = -1
      for (let i = startIdx; i < endIdx + delta; i++) {
        if (matchKeyLine(lines[i], key)) {
          foundIdx = i
          break
        }
      }
      if (val === null || val === undefined) {
        if (foundIdx >= 0) {
          lines.splice(foundIdx, 1)
          delta--
          if (foundIdx < insertAt) insertAt--
        }
        continue
      }
      if (foundIdx >= 0) {
        const matched = matchKeyLine(lines[foundIdx], key)
        lines[foundIdx] = `${matched.indent}${matched.keyRaw}${matched.eq}${formatTomlValue(val)}${matched.comment}`
      } else {
        lines.splice(insertAt, 0, `${formatTomlKey(key)} = ${formatTomlValue(val)}`)
        insertAt++
        delta++
      }
    }
    return delta
  }

  // 1. 找第一个段落头，更新根级区域
  const firstHeaderIdx = lines.findIndex(line => parseHeaderName(line) !== null)
  const rootEnd = firstHeaderIdx >= 0 ? firstHeaderIdx : lines.length
  if (Object.keys(root).length > 0) {
    applyToRange(0, rootEnd, root)
  }

  // 2. 逐段落更新或追加
  for (const [sectionPath, entries] of Object.entries(sections)) {
    if (!entries || !Object.keys(entries).length) continue
    const targetNorm = normalizeSectionSegments(sectionPath)
    let headerIdx = -1
    let sectionEnd = lines.length
    for (let i = 0; i < lines.length; i++) {
      const h = parseHeaderName(lines[i])
      if (h !== null) {
        if (headerIdx >= 0) {
          sectionEnd = i
          break
        }
        if (normalizeSectionSegments(h) === targetNorm) {
          headerIdx = i
        }
      }
    }
    if (headerIdx >= 0) {
      applyToRange(headerIdx + 1, sectionEnd, entries)
    } else {
      const nonNull = Object.entries(entries).filter(([, v]) => v !== null && v !== undefined)
      if (!nonNull.length) continue
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('')
      lines.push(formatSectionHeader(sectionPath))
      for (const [k, v] of nonNull) {
        lines.push(`${formatTomlKey(k)} = ${formatTomlValue(v)}`)
      }
    }
  }

  const joined = lines.join(eol)
  return joined.endsWith(eol) || !joined ? joined : joined + eol
}

/** 无损删除指定段落名（及其子段落，例如 `mcp_servers.foo` 与 `mcp_servers.foo.env`） */
export function removeTomlSections(source, sectionPaths = []) {
  if (!source || !sectionPaths.length) return source || ''
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const targets = sectionPaths.map(s => normalizeSectionSegments(s))
  const shouldDrop = norm => targets.some(t => norm === t || norm.startsWith(`${t}.`))
  const lines = source.split(/\r?\n/)
  const out = []
  let skipping = false
  for (const line of lines) {
    const h = parseHeaderName(line)
    if (h !== null) {
      skipping = shouldDrop(normalizeSectionSegments(h))
      if (!skipping) out.push(line)
      continue
    }
    if (!skipping) out.push(line)
  }
  // 折叠因删段产生的连续多余空行
  const cleaned = []
  for (const line of out) {
    if (line.trim() === '' && cleaned.length && cleaned[cleaned.length - 1].trim() === '') continue
    cleaned.push(line)
  }
  while (cleaned.length && cleaned[cleaned.length - 1].trim() === '') cleaned.pop()
  const joined = cleaned.join(eol)
  return joined ? joined + eol : ''
}

function parseTomlScalar(raw) {
  const s = String(raw || '').trim()
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') }
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1)
  if (s === 'true') return true
  if (s === 'false') return false
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    const items = []
    let cur = ''
    let inStr = false
    let quote = ''
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]
      if (inStr) {
        cur += ch
        if (ch === quote && inner[i - 1] !== '\\') inStr = false
      } else if (ch === '"' || ch === "'") {
        inStr = true
        quote = ch
        cur += ch
      } else if (ch === ',') {
        if (cur.trim()) items.push(parseTomlScalar(cur))
        cur = ''
      } else {
        cur += ch
      }
    }
    if (cur.trim()) items.push(parseTomlScalar(cur))
    return items
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s
}

/** 轻量读取根级与段落内的标量/数组值（供探测、MCP 导入与回读校验用） */
export function readSimpleToml(source) {
  const result = { root: {}, sections: {} }
  let current = null
  for (const line of String(source || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const h = parseHeaderName(trimmed)
    if (h !== null) {
      current = normalizeSectionSegments(h)
      if (!result.sections[current]) result.sections[current] = {}
      continue
    }
    const m = trimmed.match(/^("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\s*=\s*(.+)$/)
    if (!m) continue
    let k = m[1]
    if (k.startsWith('"') && k.endsWith('"')) k = k.slice(1, -1)
    let raw = m[2].trim()
    // 去掉行尾注释
    let inStr = false
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '"' && raw[i - 1] !== '\\') inStr = !inStr
      else if (raw[i] === '#' && !inStr) { raw = raw.slice(0, i).trim(); break }
    }
    const val = parseTomlScalar(raw)
    if (current) result.sections[current][k] = val
    else result.root[k] = val
  }
  return result
}
