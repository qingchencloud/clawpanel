/**
 * M4 云同步、AES-256-GCM 加密整包备份、首选终端持久化与远程 Headless 节点切换面板
 * 挂载至 `src/pages/settings.js`，支持桌面端与 Web 端统一多机管控。
 * （全局出站代理统一在 settings.js 顶部网络代理区配置并双向同步至 switch.db，此处不再重复展示代理表单）
 */
import {
  api,
  listSwitchRemoteNodes,
  getActiveSwitchNode,
  setActiveSwitchNode,
  saveSwitchRemoteNode,
  deleteSwitchRemoteNode,
} from '../lib/tauri-api.js'
import { toast } from './toast.js'
import { showConfirm } from './modal.js'
import { enhanceSwSelects } from './sw-select.js'
import { showDeeplinkImportModal } from './deeplink-import-modal.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function downloadJsonFile(filename, text) {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function mountSwitchSyncPanel(container) {
  if (!container) return
  let webdav = {
    url: '',
    username: '',
    passwordSaved: false,
    passwordMask: '',
    remotePath: 'clawpanel-switch-bundle.json',
    encryptPassphraseSaved: false,
    lastSyncAt: '',
  }
  let termInfo = { terminals: [], preferred: '' }

  const refresh = async () => {
    const [wdRes, tmRes] = await Promise.all([
      api.switchWebdavConfigGet().catch(() => null),
      api.switchListTerminals().catch(() => null),
    ])
    if (wdRes) webdav = wdRes
    if (tmRes) termInfo = tmRes
    renderInner()
  }

  const persistPreferredTerminal = async terminalId => {
    if (!terminalId) return
    const res = await api.switchSavePreferredTerminal({ terminalId })
    if (res?.terminals) termInfo = res
    else termInfo.preferred = terminalId
    const termName = termInfo.terminals?.find(x => x.id === terminalId)?.name || terminalId
    toast(t('sw.termSaved', { name: termName }), 'success')
  }

  const renderInner = () => {
    const nodes = listSwitchRemoteNodes()
    const active = getActiveSwitchNode()

    container.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">${esc(t('sw.termPanelTitle'))}</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                ${esc(t('sw.termPanelDesc'))}
                ${active.id !== 'local' ? `<span style="color:var(--warning);margin-left:6px">${esc(t('sw.termRemoteHint'))}</span>` : ''}
              </div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-px-save">${esc(t('sw.termSaveBtn'))}</button>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">${esc(t('sw.termPreferredLabel'))}</label>
              <select class="sw-select" id="px-terminal">
                ${(termInfo.terminals || []).length
                  ? termInfo.terminals.map(item => `<option value="${esc(item.id)}" ${item.id === termInfo.preferred ? 'selected' : ''}>${esc(item.name)}</option>`).join('')
                  : `<option value="">${esc(t('sw.termNotFound'))}</option>`}
              </select>
            </div>
          </div>
        </div>

        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">${esc(t('sw.nodesTitle'))}</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                ${esc(t('sw.nodesCurrentTarget', { name: active.name }))}${active.url ? `（<span class="sw-mono">${esc(active.url)}</span>）` : esc(t('sw.nodesLocalEnv'))}
              </div>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="sw-sync-deeplink">${esc(t('sw.deeplinkImport'))}</button>
          </div>

          <div class="sw-chip-row" style="margin-bottom:12px">
            <button type="button" class="sw-chip-toggle ${active.id === 'local' ? 'is-on' : ''}" data-node-select="local">
              <span>${esc(t('sw.nodesLocalLabel'))}</span>
            </button>
            ${nodes.map(n => `
              <span class="sw-chip-toggle ${active.id === n.id ? 'is-on' : ''}" style="padding-right:6px">
                <span data-node-select="${esc(n.id)}" style="cursor:pointer">${esc(n.name)}</span>
                <button type="button" style="border:none;background:none;color:var(--error);cursor:pointer;padding:0 2px" data-node-del="${esc(n.id)}">✕</button>
              </span>
            `).join('')}
          </div>

          <div class="sw-grid-node-add">
            <input class="sw-input" id="rn-name" placeholder="${esc(t('sw.nodesAddNamePh'))}">
            <input class="sw-input sw-mono" id="rn-url" placeholder="${esc(t('sw.nodesAddUrlPh'))}">
            <input class="sw-input sw-mono" type="password" id="rn-token" placeholder="${esc(t('sw.nodesAddTokenPh'))}">
            <button type="button" class="btn btn-primary btn-sm" id="btn-rn-add">${esc(t('sw.nodesAddBtn'))}</button>
          </div>
        </div>

        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">${esc(t('sw.webdavTitle'))}</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                ${esc(t('sw.webdavDesc'))}${webdav.lastSyncAt ? ` ${esc(t('sw.webdavLastSync', { time: webdav.lastSyncAt.replace('T', ' ').slice(0, 19) }))}` : ''}
              </div>
            </div>
            <div class="sw-head-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-wd-test">${esc(t('sw.webdavTestBtn'))}</button>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-wd-pull">${esc(t('sw.webdavPullBtn'))}</button>
              <button type="button" class="btn btn-primary btn-sm" id="btn-wd-push">${esc(t('sw.webdavPushBtn'))}</button>
            </div>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">${esc(t('sw.webdavUrlLabel'))}</label>
              <input class="sw-input sw-mono" id="wd-url" value="${esc(webdav.url)}" placeholder="https://dav.jianguoyun.com/dav/clawpanel">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.webdavPathLabel'))}</label>
              <input class="sw-input sw-mono" id="wd-path" value="${esc(webdav.remotePath || 'clawpanel-switch-bundle.json')}">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.webdavUserLabel'))}</label>
              <input class="sw-input" id="wd-user" value="${esc(webdav.username)}">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.webdavPassLabel'))}</label>
              <input class="sw-input sw-mono" type="password" id="wd-pass" placeholder="${esc(webdav.passwordSaved ? t('sw.webdavPassSavedPh', { mask: webdav.passwordMask }) : t('sw.webdavPassPh'))}">
              ${webdav.passwordSaved ? `
                <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text-secondary);margin-top:5px;cursor:pointer">
                  <input type="checkbox" id="wd-clear-pass">
                  <span>${esc(t('sw.webdavClearPass'))}</span>
                </label>
              ` : ''}
            </div>
            <div class="wide">
              <label class="sw-field-label">${esc(t('sw.webdavEncLabel'))}</label>
              <input class="sw-input sw-mono" type="password" id="wd-enc" placeholder="${esc(webdav.encryptPassphraseSaved ? t('sw.webdavEncSavedPh') : t('sw.webdavEncPh'))}">
              ${webdav.encryptPassphraseSaved ? `
                <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--text-secondary);margin-top:5px;cursor:pointer">
                  <input type="checkbox" id="wd-clear-enc">
                  <span>${esc(t('sw.webdavClearEnc'))}</span>
                </label>
              ` : ''}
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:10px">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-wd-save">${esc(t('sw.webdavSaveBtn'))}</button>
          </div>
        </div>

        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">${esc(t('sw.backupTitle'))}</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                ${esc(t('sw.backupDesc'))}
              </div>
            </div>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">${esc(t('sw.backupPassLabel'))}</label>
              <input class="sw-input sw-mono" type="password" id="bk-pass" placeholder="${esc(t('sw.backupPassPh'))}">
            </div>
            <div style="display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn btn-primary btn-sm" id="btn-bk-export">${esc(t('sw.backupExportBtn'))}</button>
              <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin:0">
                <span data-sw-btn-label>${esc(t('sw.backupImportBtn'))}</span>
                <input type="file" id="bk-import-file" accept=".json,application/json" style="display:none">
              </label>
            </div>
          </div>
        </div>
      </div>
    `
    enhanceSwSelects(container)
  }

  const readWebdavForm = () => {
    const clearPassword = Boolean(container.querySelector('#wd-clear-pass')?.checked)
    const clearEncryptPassphrase = Boolean(container.querySelector('#wd-clear-enc')?.checked)
    return {
      url: container.querySelector('#wd-url')?.value?.trim() || '',
      remotePath: container.querySelector('#wd-path')?.value?.trim() || 'clawpanel-switch-bundle.json',
      username: container.querySelector('#wd-user')?.value?.trim() || '',
      password: clearPassword ? '' : (container.querySelector('#wd-pass')?.value || '__KEEP__'),
      clearPassword,
      encryptPassphrase: clearEncryptPassphrase ? '' : (container.querySelector('#wd-enc')?.value || '__KEEP__'),
      clearEncryptPassphrase,
    }
  }

  container.addEventListener('change', async e => {
    if (e.target.id === 'px-terminal') {
      const chosenTerm = e.target.value || ''
      if (chosenTerm) {
        const trigger = container.querySelector('[data-sw-for="px-terminal"] .sw-cselect-trigger')
        await withButtonLoading(trigger, async () => {
          try {
            await persistPreferredTerminal(chosenTerm)
          } catch (err) {
            toast(err?.message || String(err), 'error')
          }
        })
      }
      return
    }
    if (e.target.id === 'bk-import-file' && e.target.files?.[0]) {
      const file = e.target.files[0]
      e.target.value = ''
      const importBtn = e.target.closest('label')
      const passphrase = container.querySelector('#bk-pass')?.value || ''
      await withButtonLoading(importBtn, async () => {
        try {
          const bundleText = await file.text()
          const res = await api.switchBundleImport({ bundleText, passphrase })
          toast(t('sw.backupImported', {
            providers: res?.imported?.providers || 0,
            mcp: res?.imported?.mcpServers || 0,
            prompts: res?.imported?.promptPresets || 0,
          }), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    }
  })

  container.addEventListener('click', async e => {
    const pxSaveBtn = e.target.closest('#btn-px-save')
    if (pxSaveBtn) {
      await withButtonLoading(pxSaveBtn, async () => {
        try {
          const chosenTerm = container.querySelector('#px-terminal')?.value || ''
          if (chosenTerm) {
            await persistPreferredTerminal(chosenTerm)
          } else {
            toast(t('sw.termNotFound'), 'warning')
          }
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    if (e.target.closest('#sw-sync-deeplink')) {
      await showDeeplinkImportModal()
      return
    }
    const selNode = e.target.closest('[data-node-select]')
    if (selNode) {
      const chip = selNode.closest('.sw-chip-toggle') || selNode
      const nodeId = selNode.dataset.nodeSelect
      await withButtonLoading(chip, async () => {
        setActiveSwitchNode(nodeId)
        toast(t('sw.nodesSwitched', { name: getActiveSwitchNode().name }), 'success')
        await refresh()
      }, { compact: true })
      return
    }
    const delNode = e.target.closest('[data-node-del]')
    if (delNode) {
      deleteSwitchRemoteNode(delNode.dataset.nodeDel)
      toast(t('sw.nodesRemoved'), 'success')
      renderInner()
      return
    }
    if (e.target.closest('#btn-rn-add')) {
      try {
        saveSwitchRemoteNode({
          name: container.querySelector('#rn-name')?.value,
          url: container.querySelector('#rn-url')?.value,
          token: container.querySelector('#rn-token')?.value,
        })
        toast(t('sw.nodesAdded'), 'success')
        renderInner()
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const wdTestBtn = e.target.closest('#btn-wd-test')
    if (wdTestBtn) {
      await withButtonLoading(wdTestBtn, async () => {
        try {
          const res = await api.switchTestWebdav({ config: readWebdavForm() })
          toast(res?.message || t('sw.webdavTestOk'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const wdSaveBtn = e.target.closest('#btn-wd-save')
    if (wdSaveBtn) {
      await withButtonLoading(wdSaveBtn, async () => {
        try {
          webdav = await api.switchWebdavConfigSave(readWebdavForm())
          toast(t('sw.webdavSaved'), 'success')
          renderInner()
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const wdPushBtn = e.target.closest('#btn-wd-push')
    if (wdPushBtn) {
      await withButtonLoading(wdPushBtn, async () => {
        try {
          // 推送前先自动保存当前 WebDAV 表单配置，防止填完表单直接点推送报错
          webdav = await api.switchWebdavConfigSave(readWebdavForm())
          await api.switchWebdavPush()
          toast(t('sw.webdavPushed'), 'success')
          await refresh()
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const wdPullBtn = e.target.closest('#btn-wd-pull')
    if (wdPullBtn) {
      if (!await showConfirm(t('sw.webdavPullConfirm'))) return
      await withButtonLoading(wdPullBtn, async () => {
        try {
          // 拉取前同样先落库表单中的地址与凭据
          webdav = await api.switchWebdavConfigSave(readWebdavForm())
          const res = await api.switchWebdavPull()
          toast(t('sw.webdavPulled', {
            providers: res?.imported?.providers || 0,
            mcp: res?.imported?.mcpServers || 0,
            prompts: res?.imported?.promptPresets || 0,
          }), 'success')
          await refresh()
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const bkExportBtn = e.target.closest('#btn-bk-export')
    if (bkExportBtn) {
      await withButtonLoading(bkExportBtn, async () => {
        const passphrase = container.querySelector('#bk-pass')?.value || ''
        try {
          const res = await api.switchBundleExport({ passphrase, includeSecrets: false })
          const name = `clawpanel-switch-backup-${new Date().toISOString().slice(0, 10)}.json`
          downloadJsonFile(name, res.bundleText)
          toast(passphrase ? t('sw.backupExportedEncrypted') : t('sw.backupExportedSanitized'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    }
  })

  await refresh()
}
