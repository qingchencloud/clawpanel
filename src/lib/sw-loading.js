/**
 * Switch Hub 通用异步按钮 / 芯片加载态辅助模块
 *
 * 零外部依赖：
 * - 自动锁定按钮最小宽度，切换加载动画时杜绝水平抖动；
 * - 写入 `data-sw-busy="1"` 与 `aria-busy="true"`，防止双击重入；
 * - 异步回调完成后仅在节点仍在 DOM 中时恢复原始 HTML / 禁用态，避免覆盖局部重绘。
 */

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

/**
 * 为按钮或芯片包装异步操作，自动展示加载动画并防重入
 * @param {HTMLElement|null|undefined} btn
 * @param {() => Promise<any>} fn
 * @param {{ loadingText?: string, compact?: boolean }} [opts]
 */
export async function withButtonLoading(btn, fn, opts = {}) {
  if (!btn) return await fn()
  if (btn.dataset?.swBusy === '1') return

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
  btn.innerHTML = opts.compact === true || !labelText
    ? SW_SPINNER_SVG
    : `${SW_SPINNER_SVG}<span>${esc(labelText)}</span>`

  try {
    return await fn()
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
      btn.innerHTML = origHtml
    }
  }
}
