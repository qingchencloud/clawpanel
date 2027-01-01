/**
 * 零依赖无损 TOML 补丁器（面向 ~/.codex/config.toml 等手写配置文件）
 *
 * 设计目标：
 * - 100% 保留原有注释（含行尾注释）、空行、无关段落与键顺序；
 * - 正确支持带点号/特殊字符的表头（如 `[models."kimi-k2.5"]`、`[mcp_servers."my.server"]`）与引号键；
 * - 支持多行数组、多行字符串、内联表（`{ K = "V" }`）的精确替换与读取，杜绝残留坏行；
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

export function formatTomlKey(key) {
  const s = String(key ?? '')
  return /^[A-Za-z0-9_-]+$/.test(s) ? s : escapeTomlString(s)
}

function formatTomlValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(', ')}]`
  if (value && typeof value === 'object') {
    const pairs = Object.entries(value)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${formatTomlKey(k)} = ${formatTomlValue(v)}`)
    return `{ ${pairs.join(', ')} }`
  }
  return escapeTomlString(value ?? '')
}

/** 剥离 TOML 单行字符串外的 `#` 注释（正确处理 `"\\"` 转义反斜杠与 `'...'` 字面串） */
function stripLineComment(line) {
  let inBasic = false
  let inLiteral = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inBasic) {
      if (ch === '\\') {
        i++
      } else if (ch === '"') {
        inBasic = false
      }
      continue
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false
      continue
    }
    if (ch === '"') inBasic = true
    else if (ch === "'") inLiteral = true
    else if (ch === '#') return { code: line.slice(0, i), comment: line.slice(i) }
  }
  return { code: line, comment: '' }
}

/** 解码 TOML 基本字符串引号内容 */
function unescapeBasicString(inner) {
  let out = ''
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    i++
    if (i >= inner.length) break
    const esc = inner[i]
    if (esc === 'n') out += '\n'
    else if (esc === 'r') out += '\r'
    else if (esc === 't') out += '\t'
    else if (esc === 'b') out += '\b'
    else if (esc === 'f') out += '\f'
    else if (esc === '"') out += '"'
    else if (esc === '\\') out += '\\'
    else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(inner.slice(i + 1, i + 5))) {
      out += String.fromCodePoint(parseInt(inner.slice(i + 1, i + 5), 16))
      i += 4
    } else if (esc === 'U' && /^[0-9a-fA-F]{8}$/.test(inner.slice(i + 1, i + 9))) {
      out += String.fromCodePoint(parseInt(inner.slice(i + 1, i + 9), 16))
      i += 8
    } else {
      out += esc
    }
  }
  return out
}

/** 解析 TOML 点分键路径（支持 `"a.b"`、`'a.b'`、裸键与转义字符） */
export function parseTomlDottedPath(raw) {
  const s = String(raw ?? '').trim()
  if (!s) throw new Error('TOML 键路径不能为空')
  const segs = []
  let i = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++
    if (i >= s.length) break
    const ch = s[i]
    if (ch === '"') {
      i++
      let inner = ''
      let closed = false
      while (i < s.length) {
        if (s[i] === '\\') {
          inner += s[i]
          i++
          if (i < s.length) inner += s[i]
          i++
          continue
        }
        if (s[i] === '"') {
          closed = true
          i++
          break
        }
        inner += s[i]
        i++
      }
      if (!closed) throw new Error(`TOML 引号键未闭合: ${s}`)
      segs.push(unescapeBasicString(inner))
    } else if (ch === "'") {
      i++
      let inner = ''
      let closed = false
      while (i < s.length) {
        if (s[i] === "'") {
          closed = true
          i++
          break
        }
        inner += s[i]
        i++
      }
      if (!closed) throw new Error(`TOML 字面量键未闭合: ${s}`)
      segs.push(inner)
    } else {
      let bare = ''
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) {
        bare += s[i]
        i++
      }
      if (!bare) throw new Error(`TOML 键语法无效: ${s}`)
      segs.push(bare)
    }
    while (i < s.length && /\s/.test(s[i])) i++
    if (i < s.length) {
      if (s[i] !== '.') throw new Error(`TOML 键路径缺少分隔符 '.': ${s}`)
      i++
      while (i < s.length && /\s/.test(s[i])) i++
      if (i >= s.length) throw new Error(`TOML 键路径末尾有多余 '.': ${s}`)
    }
  }
  if (!segs.length) throw new Error(`TOML 键路径无效: ${s}`)
  return segs
}

const KNOWN_TWO_PART_TABLES = ['models.', 'providers.', 'model_providers.']

/** 将调用方传入的段名（数组、带引号 TOML 路径或 `models.kimi-k2.5`）规范拆分为分段数组 */
function splitSectionPathInput(sectionPath) {
  if (Array.isArray(sectionPath)) {
    return sectionPath.map(s => String(s ?? '')).filter(Boolean)
  }
  const s = String(sectionPath ?? '').trim()
  if (!s) return []
  if (s.includes('"') || s.includes("'")) {
    try {
      return parseTomlDottedPath(s)
    } catch {
      // 回退为按点拆分
    }
  }
  // 兼容 adapters.js 传入的 unquoted `models.<modelId>` / `providers.<id>` / `model_providers.<id>`（模型名常含点号如 kimi-k2.5）
  for (const prefix of KNOWN_TWO_PART_TABLES) {
    if (s.startsWith(prefix)) {
      const head = prefix.slice(0, -1)
      const tail = s.slice(prefix.length).trim()
      if (tail) return [head, tail]
    }
  }
  return s.split('.').map(p => p.trim()).filter(Boolean)
}

function segmentsEqual(a, b) {
  return a.length === b.length && a.every((seg, idx) => seg === b[idx])
}

function segmentsStartsWith(segs, prefix) {
  return segs.length >= prefix.length && prefix.every((p, idx) => segs[idx] === p)
}

function formatSectionHeader(sectionPath) {
  const segs = splitSectionPathInput(sectionPath)
  return `[${segs.map(formatTomlKey).join('.')}]`
}

/** 扫描单行表头（正确处理引号内的 `]` 与 `#` 注释） */
function parseHeaderLine(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('[')) return null
  const isArrayTable = trimmed.startsWith('[[')
  let i = isArrayTable ? 2 : 1
  let inBasic = false
  let inLiteral = false
  let closeIdx = -1
  while (i < trimmed.length) {
    const ch = trimmed[i]
    if (inBasic) {
      if (ch === '\\') { i += 2; continue }
      if (ch === '"') inBasic = false
      i++
      continue
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false
      i++
      continue
    }
    if (ch === '"') inBasic = true
    else if (ch === "'") inLiteral = true
    else if (ch === ']') {
      if (isArrayTable) {
        if (trimmed[i + 1] === ']') {
          closeIdx = i
          break
        }
      } else {
        closeIdx = i
        break
      }
    } else if (ch === '#') {
      return null
    }
    i++
  }
  if (closeIdx < 0) return null
  const after = trimmed.slice(closeIdx + (isArrayTable ? 2 : 1)).trim()
  if (after && !after.startsWith('#')) return null
  const inner = trimmed.slice(isArrayTable ? 2 : 1, closeIdx).trim()
  if (!inner) return null
  try {
    const segments = parseTomlDottedPath(inner)
    return { isArrayTable, inner, segments }
  } catch {
    return null
  }
}

/** 扫描单行/多行 TOML 值片段，跟踪括号深度与多行引号状态 */
function advanceValueState(text, state) {
  let { inMultiBasic, inMultiLiteral, bracketDepth, braceDepth } = state
  let inBasic = false
  let inLiteral = false
  let comment = ''
  let codeLen = text.length

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inMultiBasic) {
      if (ch === '\\') {
        i++
        continue
      }
      if (text.startsWith('"""', i)) {
        inMultiBasic = false
        i += 2
      }
      continue
    }
    if (inMultiLiteral) {
      if (text.startsWith("'''", i)) {
        inMultiLiteral = false
        i += 2
      }
      continue
    }
    if (inBasic) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '"') inBasic = false
      continue
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false
      continue
    }

    if (text.startsWith('"""', i)) {
      inMultiBasic = true
      i += 2
    } else if (text.startsWith("'''", i)) {
      inMultiLiteral = true
      i += 2
    } else if (ch === '"') {
      inBasic = true
    } else if (ch === "'") {
      inLiteral = true
    } else if (ch === '[') {
      bracketDepth++
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1)
    } else if (ch === '{') {
      braceDepth++
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
    } else if (ch === '#') {
      comment = text.slice(i)
      codeLen = i
      break
    }
  }

  const isComplete = !inMultiBasic && !inMultiLiteral && !inBasic && !inLiteral && bracketDepth === 0 && braceDepth === 0
  return {
    state: { inMultiBasic, inMultiLiteral, bracketDepth, braceDepth, isComplete },
    code: text.slice(0, codeLen),
    comment,
  }
}

/** 扫描从 `startIdx` 开始的键值赋值及其可能跨行的结尾行号 */
function scanKeyAssignment(lines, startIdx) {
  const m = lines[startIdx].match(/^(\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*)(\s*=\s*)(.*)$/)
  if (!m) return null
  let keySegs
  try {
    keySegs = parseTomlDottedPath(m[2])
  } catch {
    return null
  }
  let state = { inMultiBasic: false, inMultiLiteral: false, bracketDepth: 0, braceDepth: 0 }
  let step = advanceValueState(m[4], state)
  state = step.state
  const codeParts = [step.code]
  let endIdx = startIdx
  let trailingComment = step.comment

  while (!state.isComplete && endIdx + 1 < lines.length) {
    endIdx++
    step = advanceValueState(lines[endIdx], state)
    state = step.state
    codeParts.push(step.code)
    trailingComment = step.comment
  }

  return {
    startIdx,
    endIdx,
    indent: m[1],
    keyRaw: m[2],
    keySegs,
    eq: m[3],
    rawValue: codeParts.join('\n').trim(),
    trailingComment: trailingComment ? ' ' + trailingComment.trimEnd() : '',
    unclosed: !state.isComplete,
  }
}

/**
 * 在指定段落（`''` 表示根级）中无损 upsert 若干键值对。
 * 值为 `null` 或 `undefined` 表示删除该键（完整清理多行数组/内联表）。
 */
export function patchTomlDocument(source, { root = {}, sections = {} } = {}) {
  const cleanSource = String(source || '').replace(/^\uFEFF/, '')
  const eol = cleanSource.includes('\r\n') ? '\r\n' : '\n'
  const lines = cleanSource ? cleanSource.split(/\r?\n/) : []

  const findSectionRanges = () => {
    const headers = []
    let i = 0
    while (i < lines.length) {
      const trimmed = lines[i].trim()
      if (!trimmed || trimmed.startsWith('#')) { i++; continue }
      const h = parseHeaderLine(lines[i])
      if (h) {
        headers.push({ lineIdx: i, ...h })
        i++
        continue
      }
      const assign = scanKeyAssignment(lines, i)
      i = assign ? assign.endIdx + 1 : i + 1
    }
    return headers
  }

  const applyToRange = (startIdx, endIdx, entries) => {
    let curEnd = endIdx
    let insertAt = curEnd
    while (insertAt > startIdx && lines[insertAt - 1].trim() === '') insertAt--

    for (const [key, val] of Object.entries(entries)) {
      let found = null
      let idx = startIdx
      while (idx < curEnd) {
        const trimmed = lines[idx].trim()
        if (!trimmed || trimmed.startsWith('#')) { idx++; continue }
        const assign = scanKeyAssignment(lines, idx)
        if (!assign) { idx++; continue }
        if (assign.keySegs.length === 1 && assign.keySegs[0] === key) {
          found = assign
          break
        }
        idx = assign.endIdx + 1
      }

      if (val === null || val === undefined) {
        if (found) {
          const spanCount = found.endIdx - found.startIdx + 1
          lines.splice(found.startIdx, spanCount)
          curEnd -= spanCount
          if (found.startIdx < insertAt) insertAt -= spanCount
        }
        continue
      }

      if (found) {
        const spanCount = found.endIdx - found.startIdx + 1
        const replacement = `${found.indent}${found.keyRaw}${found.eq}${formatTomlValue(val)}${found.trailingComment}`
        lines.splice(found.startIdx, spanCount, replacement)
        const diff = 1 - spanCount
        curEnd += diff
        if (found.endIdx < insertAt) insertAt += diff
      } else {
        lines.splice(insertAt, 0, `${formatTomlKey(key)} = ${formatTomlValue(val)}`)
        insertAt++
        curEnd++
      }
    }
  }

  // 1. 找第一个段落头，更新根级区域
  const initialHeaders = findSectionRanges()
  const rootEnd = initialHeaders.length ? initialHeaders[0].lineIdx : lines.length
  if (Object.keys(root).length > 0) {
    applyToRange(0, rootEnd, root)
  }

  // 2. 逐段落更新或追加
  for (const [sectionPath, entries] of Object.entries(sections)) {
    if (!entries || !Object.keys(entries).length) continue
    const targetSegs = splitSectionPathInput(sectionPath)
    if (!targetSegs.length) continue
    const headers = findSectionRanges()
    const matchIdx = headers.findIndex(h => !h.isArrayTable && segmentsEqual(h.segments, targetSegs))
    if (matchIdx >= 0) {
      const start = headers[matchIdx].lineIdx + 1
      const end = matchIdx + 1 < headers.length ? headers[matchIdx + 1].lineIdx : lines.length
      applyToRange(start, end, entries)
    } else {
      const nonNull = Object.entries(entries).filter(([, v]) => v !== null && v !== undefined)
      if (!nonNull.length) continue
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('')
      lines.push(formatSectionHeader(targetSegs))
      for (const [k, v] of nonNull) {
        lines.push(`${formatTomlKey(k)} = ${formatTomlValue(v)}`)
      }
    }
  }

  const joined = lines.join(eol)
  return joined.endsWith(eol) || !joined ? joined : joined + eol
}

/** 无损删除指定段落名（及其子段落，例如 `mcp_servers.foo` 与 `mcp_servers.foo.env`，亦清理 `[mcp_servers]` 中的内联键） */
export function removeTomlSections(source, sectionPaths = []) {
  const cleanSource = String(source || '').replace(/^\uFEFF/, '')
  if (!cleanSource || !sectionPaths.length) return cleanSource
  const eol = cleanSource.includes('\r\n') ? '\r\n' : '\n'
  const targets = sectionPaths.map(s => splitSectionPathInput(s)).filter(segs => segs.length > 0)
  const shouldDropHeader = segs => targets.some(t => segmentsStartsWith(segs, t))
  const lines = cleanSource.split(/\r?\n/)
  const out = []
  let skipping = false
  let currentHeaderSegs = null
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      if (!skipping) out.push(line)
      i++
      continue
    }
    const h = parseHeaderLine(line)
    if (h) {
      skipping = !h.isArrayTable && shouldDropHeader(h.segments)
      currentHeaderSegs = skipping ? null : h.segments
      if (!skipping) out.push(line)
      i++
      continue
    }
    const assign = scanKeyAssignment(lines, i)
    if (skipping) {
      i = assign ? assign.endIdx + 1 : i + 1
      continue
    }
    // 处理父表内直接手写的内联条目（例如 `[mcp_servers]` 下的 `"my.server" = { ... }`）
    if (assign && currentHeaderSegs) {
      const fullSegs = [...currentHeaderSegs, ...assign.keySegs]
      if (targets.some(t => segmentsStartsWith(fullSegs, t))) {
        i = assign.endIdx + 1
        continue
      }
    }
    if (assign) {
      for (let k = assign.startIdx; k <= assign.endIdx; k++) out.push(lines[k])
      i = assign.endIdx + 1
    } else {
      out.push(line)
      i++
    }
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

/** 拆解 TOML 复合字面量（数组 `[...]` 或内联表 `{ ... }`）顶层逗号分隔项 */
function splitTopLevelItems(inner) {
  const items = []
  let cur = ''
  let inBasic = false
  let inLiteral = false
  let inMultiBasic = false
  let inMultiLiteral = false
  let depthBracket = 0
  let depthBrace = 0

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (inMultiBasic) {
      cur += ch
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i]
        continue
      }
      if (inner.startsWith('"""', i) && cur.length >= 3) {
        cur += inner.slice(i + 1, i + 3)
        i += 2
        inMultiBasic = false
      }
      continue
    }
    if (inMultiLiteral) {
      cur += ch
      if (inner.startsWith("'''", i)) {
        cur += inner.slice(i + 1, i + 3)
        i += 2
        inMultiLiteral = false
      }
      continue
    }
    if (inBasic) {
      cur += ch
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i]
        continue
      }
      if (ch === '"') inBasic = false
      continue
    }
    if (inLiteral) {
      cur += ch
      if (ch === "'") inLiteral = false
      continue
    }

    if (inner.startsWith('"""', i)) {
      inMultiBasic = true
      cur += '"""'
      i += 2
    } else if (inner.startsWith("'''", i)) {
      inMultiLiteral = true
      cur += "'''"
      i += 2
    } else if (ch === '"') {
      inBasic = true
      cur += ch
    } else if (ch === "'") {
      inLiteral = true
      cur += ch
    } else if (ch === '[') {
      depthBracket++
      cur += ch
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1)
      cur += ch
    } else if (ch === '{') {
      depthBrace++
      cur += ch
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1)
      cur += ch
    } else if (ch === ',' && depthBracket === 0 && depthBrace === 0) {
      if (cur.trim()) items.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) items.push(cur.trim())
  return items
}

function findTopLevelEquals(item) {
  let inBasic = false
  let inLiteral = false
  for (let i = 0; i < item.length; i++) {
    const ch = item[i]
    if (inBasic) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') inBasic = false
      continue
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false
      continue
    }
    if (ch === '"') inBasic = true
    else if (ch === "'") inLiteral = true
    else if (ch === '=') return i
  }
  return -1
}

function parseTomlValue(raw, strict = false) {
  const s = String(raw ?? '').trim()
  if (!s) {
    if (strict) throw new Error('TOML 键缺少值')
    return ''
  }
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    let inner = s.slice(3, -3)
    if (inner.startsWith('\r\n')) inner = inner.slice(2)
    else if (inner.startsWith('\n')) inner = inner.slice(1)
    return unescapeBasicString(inner)
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    let inner = s.slice(3, -3)
    if (inner.startsWith('\r\n')) inner = inner.slice(2)
    else if (inner.startsWith('\n')) inner = inner.slice(1)
    return inner
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeBasicString(s.slice(1, -1))
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1)
  }
  if (s === 'true') return true
  if (s === 'false') return false
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitTopLevelItems(inner).map(item => parseTomlValue(item, strict))
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {}
    const inner = s.slice(1, -1).trim()
    if (!inner) return obj
    for (const entry of splitTopLevelItems(inner)) {
      const eqIdx = findTopLevelEquals(entry)
      if (eqIdx < 0) {
        if (strict) throw new Error(`TOML 内联表项语法无效: ${entry}`)
        continue
      }
      const keySegs = parseTomlDottedPath(entry.slice(0, eqIdx))
      const val = parseTomlValue(entry.slice(eqIdx + 1), strict)
      assignNestedKey(obj, keySegs, val)
    }
    return obj
  }
  const numCandidate = s.replace(/_/g, '')
  if (/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(numCandidate)) {
    const n = Number(numCandidate)
    if (Number.isFinite(n)) return n
  }
  if (strict && !/^\d{4}-\d{2}-\d{2}/.test(s)) {
    throw new Error(`TOML 值语法无效: ${s}`)
  }
  return s
}

function assignNestedKey(target, keySegs, val) {
  let cur = target
  for (let i = 0; i < keySegs.length - 1; i++) {
    const k = keySegs[i]
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      cur[k] = {}
    }
    cur = cur[k]
  }
  cur[keySegs[keySegs.length - 1]] = val
}

/**
 * 读取 TOML 根级与段落内的值（支持多行数组、多行字符串、内联表、带点引号表头与嵌套键）。
 * 除标准 `{ root, sections }` 外，在不可枚举属性 `sectionEntries` 上暴露精确分段数组供 MCP 解析。
 */
export function readSimpleToml(source, { strict = false } = {}) {
  const cleanSource = String(source || '').replace(/^\uFEFF/, '')
  const result = { root: {}, sections: {} }
  const sectionEntries = []
  const entryMap = new Map()
  const lines = cleanSource.split(/\r?\n/)
  let currentKey = null
  let inArrayTable = false
  let i = 0

  const ensureSection = segments => {
    const exactId = JSON.stringify(segments)
    if (!entryMap.has(exactId)) {
      const obj = {}
      const entry = { segments: [...segments], values: obj }
      entryMap.set(exactId, entry)
      sectionEntries.push(entry)
      const joined = segments.join('.')
      if (!result.sections[joined]) result.sections[joined] = obj
    }
    return entryMap.get(exactId).values
  }

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i++
      continue
    }
    const h = parseHeaderLine(line)
    if (h) {
      inArrayTable = h.isArrayTable
      currentKey = inArrayTable ? null : ensureSection(h.segments)
      i++
      continue
    }
    const assign = scanKeyAssignment(lines, i)
    if (!assign) {
      if (strict) {
        const { code } = stripLineComment(line)
        if (code.trim()) throw new Error(`TOML 第 ${i + 1} 行语法无效: ${code.trim()}`)
      }
      i++
      continue
    }
    if (assign.unclosed && strict) {
      throw new Error(`TOML 第 ${assign.startIdx + 1} 行存在未闭合的多行值或括号`)
    }
    const val = parseTomlValue(assign.rawValue, strict)
    if (!inArrayTable) {
      const target = currentKey || result.root
      assignNestedKey(target, assign.keySegs, val)
    }
    i = assign.endIdx + 1
  }

  Object.defineProperty(result, 'sectionEntries', {
    value: sectionEntries,
    enumerable: false,
    configurable: true,
  })
  return result
}
