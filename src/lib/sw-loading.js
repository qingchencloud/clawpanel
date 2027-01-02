/**
 * Switch Hub 通用异步按钮 / 芯片加载态辅助模块
 *
 * 零外部依赖：
 * - 自动锁定按钮最小宽度，切换加载动画时杜绝水平抖动；
 * - 写入 `data-sw-busy="1"` 与 `aria-busy="true"`，防止双击重入；
 * - 自动联动全局实时进度系统（顶部 2.5px 进度条 + 超过 600ms 或传入 progressTitle 时自动浮出右下角任务卡片）；
 * - 对包含 `<input type="file">` 的 `<label>` 按钮保护子控件不通过 `innerHTML` 销毁，仅安全插入/还原加载占位并禁用内部 input；
 * - 异步回调完成后仅在节点仍在 DOM 中时恢复原始 HTML / 禁用态，避免覆盖局部重绘。
 */
import { swProgress } from '../components/sw-progress-tray.js'

export const SW_SPINNER_SVG = '<svg class="sw-spinner" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="28" stroke-dashoffset="10"/></svg>'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 渲染内联 SVG 加载微标（用于列表占位、进度提示等非按钮场景） */
export function renderSpinner(size = 14) {
  const px = Number.isFinite(Number(size)) && Number(size) > 0 ? Math.round(Number(size)) : 14
  const svg = px === 14
    ? SW_SPINNER_SVG
    : SW_SPINNER_SVG.replace('<svg class="sw-spinner"', `<svg class="sw-spinner" style="width:${px}px;height:${px}px"`)
  return `<span class="sw-spinner-wrap" aria-hidden="true">${svg}</span>`
}

function startLinkedProgress(btn, labelText, opts) {
  if (opts?.silentProgress === true) return null
  try {
    const title = String(
      opts?.progressTitle
      || labelText
      || btn?.getAttribute?.('aria-label')
      || btn?.getAttribute?.('title')
      || ''
    ).trim()
    return swProgress.trackAction({
      title,
      detail: opts?.progressDetail || '',
      appId: opts?.appId || '',
      glyph: opts?.glyph || '',
      showImmediately: Boolean(opts?.showImmediately),
      delayMs: opts?.progressTitle ? 350 : 600,
      skipDock: opts?.skipDock === true || !title,
    })
  } catch {
    return null
  }
}

/**
 * 为按钮或芯片包装异步操作，自动展示加载动画并防重入，并联动全局顶部/悬浮进度系统
 * @param {HTMLElement|null|undefined} btn
 * @param {() => Promise<any>} fn
 * @param {{ loadingText?: string, compact?: boolean, progressTitle?: string, progressDetail?: string, appId?: string, glyph?: string, showImmediately?: boolean, skipDock?: boolean, silentProgress?: boolean }} [opts]
 */
export async function withButtonLoading(btn, fn, opts = {}) {
  if (!btn) {
    const tracker = startLinkedProgress(null, opts?.loadingText || '', opts)
    try {
      const res = await fn()
      tracker?.done?.()
      return res
    } catch (err) {
      tracker?.error?.(err)
      throw err
    }
  }
  if (btn.dataset?.swBusy === '1') return

  const hasFileInput = btn.tagName === 'LABEL' || Boolean(btn.querySelector?.('input[type="file"]'))
  const origHtml = btn.innerHTML
  const origDisabled = Boolean(btn.disabled)
  const origWidth = btn.style?.minWidth ?? ''
  const origAriaBusy = btn.getAttribute?.('aria-busy')
  const labelText = String(opts.loadingText || (btn.textContent || '').trim())

  const rectWidth = typeof btn.getBoundingClientRect === 'function'
    ? Math.ceil(btn.getBoundingClientRect().width)
    : 0
  if (rectWidth > 0 && btn.style) {
    btn.style.minWidth = `${rectWidth}px`
  }

  if (btn.dataset) btn.dataset.swBusy = '1'
  if ('disabled' in btn) btn.disabled = true
  btn.classList?.add('is-loading')
  btn.setAttribute?.('aria-busy', 'true')

  // 对包含 <input type="file"> 的 <label>，禁止 innerHTML 重建以免破坏文件选择子控件
  const fileLabelRestore = []
  let tempSpinnerNode = null
  const disabledInputs = []
  if (hasFileInput) {
    const inputs = typeof btn.querySelectorAll === 'function' ? [...btn.querySelectorAll('input')] : []
    for (const inp of inputs) {
      disabledInputs.push({ el: inp, prev: Boolean(inp.disabled) })
      inp.disabled = true
    }
    const labelSpan = btn.querySelector?.('[data-sw-btn-label]')
    if (labelSpan) {
      const prevSpanHtml = labelSpan.innerHTML
      labelSpan.innerHTML = opts.compact === true || !labelText
        ? SW_SPINNER_SVG
        : `<span class="sw-loading-inline" style="display:inline-flex;align-items:center;gap:6px">${SW_SPINNER_SVG}<span>${esc(labelText)}</span></span>`
      fileLabelRestore.push(() => { labelSpan.innerHTML = prevSpanHtml })
    } else if (typeof document !== 'undefined' && typeof btn.insertBefore === 'function' && btn.childNodes) {
      const nonInputNodes = [...btn.childNodes].filter(node => node.nodeName !== 'INPUT')
      for (const node of nonInputNodes) {
        if (node.nodeType === 1) {
          const prevDisplay = node.style?.display ?? ''
          if (node.style) node.style.display = 'none'
          fileLabelRestore.push(() => { if (node.style) node.style.display = prevDisplay })
        } else if (node.nodeType === 3) {
          const prevText = node.textContent
          node.textContent = ''
          fileLabelRestore.push(() => { node.textContent = prevText })
        }
      }
      tempSpinnerNode = document.createElement('span')
      tempSpinnerNode.className = 'sw-loading-inline'
      tempSpinnerNode.style.cssText = 'display:inline-flex;align-items:center;gap:6px'
      tempSpinnerNode.innerHTML = opts.compact === true || !labelText
        ? SW_SPINNER_SVG
        : `${SW_SPINNER_SVG}<span>${esc(labelText)}</span>`
      btn.insertBefore(tempSpinnerNode, btn.firstChild || null)
    }
  } else {
    btn.innerHTML = opts.compact === true || !labelText
      ? SW_SPINNER_SVG
      : `${SW_SPINNER_SVG}<span>${esc(labelText)}</span>`
  }

  const tracker = startLinkedProgress(btn, labelText, opts)

  try {
    const res = await fn()
    tracker?.done?.()
    return res
  } catch (err) {
    tracker?.error?.(err)
    throw err
  } finally {
    if (btn.isConnected !== false) {
      if (btn.dataset) delete btn.dataset.swBusy
      if ('disabled' in btn) btn.disabled = origDisabled
      btn.classList?.remove('is-loading')
      if (origAriaBusy === null || origAriaBusy === undefined) {
        btn.removeAttribute?.('aria-busy')
      } else {
        btn.setAttribute?.('aria-busy', origAriaBusy)
      }
      if (btn.style) btn.style.minWidth = origWidth
      if (hasFileInput) {
        if (tempSpinnerNode?.parentNode) tempSpinnerNode.remove()
        for (const restore of fileLabelRestore) restore()
        for (const item of disabledInputs) item.el.disabled = item.prev
      } else {
        btn.innerHTML = origHtml
      }
    }
  }
}
