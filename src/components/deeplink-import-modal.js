/**
 * DeepLink 安全确认导入弹窗（兼容 `clawpanel://v1/import?...` 与 `ccswitch://v1/import?...`）
 *
 * 强制两段式安全流程：先调用 `switch_deeplink_parse` 脱敏预览全部字段，
 * 经用户明确点击「确认导入」后才调用 `switch_deeplink_apply` 写入数据库。
 */
import { api } from '../lib/tauri-api.js'
import { toast } from './toast.js'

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
    <div style="margin-top:12px;padding:12px 14px;border:1px solid var(--border-primary);border-radius:var(--radius-md);background:var(--bg-primary)">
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
    let parsed = null
    let currentUrl = String(initialUrl || '').trim()

    const overlay = document.createElement('div')
    overlay.className = 'modal-overlay'
    overlay.innerHTML = `
      <div class="modal-content" style="max-width:640px;width:92vw">
        <div class="modal-header" style="display:flex;justify-content:space-between;align-items:center">
          <h3 style="margin:0;font-size:15.5px">深链接一键导入（兼容 clawpanel:// 与 ccswitch://）</h3>
          <button type="button" class="btn btn-ghost btn-sm" data-dl-close>✕</button>
        </div>
        <div class="modal-body" style="padding:14px 18px">
          <p style="font-size:12.5px;color:var(--text-secondary);margin:0 0 10px">
            粘贴来自 New API / Sub2API 或好友分享的 <code>ccswitch://v1/import?...</code> / <code>clawpanel://v1/import?...</code> 链接。系统将先脱敏解析预览，经你确认后才会保存。
          </p>
          <textarea class="sw-textarea" id="dl-url-input" style="min-height:84px"
            placeholder="ccswitch://v1/import?resource=provider&name=MyAPI&endpoint=https://api.example.com/v1&apiKey=sk-...">${esc(currentUrl)}</textarea>
          <div style="display:flex;justify-content:flex-end;margin-top:8px">
            <button type="button" class="btn btn-secondary btn-sm" id="dl-btn-parse">解析并安全预览</button>
          </div>
          <div id="dl-preview-box"></div>
        </div>
        <div class="modal-footer" style="display:flex;justify-content:flex-end;gap:8px;padding:12px 18px;border-top:1px solid var(--border-primary)">
          <button type="button" class="btn btn-secondary btn-sm" data-dl-close>取消</button>
          <button type="button" class="btn btn-primary btn-sm" id="dl-btn-apply" disabled>确认导入</button>
        </div>
      </div>
    `

    const close = result => {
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
        if (box) box.innerHTML = renderPreviewHtml(parsed)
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
      if (e.target.closest('#dl-btn-parse')) {
        await doParse()
        return
      }
      if (e.target.closest('#dl-btn-apply') && parsed && currentUrl) {
        const btn = e.target.closest('#dl-btn-apply')
        btn.disabled = true
        try {
          const res = await api.switchDeeplinkApply(currentUrl)
          toast(`导入成功：${parsed.summary}`, 'success')
          close(res)
        } catch (err) {
          btn.disabled = false
          toast(err?.message || String(err), 'error')
        }
      }
    })

    document.body.appendChild(overlay)
    if (currentUrl) doParse()
  })
}
