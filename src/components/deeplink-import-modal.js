/**
 * DeepLink 安全确认导入弹窗（基于 `clawpanel://v1/import?...` 协议并静默兼容外部配置链接）
 *
 * 强制两段式安全流程：先调用 `switch_deeplink_parse` 脱敏预览全部字段，
 * 经用户明确点击「确认导入」后才调用 `switch_deeplink_apply` 写入数据库。
 */
import { api } from '../lib/tauri-api.js'
import { t } from '../lib/i18n.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { toast } from './toast.js'
import { enhanceSwSelects } from './sw-select.js'

let _activeDeeplinkClose = null

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderPreviewHtml(parsed) {
  if (!parsed) return ''
  const p = parsed.preview || {}
  const rows = Object.entries(p)
    .filter(([, v]) => v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `
      <div style="display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid var(--border-secondary);font-size:12.5px">
        <span style="color:var(--text-tertiary)">${esc(k)}</span>
        <span class="sw-mono" style="color:var(--text-primary);text-align:right;word-break:break-all">${esc(Array.isArray(v) ? v.join(', ') : String(v))}</span>
      </div>
    `)
    .join('')

  return `
    <div style="margin-top:12px;padding:12px 14px;border:1px solid var(--sw-border);border-radius:var(--radius-md);background:var(--sw-surface-subtle)">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
        <span class="sw-pill is-router sw-mono">${esc(parsed.scheme)}://</span>
        <span class="sw-pill is-ok">${esc(parsed.resource)}</span>
        <strong style="font-size:13px">${esc(parsed.summary)}</strong>
      </div>
      ${rows}
    </div>
  `
}

/**
 * 打开深链接导入弹窗，返回导入结果对象或 `null`（用户取消）
 */
export function showDeeplinkImportModal(initialUrl = '') {
  return new Promise(resolve => {
    // 重入打开前先关闭旧弹窗、解绑监听并 resolve 旧 Promise
    if (_activeDeeplinkClose) {
      try { _activeDeeplinkClose(null) } catch {}
    }

    const prev = document.getElementById('sw-deeplink-overlay')
    if (prev) prev.remove()

    let parsed = null
    let currentUrl = String(initialUrl || '').trim()
    let closed = false

    const overlay = document.createElement('div')
    overlay.id = 'sw-deeplink-overlay'
    overlay.className = 'modal-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.innerHTML = `
      <div class="modal" style="max-width:640px;width:min(640px,calc(100vw - 32px))" tabindex="-1">
        <div class="modal-title" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
          <span>${esc(t('sw.deeplinkModalTitle'))}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-dl-close aria-label="${esc(t('common.close'))}">✕</button>
        </div>
        <div class="modal-body">
          <p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 10px;line-height:1.55">
            ${esc(t('sw.deeplinkModalDesc'))}
          </p>
          <textarea class="sw-textarea" id="dl-url-input" style="min-height:84px"
            placeholder="clawpanel://v1/import?resource=provider&name=MyAPI&endpoint=https://api.example.com/v1&apiKey=sk-...">${esc(currentUrl)}</textarea>
          <div style="display:flex;justify-content:flex-end;margin-top:8px">
            <button type="button" class="btn btn-secondary btn-sm" id="dl-btn-parse">${esc(t('sw.deeplinkParseBtn'))}</button>
          </div>
          <div id="dl-preview-box"></div>
        </div>
        <div class="modal-actions" style="margin-top:16px">
          <button type="button" class="btn btn-secondary btn-sm" data-dl-close>${esc(t('common.cancel'))}</button>
          <button type="button" class="btn btn-primary btn-sm" id="dl-btn-apply" disabled>${esc(t('sw.deeplinkApplyBtn'))}</button>
        </div>
      </div>
    `

    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        close(null)
      }
    }

    const close = result => {
      if (closed) return
      closed = true
      if (_activeDeeplinkClose === close) _activeDeeplinkClose = null
      document.removeEventListener('keydown', onKeyDown)
      overlay.remove()
      resolve(result)
    }

    const doParse = async () => {
      const url = overlay.querySelector('#dl-url-input')?.value?.trim() || ''
      const box = overlay.querySelector('#dl-preview-box')
      const applyBtn = overlay.querySelector('#dl-btn-apply')
      if (!url) {
        parsed = null
        if (box) box.innerHTML = ''
        if (applyBtn) applyBtn.disabled = true
        return
      }
      try {
        parsed = await api.switchDeeplinkParse(url)
        currentUrl = url
        if (box) {
          box.innerHTML = renderPreviewHtml(parsed)
          enhanceSwSelects(overlay)
        }
        if (applyBtn) applyBtn.disabled = false
      } catch (err) {
        parsed = null
        if (applyBtn) applyBtn.disabled = true
        if (box) {
          box.innerHTML = `<div style="margin-top:10px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--error-muted);color:var(--error);font-size:12.5px">${esc(err?.message || String(err))}</div>`
        }
      }
    }

    overlay.addEventListener('click', async e => {
      if (e.target === overlay || e.target.closest('[data-dl-close]')) {
        close(null)
        return
      }
      const parseBtn = e.target.closest('#dl-btn-parse')
      if (parseBtn) {
        await withButtonLoading(parseBtn, () => doParse())
        return
      }
      const applyBtn = e.target.closest('#dl-btn-apply')
      if (applyBtn && parsed && currentUrl) {
        await withButtonLoading(applyBtn, async () => {
          try {
            const res = await api.switchDeeplinkApply(currentUrl)
            toast(t('sw.deeplinkImported', { summary: parsed.summary || '' }), 'success')
            close(res)
          } catch (err) {
            toast(err?.message || String(err), 'error')
          }
        })
      }
    })

    _activeDeeplinkClose = close
    document.addEventListener('keydown', onKeyDown)
    document.body.appendChild(overlay)
    enhanceSwSelects(overlay)
    overlay.querySelector('#dl-url-input')?.focus()
    if (currentUrl) withButtonLoading(overlay.querySelector('#dl-btn-parse'), () => doParse())
  })
}

export const openDeeplinkImportModal = showDeeplinkImportModal
