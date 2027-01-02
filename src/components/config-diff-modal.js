/**
 * 配置写入前 Diff 预览与确认弹窗
 *
 * 在写入外部 CLI 配置文件（settings.json / config.toml / .env / openclaw.json 等）前，
 * 展示逐文件红绿行级变更并提示自动快照保护，让用户彻底放心。
 */
import { t } from '../lib/i18n.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { toast } from './toast.js'

let _activeDiffClose = null

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderDiffLines(diffText) {
  if (!diffText) {
    return `<span class="sw-diff-line is-meta">${esc(t('sw.diffNoChange'))}</span>`
  }
  return diffText.split('\n').map(line => {
    let cls = ''
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) cls = 'is-meta'
    else if (line.startsWith('+')) cls = 'is-add'
    else if (line.startsWith('-')) cls = 'is-del'
    return `<span class="sw-diff-line ${cls}">${esc(line)}</span>`
  }).join('')
}

/**
 * 打开 Diff 预览弹窗，返回 Promise<boolean>（true=确认写入，false=取消）
 * 若传入 `onConfirm`，则在点击确认按钮后展示加载动画并在完成后自动关闭弹窗。
 */
export function showConfigDiffModal(plan, { title = '', confirmLabel = '', onConfirm = null } = {}) {
  return new Promise(resolve => {
    // 重入打开前先强制清理旧弹窗的 keydown 监听并 resolve 旧 Promise，避免协程永久挂起
    if (_activeDiffClose) {
      try { _activeDiffClose(false, true) } catch {}
    }

    const old = document.getElementById('sw-diff-overlay')
    if (old) old.remove()

    const files = Array.isArray(plan?.files) ? plan.files : []
    const warnings = Array.isArray(plan?.warnings) ? plan.warnings : []

    const overlay = document.createElement('div')
    overlay.id = 'sw-diff-overlay'
    overlay.className = 'modal-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.innerHTML = `
      <div class="modal sw-diff-modal" tabindex="-1">
        <div class="modal-title" style="display:flex;align-items:center;justify-content:space-between;gap:10px">
          <span>${esc(title || t('sw.diffTitle'))}</span>
          <button type="button" class="btn btn-ghost btn-sm" id="sw-diff-close" aria-label="${esc(t('common.close'))}">✕</button>
        </div>
        <div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:12px">
          ${esc(t('sw.diffSafetyNotice'))}
        </div>
        ${warnings.length ? `
          <div style="padding:10px 12px;border-radius:8px;background:var(--warning-muted);color:var(--warning);font-size:12px;margin-bottom:12px;line-height:1.6">
            ${warnings.map(w => `<div>⚠ ${esc(w)}</div>`).join('')}
          </div>
        ` : ''}
        <div style="max-height:420px;overflow-y:auto">
          ${files.length ? files.map(file => `
            <div class="sw-diff-file">
              <div class="sw-diff-file-head">
                <span class="sw-mono" style="font-weight:600;color:var(--text-primary);word-break:break-all">${esc(file.path)}</span>
                <span class="sw-pill ${file.changed ? 'is-router' : ''}">${esc(file.summary || (file.changed ? t('sw.diffWillChange') : t('sw.diffUnchanged')))}</span>
              </div>
              <pre class="sw-diff-pre">${renderDiffLines(file.diff)}</pre>
            </div>
          `).join('') : `<div class="sw-empty">${esc(t('sw.diffNoFiles'))}</div>`}
        </div>
        <div class="modal-actions" style="margin-top:16px">
          <button type="button" class="btn btn-secondary btn-sm" id="sw-diff-cancel">${esc(t('common.cancel'))}</button>
          <button type="button" class="btn btn-primary btn-sm" id="sw-diff-confirm">${esc(confirmLabel || t('sw.diffConfirmWrite'))}</button>
        </div>
      </div>
    `

    const confirmBtn = overlay.querySelector('#sw-diff-confirm')
    const cancelBtn = overlay.querySelector('#sw-diff-cancel')
    const closeBtn = overlay.querySelector('#sw-diff-close')
    let confirming = false
    let settled = false

    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        finish(false)
      }
    }

    const finish = (ok, force = false) => {
      if (settled) return
      if (confirming && !force) return
      settled = true
      if (_activeDiffClose === finish) _activeDiffClose = null
      document.removeEventListener('keydown', onKeyDown)
      overlay.remove()
      resolve(ok)
    }

    _activeDiffClose = finish
    document.addEventListener('keydown', onKeyDown)
    document.body.appendChild(overlay)
    cancelBtn?.addEventListener('click', () => finish(false))
    closeBtn?.addEventListener('click', () => finish(false))
    confirmBtn?.addEventListener('click', async () => {
      if (typeof onConfirm !== 'function') {
        finish(true)
        return
      }
      if (confirming || settled) return
      confirming = true
      if (cancelBtn) cancelBtn.disabled = true
      if (closeBtn) closeBtn.disabled = true
      try {
        await withButtonLoading(confirmBtn, async () => {
          const ok = await onConfirm()
          if (ok !== false) {
            confirming = false
            finish(true)
          }
        })
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        confirming = false
        if (cancelBtn?.isConnected) cancelBtn.disabled = false
        if (closeBtn?.isConnected) closeBtn.disabled = false
      }
    })
    overlay.addEventListener('click', e => { if (e.target === overlay) finish(false) })
    confirmBtn?.focus()
  })
}
