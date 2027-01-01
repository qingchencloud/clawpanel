/**
 * M4 云同步、AES-256-GCM 加密整包备份与远程 Headless 节点切换面板
 * 挂载至 `src/pages/settings.js`，支持桌面端与 Web 端统一多机管控。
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
import { showDeeplinkImportModal } from './deeplink-import-modal.js'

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
  let webdav = { url: '', username: '', passwordSaved: false, passwordMask: '', remotePath: 'clawpanel-switch-bundle.json', encryptPassphraseSaved: false, lastSyncAt: '' }
  let proxyCfg = { enabled: false, url: '', noProxy: 'localhost,127.0.0.1,::1' }
  let termInfo = { terminals: [], preferred: '' }

  const refresh = async () => {
    const [wdRes, pxRes, tmRes] = await Promise.all([
      api.switchWebdavConfigGet().catch(() => null),
      api.switchGetOutboundProxy().catch(() => null),
      api.switchListTerminals().catch(() => null),
    ])
    if (wdRes) webdav = wdRes
    if (pxRes) proxyCfg = pxRes
    if (tmRes) termInfo = tmRes
    renderInner()
  }

  const renderInner = () => {
    const nodes = listSwitchRemoteNodes()
    const active = getActiveSwitchNode()

    container.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:14px">
        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">全局出站代理与默认终端（路由 / 模型拉取 / 余额 / WebDAV / GitHub Skills 共用）</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                支持 HTTP / HTTPS 出站代理（如 Clash / V2Ray 本地端口 http://127.0.0.1:7890），并设置一键启动 CLI 的首选终端。
              </div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-px-save">保存网络与终端</button>
          </div>
          <div class="sw-form-grid" style="grid-template-columns:1.4fr 1.2fr 1fr">
            <div>
              <label class="sw-field-label">
                <input type="checkbox" id="px-enabled" ${proxyCfg.enabled ? 'checked' : ''} style="margin-right:6px">
                启用全局出站代理（HTTP / HTTPS）
              </label>
              <input class="sw-input sw-mono" id="px-url" value="${esc(proxyCfg.url || '')}" placeholder="http://127.0.0.1:7890">
            </div>
            <div>
              <label class="sw-field-label">绕过代理列表 (NO_PROXY)</label>
              <input class="sw-input sw-mono" id="px-noproxy" value="${esc(proxyCfg.noProxy || 'localhost,127.0.0.1,::1')}" placeholder="localhost,127.0.0.1,::1">
            </div>
            <div>
              <label class="sw-field-label">首选启动终端</label>
              <select class="sw-select" id="px-terminal">
                ${(termInfo.terminals || []).length
                  ? termInfo.terminals.map(t => `<option value="${esc(t.id)}" ${t.id === termInfo.preferred ? 'selected' : ''}>${esc(t.name)}</option>`).join('')
                  : '<option value="">未检测到桌面终端</option>'}
              </select>
            </div>
          </div>
        </div>

        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">远程 Headless 节点切换（多机统一管控）</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                当前控制目标：<strong>${esc(active.name)}</strong>${active.url ? `（<span class="sw-mono">${esc(active.url)}</span>）` : '（本机环境）'}
              </div>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="sw-sync-deeplink">深链接导入 (ccswitch://)</button>
          </div>

          <div class="sw-chip-row" style="margin-bottom:12px">
            <button type="button" class="sw-chip-toggle ${active.id === 'local' ? 'is-on' : ''}" data-node-select="local">
              <span>本机 (Local)</span>
            </button>
            ${nodes.map(n => `
              <span class="sw-chip-toggle ${active.id === n.id ? 'is-on' : ''}" style="padding-right:6px">
                <span data-node-select="${esc(n.id)}" style="cursor:pointer">${esc(n.name)}</span>
                <button type="button" style="border:none;background:none;color:var(--error);cursor:pointer;padding:0 2px" data-node-del="${esc(n.id)}">✕</button>
              </span>
            `).join('')}
          </div>

          <div class="sw-form-grid" style="grid-template-columns:1fr 1.6fr 1fr auto">
            <input class="sw-input" id="rn-name" placeholder="节点名称（如 腾讯云 Linux）">
            <input class="sw-input sw-mono" id="rn-url" placeholder="http://192.168.1.10:1420">
            <input class="sw-input sw-mono" type="password" id="rn-token" placeholder="访问令牌（可选）">
            <button type="button" class="btn btn-primary btn-sm" id="btn-rn-add">添加节点</button>
          </div>
        </div>

        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">WebDAV 双向云同步（坚果云 / Nextcloud / Alist / 群晖）</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                支持 AES-256-GCM 端到端加密同步；拉取前自动在本地备份防覆盖。${webdav.lastSyncAt ? `最近同步：${esc(webdav.lastSyncAt.replace('T', ' ').slice(0, 19))}` : ''}
              </div>
            </div>
            <div class="sw-head-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-wd-pull">从云端拉取</button>
              <button type="button" class="btn btn-primary btn-sm" id="btn-wd-push">推送至云端</button>
            </div>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">WebDAV 目录地址</label>
              <input class="sw-input sw-mono" id="wd-url" value="${esc(webdav.url)}" placeholder="https://dav.jianguoyun.com/dav/clawpanel">
            </div>
            <div>
              <label class="sw-field-label">远端文件名</label>
              <input class="sw-input sw-mono" id="wd-path" value="${esc(webdav.remotePath || 'clawpanel-switch-bundle.json')}">
            </div>
            <div>
              <label class="sw-field-label">用户名</label>
              <input class="sw-input" id="wd-user" value="${esc(webdav.username)}">
            </div>
            <div>
              <label class="sw-field-label">密码 / 应用专用密码</label>
              <input class="sw-input sw-mono" type="password" id="wd-pass" placeholder="${esc(webdav.passwordSaved ? `已保存 (${webdav.passwordMask})，留空保留` : '输入密码')}">
            </div>
            <div class="wide">
              <label class="sw-field-label">端到端加密口令（AES-256-GCM，推荐填写以安全同步 API Key）</label>
              <input class="sw-input sw-mono" type="password" id="wd-enc" placeholder="${esc(webdav.encryptPassphraseSaved ? '已设置加密口令，留空保留' : '留空则同步时自动剥离 API Key')}">
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:10px">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-wd-save">保存 WebDAV 配置</button>
          </div>
        </div>

        <div class="sw-panel">
          <div class="sw-panel-head">
            <div>
              <span class="sw-panel-title">整包加密导出与恢复（Desktop Rust ↔ Web Node 互通）</span>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
                包含全部渠道、应用绑定与偏好、MCP 矩阵、全局 Prompts、整流器与定价规则。
              </div>
            </div>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">备份加密 / 解密口令（留空导出时自动剥离密钥）</label>
              <input class="sw-input sw-mono" type="password" id="bk-pass" placeholder="可选加密口令">
            </div>
            <div style="display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn btn-primary btn-sm" id="btn-bk-export">导出备份包 (.json)</button>
              <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin:0">
                选择备份包导入
                <input type="file" id="bk-import-file" accept=".json,application/json" style="display:none">
              </label>
            </div>
          </div>
        </div>
      </div>
    `
  }

  container.addEventListener('click', async e => {
    if (e.target.closest('#btn-px-save')) {
      try {
        proxyCfg = await api.switchSaveOutboundProxy({
          enabled: Boolean(container.querySelector('#px-enabled')?.checked),
          url: container.querySelector('#px-url')?.value?.trim() || '',
          noProxy: container.querySelector('#px-noproxy')?.value?.trim() || 'localhost,127.0.0.1,::1',
        })
        const chosenTerm = container.querySelector('#px-terminal')?.value || ''
        if (chosenTerm) {
          termInfo.preferred = chosenTerm
        }
        toast('全局出站代理与终端配置已保存', 'success')
        renderInner()
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#sw-sync-deeplink')) {
      await showDeeplinkImportModal()
      return
    }
    const selNode = e.target.closest('[data-node-select]')
    if (selNode) {
      setActiveSwitchNode(selNode.dataset.nodeSelect)
      toast(`已切换至节点：${getActiveSwitchNode().name}`, 'success')
      await refresh()
      return
    }
    const delNode = e.target.closest('[data-node-del]')
    if (delNode) {
      deleteSwitchRemoteNode(delNode.dataset.nodeDel)
      toast('已移除远程节点', 'success')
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
        toast('远程节点已添加', 'success')
        renderInner()
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-wd-save')) {
      try {
        webdav = await api.switchWebdavConfigSave({
          url: container.querySelector('#wd-url')?.value?.trim() || '',
          remotePath: container.querySelector('#wd-path')?.value?.trim() || 'clawpanel-switch-bundle.json',
          username: container.querySelector('#wd-user')?.value?.trim() || '',
          password: container.querySelector('#wd-pass')?.value || '__KEEP__',
          encryptPassphrase: container.querySelector('#wd-enc')?.value || '__KEEP__',
        })
        toast('WebDAV 配置已保存', 'success')
        renderInner()
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-wd-push')) {
      try {
        await api.switchWebdavPush()
        toast('已成功推送配置至 WebDAV 云端', 'success')
        await refresh()
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-wd-pull')) {
      if (!await showConfirm('从 WebDAV 拉取并合并配置？拉取前会自动保留一份本地备份。')) return
      try {
        const res = await api.switchWebdavPull()
        toast(`云端同步成功：渠道 ${res?.imported?.providers || 0}、MCP ${res?.imported?.mcpServers || 0}、Prompts ${res?.imported?.promptPresets || 0}`, 'success')
        await refresh()
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-bk-export')) {
      const passphrase = container.querySelector('#bk-pass')?.value || ''
      try {
        const res = await api.switchBundleExport({ passphrase, includeSecrets: false })
        const name = `clawpanel-switch-backup-${new Date().toISOString().slice(0, 10)}.json`
        downloadJsonFile(name, res.bundleText)
        toast(passphrase ? '已导出 AES-256-GCM 加密备份包' : '已导出脱敏备份包（不含明文 Key）', 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })

  container.addEventListener('change', async e => {
    if (e.target.id === 'bk-import-file' && e.target.files?.[0]) {
      const file = e.target.files[0]
      e.target.value = ''
      const passphrase = container.querySelector('#bk-pass')?.value || ''
      try {
        const bundleText = await file.text()
        const res = await api.switchBundleImport({ bundleText, passphrase })
        toast(`导入完成：渠道 ${res?.imported?.providers || 0}、MCP ${res?.imported?.mcpServers || 0}、Prompts ${res?.imported?.promptPresets || 0}`, 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })

  await refresh()
}
