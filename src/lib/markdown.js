/**
 * Markdown 渲染器 - 轻量级，支持代码高亮与安全清洗
 * 从 clawapp 移植，去掉 MEDIA 路径处理，并补齐全链路 XSS 防护
 */

const KEYWORDS = new Set([
  'const','let','var','function','return','if','else','for','while','do',
  'switch','case','break','continue','new','this','class','extends','import',
  'export','from','default','try','catch','finally','throw','async','await',
  'yield','of','in','typeof','instanceof','void','delete','true','false',
  'null','undefined','static','get','set','super','with','debugger',
  'def','print','self','elif','lambda','pass','raise','except','None','True','False',
  'fn','pub','mut','impl','struct','enum','match','use','mod','crate','trait',
  'int','string','bool','float','double','char','byte','long','short','unsigned',
  'package','main','fmt','go','chan','defer','select','type','interface','map','range',
])

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function unescapeBasicHtml(str) {
  return String(str ?? '')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&')
}

function highlightCode(code, _lang) {
  // 剥离内部哨兵控制字符，并用 \x04 暂存 &#39; 防止数字正则误拆实体 39
  const clean = String(code ?? '').replace(/[\x01-\x06]/g, '')
  const escaped = escapeHtml(clean).replace(/&#39;/g, '\x04')
  const S = '\x02', E = '\x03'
  const CLS = ['hl-number','hl-comment','hl-string','hl-type','hl-func','hl-keyword']
  return escaped
    .replace(/\b(\d+\.?\d*)\b/g, `${S}0${E}$1${S}c${E}`)
    .replace(/(\/\/.*$|#.*$)/gm, `${S}1${E}$1${S}c${E}`)
    .replace(/(\/\*[\s\S]*?\*\/)/g, `${S}1${E}$1${S}c${E}`)
    .replace(/(&quot;(?:[^&]|&(?!quot;))*?&quot;|\x04[^\x04\n]*\x04|`[^`]*`)/g,
      `${S}2${E}$1${S}c${E}`)
    .replace(/\b([A-Z][a-zA-Z0-9_]*)\b/g, (m, w) =>
      KEYWORDS.has(w) ? m : `${S}3${E}${w}${S}c${E}`)
    .replace(/\b(\w+)(?=\s*\()/g, (m, w) =>
      KEYWORDS.has(w) ? m : `${S}4${E}${w}${S}c${E}`)
    .replace(/\b(\w+)\b/g, (m, w) =>
      KEYWORDS.has(w) ? `${S}5${E}${w}${S}c${E}` : m)
    .replace(/\x02([0-5])\x03/g, (_, i) => `<span class="${CLS[+i]}">`)
    .replace(/\x02c\x03/g, '</span>')
    .replace(/\x04/g, '&#39;')
}

// 预加载 Tauri convertFileSrc
let _convertFileSrc = null
if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__) {
  import('@tauri-apps/api/core').then(m => { _convertFileSrc = m.convertFileSrc }).catch(() => {})
}

function sanitizeMarkdownUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed || /[\u0000-\u0020]/.test(trimmed)) return '#'
  if (/^mailto:/i.test(trimmed)) {
    return /^mailto:[^\s<>"']+$/i.test(trimmed) ? trimmed : '#'
  }
  try {
    const u = new URL(trimmed)
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href
    }
  } catch {}
  return '#'
}

/** 校验并解析图片地址：拒绝危险协议，本地绝对路径在 Tauri 中转换 */
function resolveImageSrc(src) {
  const clean = String(src || '').trim()
  if (!clean || /[\u0000-\u001f]/.test(clean)) return { ok: false, src: '' }
  if (/^(?:javascript|vbscript):/i.test(clean)) return { ok: false, src: '' }
  if (/^data:/i.test(clean)) {
    // 仅允许安全位图 Data URL，拒绝 data:text/html 与内联脚本 SVG
    if (/^data:image\/(?:png|jpe?g|gif|webp|bmp|ico|avif);/i.test(clean)) {
      return { ok: true, src: clean, remote: false }
    }
    return { ok: false, src: '' }
  }
  if (/^blob:/i.test(clean)) {
    return { ok: true, src: clean, remote: false }
  }
  if (/^https?:/i.test(clean)) {
    const safeUrl = sanitizeMarkdownUrl(clean)
    if (safeUrl === '#') return { ok: false, src: '' }
    return { ok: true, src: safeUrl, remote: true }
  }
  // Windows 绝对路径 (C:\... or C:/...)
  const isWinPath = /^[A-Za-z]:[\\/]/.test(clean)
  // Unix 绝对路径 (/Users/... /home/... /tmp/...)
  const isUnixPath = /^\/[^/]/.test(clean)
  if (isWinPath || isUnixPath) {
    if (_convertFileSrc) {
      try { return { ok: true, src: _convertFileSrc(clean), remote: false } } catch {}
    }
    return { ok: true, src: clean, remote: false }
  }
  return { ok: false, src: '' }
}

function copyCodeFromButton(btn) {
  const pre = btn?.closest?.('pre')
  const code = pre?.querySelector?.('code')
  if (!code) return
  const text = code.innerText ?? code.textContent ?? ''
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
  navigator.clipboard.writeText(text).then(() => {
    btn.textContent = '✓'
    setTimeout(() => { btn.textContent = 'Copy' }, 1500)
  }).catch(() => {
    btn.textContent = '✗'
    setTimeout(() => { btn.textContent = 'Copy' }, 1500)
  })
}

if (typeof window !== 'undefined') {
  window.__copyCode = copyCodeFromButton
}

// 使用全局捕获监听替代内联 onerror/onclick，彻底杜绝事件属性注入
if (typeof document !== 'undefined' && !globalThis.__clawpanelMdListenersBound) {
  globalThis.__clawpanelMdListenersBound = true
  document.addEventListener('error', e => {
    const img = e.target
    if (!img || img.tagName !== 'IMG' || !img.classList?.contains('msg-img')) return
    if (img.dataset?.imgErrorHandled === '1') return
    if (img.dataset) img.dataset.imgErrorHandled = '1'
    img.style.display = 'none'
    const span = document.createElement('span')
    span.style.cssText = 'color:var(--text-tertiary);font-size:12px'
    const rawSrc = img.dataset?.imgRaw || img.getAttribute('src') || ''
    span.textContent = `[图片无法加载: ${rawSrc}]`
    img.insertAdjacentElement('afterend', span)
  }, true)

  document.addEventListener('click', e => {
    const copyBtn = e.target?.closest?.('.code-copy-btn')
    if (copyBtn) copyCodeFromButton(copyBtn)
  })
}

export function renderMarkdown(text, options = {}) {
  if (!text) return ''
  const allowRemoteImages = options?.allowRemoteImages !== false
  const normalized = String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x01-\x06]/g, '')

  const preBlocks = []
  const inlineCodes = []
  const putPre = html => {
    const idx = preBlocks.length
    preBlocks.push(html)
    return `\x01SWPRE${idx}\x01`
  }
  const putInline = html => {
    const idx = inlineCodes.length
    inlineCodes.push(html)
    return `\x01SWCODE${idx}\x01`
  }

  const buildPreHtml = (rawLang, rawCode) => {
    const lang = String(rawLang || '').trim()
    const highlighted = highlightCode(String(rawCode || '').trimEnd(), lang)
    const langLabel = lang ? `<span class="code-lang">${escapeHtml(lang)}</span>` : ''
    return `<pre data-lang="${escapeHtml(lang)}">${langLabel}<button type="button" class="code-copy-btn">Copy</button><code>${highlighted}</code></pre>`
  }

  // 1. 先提取多行与单行代码块及行内代码，再对剩余正文全量转义，保证任意 < 绝不透传进 DOM
  let work = normalized
    .replace(/```([^\r\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => putPre(buildPreHtml(lang, code)))
    .replace(/```([^\r\n`]*)```/g, (_, body) => putPre(buildPreHtml('', body)))
    .replace(/`([^`\n]+)`/g, (_, code) => putInline(`<code>${escapeHtml(code)}</code>`))

  // 2. 全量 HTML 转义（包含 & < > " '），彻底阻断未加围栏或畸形标签注入
  work = escapeHtml(work)

  const lines = work.split('\n')
  const result = []
  let inList = false
  let listType = ''
  let inTable = false
  let tableRows = []
  const fmtOpts = { allowRemoteImages }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    // 代码块占位行不包进 <p>
    if (/^\s*\x01SWPRE\d+\x01\s*$/.test(line)) {
      if (inList) { result.push(`</${listType}>`); inList = false }
      if (inTable) { result.push(renderTable(tableRows, fmtOpts)); inTable = false; tableRows = [] }
      result.push(line.trim())
      continue
    }

    // 如果同一行混有正文和代码块占位符，拆分为独立段落与 <pre>
    if (line.includes('\x01SWPRE')) {
      if (inList) { result.push(`</${listType}>`); inList = false }
      if (inTable) { result.push(renderTable(tableRows, fmtOpts)); inTable = false; tableRows = [] }
      const parts = line.split(/(\x01SWPRE\d+\x01)/g)
      for (const part of parts) {
        if (!part || !part.trim()) continue
        if (/^\x01SWPRE\d+\x01$/.test(part)) result.push(part)
        else result.push(`<p>${inlineFormat(part.trim(), fmtOpts)}</p>`)
      }
      continue
    }

    const isTableRow = /^\s*\|.*\|\s*$/.test(line) || /^\s*[^\|]+\s*\|\s*[^\|]+/.test(line)
    if (inTable) {
      if (isTableRow && line.trim() !== '') {
        tableRows.push(line)
        continue
      } else {
        result.push(renderTable(tableRows, fmtOpts))
        inTable = false
        tableRows = []
      }
    }

    if (!inTable && isTableRow && i + 1 < lines.length) {
      const nextLine = lines[i + 1]
      if (/^\s*\|[\s\-:|]+\|\s*$/.test(nextLine) || /^\s*[\-:]+(\s*\|\s*[\-:]+)+\s*$/.test(nextLine)) {
        if (inList) { result.push(`</${listType}>`); inList = false }
        inTable = true
        tableRows.push(line)
        continue
      }
    }

    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/)
    if (headingMatch) {
      if (inList) { result.push(`</${listType}>`); inList = false }
      const level = headingMatch[1].length
      result.push(`<h${level}>${inlineFormat(headingMatch[2], fmtOpts)}</h${level}>`)
      continue
    }

    const ulMatch = line.match(/^[\s]*[-*]\s+(.+)$/)
    if (ulMatch) {
      if (!inList || listType !== 'ul') {
        if (inList) result.push(`</${listType}>`)
        result.push('<ul>'); inList = true; listType = 'ul'
      }
      result.push(`<li>${inlineFormat(ulMatch[1], fmtOpts)}</li>`)
      continue
    }

    const olMatch = line.match(/^[\s]*\d+\.\s+(.+)$/)
    if (olMatch) {
      if (!inList || listType !== 'ol') {
        if (inList) result.push(`</${listType}>`)
        result.push('<ol>'); inList = true; listType = 'ol'
      }
      result.push(`<li>${inlineFormat(olMatch[1], fmtOpts)}</li>`)
      continue
    }

    if (inList) { result.push(`</${listType}>`); inList = false }
    if (line.trim() === '') { result.push(''); continue }
    result.push(`<p>${inlineFormat(line, fmtOpts)}</p>`)
  }

  if (inList) result.push(`</${listType}>`)
  if (inTable && tableRows.length > 0) {
    result.push(renderTable(tableRows, fmtOpts))
  }

  let output = result.join('\n')
  // 还原行内代码与代码块（注意替换函数避免 $& / $1 特殊替换符）
  output = output.replace(/\x01SWCODE(\d+)\x01/g, (_, idx) => inlineCodes[Number(idx)] ?? '')
  output = output.replace(/\x01SWPRE(\d+)\x01/g, (_, idx) => preBlocks[Number(idx)] ?? '')
  return output
}

function renderTable(rows, opts) {
  if (!rows || rows.length < 2) return ''

  const table = ['<table>']
  let isHeaderRow = true
  let hasSeparator = false

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i].trim()
    if (!row) continue
    const isSeparator = /^\s*\|[\s\-:|]+\|\s*$/.test(row) || /^\s*[\-:]+(\s*\|\s*[\-:]+)+\s*$/.test(row)
    if (isSeparator) {
      hasSeparator = true
      continue
    }

    const cells = (row.startsWith('|') && row.endsWith('|') ? row.slice(1, -1).split('|') : row.split('|'))
      .map(cell => inlineFormat(cell.trim(), opts))
    if (cells.length === 0) continue

    const tag = isHeaderRow && !hasSeparator && i === 0 ? 'th' : 'td'
    table.push('  <tr>')
    cells.forEach(cell => { table.push(`    <${tag}>${cell}</${tag}>`) })
    table.push('  </tr>')

    if (hasSeparator && i === 0) isHeaderRow = false
  }

  table.push('</table>')
  return table.join('\n')
}

function applyEmphasis(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/__(.+?)__/g, '<strong>$1</strong>')
    // 避免 (?<!\w) 负向后查找：旧版 Safari / 部分 WebView 会报 invalid group specifier name
    .replace(/(^|[^A-Za-z0-9_])_(.+?)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>')
}

function inlineFormat(text, opts = {}) {
  const allowRemoteImages = opts.allowRemoteImages !== false
  const stashed = []
  const stashTag = html => {
    const idx = stashed.length
    stashed.push(html)
    return `\x01SWFMT${idx}\x01`
  }

  // 先处理图片和链接并暂存，防止 URL 里的 _ 或 * 被斜体/加粗正则破坏
  let formatted = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => {
    const cleanSrc = unescapeBasicHtml(src).trim()
    const safeAlt = escapeHtml(unescapeBasicHtml(alt))
    const resolved = resolveImageSrc(cleanSrc)
    if (!resolved.ok) {
      return stashTag(`<span class="msg-img-fallback" style="color:var(--text-tertiary);font-size:12px">[图片: ${safeAlt || escapeHtml(cleanSrc)}]</span>`)
    }
    if (resolved.remote && !allowRemoteImages) {
      return stashTag(`<a href="${escapeHtml(resolved.src)}" target="_blank" rel="noopener noreferrer" class="msg-remote-img-link">[外链图片: ${safeAlt || escapeHtml(resolved.src)}]</a>`)
    }
    return stashTag(`<img src="${escapeHtml(resolved.src)}" alt="${safeAlt}" data-img-raw="${escapeHtml(cleanSrc)}" class="msg-img" loading="lazy" />`)
  })

  formatted = formatted.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => {
    const safeUrl = sanitizeMarkdownUrl(unescapeBasicHtml(url))
    return stashTag(`<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${applyEmphasis(label)}</a>`)
  })

  formatted = applyEmphasis(formatted)
  return formatted.replace(/\x01SWFMT(\d+)\x01/g, (_, idx) => stashed[Number(idx)] ?? '')
}
