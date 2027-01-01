/**
 * 共享资产与配置快照回滚页（#/assets）
 *
 * M1 完整交付：外部 CLI 配置快照历史与字节级一键回滚 + 既有 MCP/Skills/Memory 快捷入口；
 * M2 在同一页面无缝补齐跨工具 MCP / Rules / Skills 勾选矩阵。
 */
import { api } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    tab: 'snapshots',
    appFilter: '',
    snapshots: [],
    mcpJson: null,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.assetsTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.assetsDesc'))}</p>
      </div>
      <div class="sw-tabs" role="tablist">
        <button type="button" class="sw-tab is-active" data-tab="snapshots">${esc(t('sw.tabSnapshots'))}</button>
        <button type="button" class="sw-tab" data-tab="mcp">${esc(t('sw.tabMcp'))}</button>
        <button type="button" class="sw-tab" data-tab="rules">${esc(t('sw.tabRulesSkills'))}</button>
      </div>
    </div>
    <div id="sw-assets-root">
      <div class="stat-card loading-placeholder" style="height:120px"></div>
    </div>
  `

  bindEvents(page, state)
  loadData(page, state)
  return page
}

async function loadData(page, state) {
  try {
    const [snaps, mcp] = await Promise.all([
      api.switchSnapshotsList(state.appFilter, 60),
      api.readMcpConfig().catch(() => ({})),
    ])
    state.snapshots = Array.isArray(snaps?.snapshots) ? snaps.snapshots : []
    state.mcpJson = mcp || {}
    renderBody(page, state)
  } catch (err) {
    const root = page.querySelector('#sw-assets-root')
    if (root) root.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
  }
}

function renderBody(page, state) {
  page.querySelectorAll('.sw-tab').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.tab === state.tab)
  })
  const root = page.querySelector('#sw-assets-root')
  if (!root) return

  if (state.tab === 'snapshots') {
    root.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap">
        <select class="sw-select" id="snap-app-filter" style="width:180px">
          <option value="">${esc(t('sw.filterAllApps'))}</option>
          ${['claude-code', 'codex', 'gemini-cli', 'openclaw', 'hermes', 'opencode', 'pi'].map(id => `
            <option value="${id}" ${state.appFilter === id ? 'selected' : ''}>${id}</option>
          `).join('')}
        </select>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-snap-refresh">${esc(t('common.refresh'))}</button>
      </div>
      ${state.snapshots.length ? `
        <div class="sw-table-wrap">
          <table class="sw-table">
            <thead>
              <tr>
                <th>${esc(t('sw.colTime'))}</th>
                <th>${esc(t('sw.colApp'))}</th>
                <th>目标文件</th>
                <th>原因 / 校验和</th>
                <th>${esc(t('sw.colAction'))}</th>
              </tr>
            </thead>
            <tbody>
              ${state.snapshots.map(s => `
                <tr>
                  <td class="sw-mono">${esc(String(s.createdAt || '').replace('T', ' ').slice(0, 19))}</td>
                  <td><span class="sw-pill">${esc(s.appId)}</span></td>
                  <td class="sw-mono" style="font-size:11.5px;word-break:break-all">${esc(s.filePath)}</td>
                  <td class="sw-mono" style="font-size:11.5px;color:var(--text-secondary)">
                    ${esc(s.reason || 'auto')} · ${esc(String(s.sha256Before || '').slice(0, 10))}
                  </td>
                  <td>
                    <button type="button" class="btn btn-secondary btn-sm" data-restore-snap="${esc(s.id)}" data-restore-file="${esc(s.filePath)}">
                      ${esc(t('sw.restoreSnapshot'))}
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : `<div class="sw-empty">${esc(t('sw.noSnapshots'))}</div>`}
    `
    return
  }

  if (state.tab === 'mcp') {
    const servers = state.mcpJson?.mcpServers || state.mcpJson || {}
    const entries = Object.entries(servers).filter(([, v]) => v && typeof v === 'object')
    root.innerHTML = `
      <div class="sw-panel">
        <div class="sw-panel-head">
          <span class="sw-panel-title">OpenClaw MCP 配置（${entries.length} 项）</span>
          <span class="sw-pill is-router">M2 将扩展至 Claude Code / Codex / Gemini 跨工具矩阵</span>
        </div>
        ${entries.length ? `
          <div class="sw-provider-grid">
            ${entries.map(([name, cfg]) => `
              <div class="sw-provider-card">
                <strong>${esc(name)}</strong>
                <div class="sw-provider-url">${esc(cfg.command || cfg.url || JSON.stringify(cfg).slice(0, 80))}</div>
              </div>
            `).join('')}
          </div>
        ` : `<div class="sw-empty">尚未配置 MCP 服务器。</div>`}
      </div>
    `
    return
  }

  root.innerHTML = `
    <div class="sw-app-grid">
      <div class="sw-panel">
        <div class="sw-panel-title">OpenClaw Skills 与记忆</div>
        <p style="font-size:12.5px;color:var(--text-secondary);margin:8px 0 14px">管理已安装的 SkillHub 技能与 SOUL.md / 长期记忆文件。</p>
        <div class="sw-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-go-asset="/skills">打开 OpenClaw Skills →</button>
          <button type="button" class="btn btn-ghost btn-sm" data-go-asset="/memory">打开记忆管理 →</button>
        </div>
      </div>
      <div class="sw-panel">
        <div class="sw-panel-title">Hermes Skills 与人格记忆</div>
        <p style="font-size:12.5px;color:var(--text-secondary);margin:8px 0 14px">管理 Hermes Agent 专属技能目录与 Notes / User Profile / Soul。</p>
        <div class="sw-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-go-asset="/h/skills">打开 Hermes Skills →</button>
          <button type="button" class="btn btn-ghost btn-sm" data-go-asset="/h/memory">打开 Hermes 记忆 →</button>
        </div>
      </div>
    </div>
  `
}

function bindEvents(page, state) {
  page.addEventListener('change', e => {
    if (e.target.id === 'snap-app-filter') {
      state.appFilter = e.target.value
      loadData(page, state)
    }
  })

  page.addEventListener('click', async e => {
    const tabBtn = e.target.closest('[data-tab]')
    if (tabBtn) {
      state.tab = tabBtn.dataset.tab
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-snap-refresh')) {
      loadData(page, state)
      return
    }
    const goBtn = e.target.closest('[data-go-asset]')
    if (goBtn) {
      navigate(goBtn.dataset.goAsset)
      return
    }
    const restoreBtn = e.target.closest('[data-restore-snap]')
    if (restoreBtn) {
      const id = restoreBtn.dataset.restoreSnap
      const file = restoreBtn.dataset.restoreFile
      const ok = await showConfirm(t('sw.restoreConfirm', { file }))
      if (!ok) return
      try {
        await api.switchSnapshotRestore(id)
        toast(t('sw.restoredOk'), 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })
}
