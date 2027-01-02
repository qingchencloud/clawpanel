/**
 * 面板设置页面（2 栏 xtclaw 风格工作台：外观显示 / 通用与代理 / 多节点与同步 / 受管引擎高级 / 实验室）
 */
import { api, isTauriRuntime } from '../lib/tauri-api.js'
import { reloadCurrentRoute } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { enhanceSwSelects } from '../components/sw-select.js'
import { mountSwitchSyncPanel } from '../components/switch-sync-panel.js'
import { mountAppearancePanel } from '../components/appearance-panel.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { t, getLang, setLang, getAvailableLangs } from '../lib/i18n.js'
import { isMacPlatform } from '../lib/app-state.js'
import { renderSidebar } from '../components/sidebar.js'
import { getActiveEngineId } from '../lib/engine-manager.js'
import { icon } from '../lib/icons.js'

const VALID_SECTIONS = new Set(['appearance', 'general', 'sync', 'engines', 'labs'])

let _appearanceCleanup = null

function escapeHtml(str) {
  if (!str) return ''
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function getInitialSection() {
  try {
    const hash = window.location.hash || ''
    const qIdx = hash.indexOf('?')
    if (qIdx >= 0) {
      const params = new URLSearchParams(hash.slice(qIdx + 1))
      const sec = params.get('section')
      if (sec && VALID_SECTIONS.has(sec)) return sec
    }
  } catch {}
  return 'appearance'
}

const RAIL_ICONS = {
  appearance: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r="0.8" fill="currentColor"/><circle cx="17.5" cy="10.5" r="0.8" fill="currentColor"/><circle cx="8.5" cy="7.5" r="0.8" fill="currentColor"/><circle cx="6.5" cy="12.5" r="0.8" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/></svg>',
  general: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  sync: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
  engines: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  labs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3z"/><path d="M19 14l.8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8L19 14z"/></svg>',
}

function platformDefaultDockerEndpoint() {
  const isWin = navigator.platform?.startsWith('Win') || navigator.userAgent?.includes('Windows')
  return isWin ? '//./pipe/docker_engine' : '/var/run/docker.sock'
}

function effectiveDockerEndpoint(cfg) {
  return (cfg?.dockerEndpoint || '').trim() || platformDefaultDockerEndpoint()
}

function effectiveDockerImage(cfg) {
  return (cfg?.dockerDefaultImage || '').trim() || 'ghcr.io/qingchencloud/openclaw'
}

function openclawInstallationIdentity(installation) {
  const rawPath = String(installation?.path || '').trim()
  if (!rawPath) return ''
  const isWin = navigator.platform?.startsWith('Win') || navigator.userAgent?.includes('Windows')
  if (!isWin) return rawPath
  return rawPath
    .replace(/\//g, '\\')
    .replace(/\\openclaw(?:\.exe|\.ps1)?$/i, '\\openclaw.cmd')
    .toLowerCase()
}

function dedupeOpenclawInstallations(list = []) {
  const map = new Map()
  const preferCmd = inst => /openclaw\.cmd$/i.test(String(inst?.path || ''))
  for (const installation of Array.isArray(list) ? list : []) {
    const key = openclawInstallationIdentity(installation)
    if (!key) continue
    const existing = map.get(key)
    if (!existing || (!existing.active && installation.active) || (!preferCmd(existing) && preferCmd(installation))) {
      map.set(key, installation)
    }
  }
  return [...map.values()]
}

const REGISTRIES = [
  { label: () => t('settings.registryTaobao'), value: 'https://registry.npmmirror.com' },
  { label: () => t('settings.registryNpm'), value: 'https://registry.npmjs.org' },
  { label: () => t('settings.registryHuawei'), value: 'https://repo.huaweicloud.com/repository/npm/' },
]

export function cleanup() {
  if (_appearanceCleanup) {
    try { _appearanceCleanup() } catch {}
    _appearanceCleanup = null
  }
}

export async function render() {
  cleanup()

  const page = document.createElement('div')
  page.className = 'page settings-workbench-page'

  const isHermes = getActiveEngineId() === 'hermes'
  const initialSection = getInitialSection()

  const categories = [
    { id: 'appearance', label: t('settings.tabAppearance'), icon: RAIL_ICONS.appearance },
    { id: 'general', label: t('settings.tabGeneral'), icon: RAIL_ICONS.general },
    { id: 'sync', label: t('settings.tabSync'), icon: RAIL_ICONS.sync },
    { id: 'engines', label: t('settings.tabEngines'), icon: RAIL_ICONS.engines },
    { id: 'labs', label: t('settings.tabLabs'), icon: RAIL_ICONS.labs },
  ]

  page.innerHTML = `
    <div class="page-header">
      <h1 class="page-title">${escapeHtml(t('settings.title'))}</h1>
      <p class="page-desc">${escapeHtml(t('settings.desc'))}</p>
    </div>

    <div class="settings-workbench">
      <nav class="settings-nav-rail" aria-label="${escapeHtml(t('settings.title'))}">
        ${categories.map((cat) => `
          <button
            type="button"
            class="settings-nav-btn${cat.id === initialSection ? ' is-active' : ''}"
            data-settings-tab="${cat.id}"
            aria-current="${cat.id === initialSection ? 'page' : 'false'}"
          >
            ${cat.icon}
            <span>${escapeHtml(cat.label)}</span>
          </button>
        `).join('')}
      </nav>

      <div class="settings-pane-host">
        <!-- 1. 外观显示 -->
        <section class="settings-pane${initialSection === 'appearance' ? ' is-active' : ''}" data-settings-pane="appearance">
          <div class="settings-pane-head">
            <h2 class="settings-pane-title">${escapeHtml(t('settings.appearanceTitle'))}</h2>
            <p class="settings-pane-desc">${escapeHtml(t('settings.appearanceDesc'))}</p>
          </div>
          <div id="appearance-panel-mount"></div>
        </section>

        <!-- 2. 通用与代理 -->
        <section class="settings-pane${initialSection === 'general' ? ' is-active' : ''}" data-settings-pane="general">
          <div class="settings-pane-head">
            <h2 class="settings-pane-title">${escapeHtml(t('settings.tabGeneral'))}</h2>
            <p class="settings-pane-desc">${escapeHtml(t('settings.generalDesc'))}</p>
          </div>

          <div class="config-section" id="proxy-section">
            <div class="config-section-title">${t('settings.networkProxy')}</div>
            <div id="proxy-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>

          <div class="config-section" id="model-proxy-section">
            <div class="config-section-title">${t('settings.modelProxy')}</div>
            <div id="model-proxy-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>

          <div class="config-section" id="language-section">
            <div class="config-section-title">${t('settings.language')}</div>
            <div id="language-bar"></div>
          </div>

          ${isTauriRuntime() ? `<div class="config-section" id="autostart-section">
            <div class="config-section-title">${t('settings.autostart')}</div>
            <div id="autostart-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>
          <div class="config-section" id="lightweight-section">
            <div class="config-section-title">${t('sw.lightweightTitle')}</div>
            <div id="lightweight-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>` : ''}
        </section>

        <!-- 3. 多节点与同步 -->
        <section class="settings-pane${initialSection === 'sync' ? ' is-active' : ''}" data-settings-pane="sync">
          <div class="settings-pane-head">
            <h2 class="settings-pane-title">${escapeHtml(t('settings.syncBackupTitle'))}</h2>
            <p class="settings-pane-desc">${escapeHtml(t('settings.syncDesc'))}</p>
          </div>
          <div class="config-section" id="switch-sync-section">
            <div id="switch-sync-bar"><div class="stat-card loading-placeholder" style="height:64px"></div></div>
          </div>

          <div class="config-section" id="wsl-sync-section">
            <div class="config-section-title">${escapeHtml(t('sw.wslSectionTitle'))}</div>
            <div id="wsl-sync-bar"><div class="stat-card loading-placeholder" style="height:64px"></div></div>
          </div>
        </section>

        <!-- 4. 受管引擎高级 -->
        <section class="settings-pane${initialSection === 'engines' ? ' is-active' : ''}" data-settings-pane="engines" id="engine-advanced-section">
          <div class="settings-pane-head">
            <h2 class="settings-pane-title">${escapeHtml(t('settings.engineAdvancedTitle'))}</h2>
            <p class="settings-pane-desc">${escapeHtml(t('settings.engineAdvancedHint'))}</p>
          </div>

          ${isHermes ? '' : `<div class="config-section" id="registry-section">
            <div class="config-section-title">${t('settings.npmRegistry')}</div>
            <div id="registry-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>

          <div class="config-section" id="openclaw-dir-section">
            <div class="config-section-title">${t('settings.openclawDir')}</div>
            <div id="openclaw-dir-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>

          <div class="config-section" id="openclaw-search-section">
            <div class="config-section-title">${t('settings.openclawSearchPaths')}</div>
            <div id="openclaw-search-bar"><div class="stat-card loading-placeholder" style="height:96px"></div></div>
          </div>

          <div class="config-section" id="docker-defaults-section">
            <div class="config-section-title">${t('settings.dockerDefaults')}</div>
            <div id="docker-defaults-bar"><div class="stat-card loading-placeholder" style="height:84px"></div></div>
          </div>

          <div class="config-section" id="git-path-section">
            <div class="config-section-title">${t('settings.gitPath')}</div>
            <div id="git-path-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>

          <div class="config-section" id="cli-binding-section">
            <div class="config-section-title">${t('settings.openclawCli')}</div>
            <div id="cli-binding-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>

          <div class="config-section" id="portable-section">
            <div class="config-section-title">${t('settings.portableMode')}</div>
            <div id="portable-bar"><div class="stat-card loading-placeholder" style="height:64px"></div></div>
          </div>`}

          <div class="config-section" id="hermes-mirror-section">
            <div class="config-section-title">${t('settings.hermesMirror')}</div>
            <div id="hermes-mirror-bar"><div class="stat-card loading-placeholder" style="height:48px"></div></div>
          </div>
        </section>

        <!-- 5. 实验室 -->
        <section class="settings-pane${initialSection === 'labs' ? ' is-active' : ''}" data-settings-pane="labs">
          <div class="settings-pane-head">
            <h2 class="settings-pane-title">${escapeHtml(t('sw.labsSection'))}</h2>
            <p class="settings-pane-desc">${escapeHtml(t('settings.labsDesc'))}</p>
          </div>
          <div class="config-section" id="labs-section">
            <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div>
                <div style="font-weight:600;font-size:13.5px">${t('sw.labsMediaTitle')}</div>
                <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${t('sw.labsMediaDesc')}</div>
              </div>
              <a class="btn btn-secondary btn-sm" href="#/media">${t('sw.openLab')} →</a>
            </div>
          </div>

          <div class="config-section" id="cli-mcp-section">
            <div class="config-section-title">${escapeHtml(t('sw.cliMcpTitle'))}</div>
            <div id="cli-mcp-bar"><div class="stat-card loading-placeholder" style="height:64px"></div></div>
          </div>
        </section>
      </div>
    </div>
  `

  let enginesLoaded = false
  const ensureEnginesLoaded = () => {
    if (enginesLoaded) return
    enginesLoaded = true
    const container = page.querySelector('#engine-advanced-section')
    if (container) loadEngineAdvanced(page, container)
  }

  const switchTab = (tabId) => {
    if (!VALID_SECTIONS.has(tabId)) return
    page.querySelectorAll('[data-settings-tab]').forEach((btn) => {
      const active = btn.dataset.settingsTab === tabId
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-current', active ? 'page' : 'false')
    })
    page.querySelectorAll('[data-settings-pane]').forEach((pane) => {
      pane.classList.toggle('is-active', pane.dataset.settingsPane === tabId)
    })
    try {
      const targetHash = `#/settings?section=${tabId}`
      if (window.location.hash !== targetHash) {
        history.replaceState(null, '', targetHash)
      }
      const paletteBtn = document.getElementById('btn-appearance-shortcut')
      if (paletteBtn) paletteBtn.classList.toggle('is-active', tabId === 'appearance')
    } catch {}
    if (tabId === 'engines') ensureEnginesLoaded()
  }

  page.querySelector('.settings-nav-rail')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-settings-tab]')
    if (btn) switchTab(btn.dataset.settingsTab)
  })

  // 挂载 Figure 5 外观显示面板
  _appearanceCleanup = mountAppearancePanel(page.querySelector('#appearance-panel-mount'))

  bindEvents(page)
  loadAll(page)
  if (initialSection === 'engines') ensureEnginesLoaded()

  return page
}

async function loadAll(page) {
  const tasks = [
    loadProxyConfig(page),
    loadModelProxyConfig(page),
    mountSwitchSyncPanel(page.querySelector('#switch-sync-bar')),
    loadWslSyncSection(page),
    loadCliMcpSection(page),
  ]
  if (isTauriRuntime()) tasks.push(loadAutostart(page), loadLightweightMode(page))
  await Promise.all(tasks)
  loadLanguageSwitcher(page)
  enhanceSwSelects(page)
}

async function loadWslSyncSection(page, force = false) {
  const bar = page.querySelector('#wsl-sync-bar')
  if (!bar) return
  try {
    if (force) invalidate('switch_wsl_list_distros')
    const info = await api.switchWslListDistros()
    if (!page.isConnected) return
    if (!info?.supported) {
      bar.innerHTML = `
        <div class="sw-wsl-card">
          <div style="font-size:12.5px;color:var(--text-secondary)">
            ${escapeHtml(info?.reason || t('sw.wslUnsupported'))}
          </div>
        </div>
      `
      return
    }
    const distros = Array.isArray(info.distros) ? info.distros : []
    const defaultApps = ['claude-code', 'codex', 'gemini-cli', 'opencode', 'hermes']
    const defaultDistro = distros.find(d => d.isDefault)?.name || distros[0]?.name || ''

    bar.innerHTML = `
      <div class="sw-wsl-card">
        <div class="sw-wsl-row">
          <div style="min-width:190px;flex:1">
            <label class="sw-field-label" style="margin-bottom:4px">${escapeHtml(t('sw.wslDistroLabel'))}</label>
            <select class="sw-select" id="wsl-distro-select" ${distros.length ? '' : 'disabled'}>
              ${distros.length
                ? distros.map(d => `<option value="${escapeHtml(d.name)}" ${d.name === defaultDistro ? 'selected' : ''}>${escapeHtml(d.name)}${d.state ? ` (${escapeHtml(d.state)})` : ''}</option>`).join('')
                : `<option value="">${escapeHtml(t('sw.wslNoDistros'))}</option>`}
            </select>
          </div>
          <div style="display:flex;gap:8px;align-items:flex-end">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-wsl-refresh">${escapeHtml(t('sw.refreshBtn'))}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-wsl-plan" ${distros.length ? '' : 'disabled'}>${escapeHtml(t('sw.wslPlanBtn'))}</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-wsl-apply" ${distros.length ? '' : 'disabled'}>${escapeHtml(t('sw.wslApplyBtn'))}</button>
          </div>
        </div>
        <div class="sw-wsl-apps">
          ${defaultApps.map(id => `
            <label class="sw-wsl-app-chk">
              <input type="checkbox" data-wsl-app="${escapeHtml(id)}" checked>
              <span class="sw-mono">${escapeHtml(id)}</span>
            </label>
          `).join('')}
        </div>
        <div class="form-hint">${escapeHtml(t('sw.wslSafetyHint'))}</div>
        <div id="wsl-plan-preview"></div>
      </div>
    `
    enhanceSwSelects(bar)

    const getPayload = () => {
      const distro = bar.querySelector('#wsl-distro-select')?.value || ''
      const appIds = [...bar.querySelectorAll('[data-wsl-app]:checked')].map(el => el.dataset.wslApp).filter(Boolean)
      return { distro, appIds }
    }
    const renderPreview = (res) => {
      const box = bar.querySelector('#wsl-plan-preview')
      if (!box) return
      const files = Array.isArray(res?.files) ? res.files : []
      const warnings = Array.isArray(res?.warnings) ? res.warnings : []
      if (!files.length && !warnings.length) {
        box.innerHTML = `<div class="sw-wsl-empty">${escapeHtml(t('sw.wslNothingToSync'))}</div>`
        return
      }
      box.innerHTML = `
        ${warnings.length ? `<div class="sw-wsl-warn">${warnings.map(w => `<div>• ${escapeHtml(w)}</div>`).join('')}</div>` : ''}
        <div class="sw-wsl-diff-list">
          ${files.map(f => `
            <div class="sw-wsl-diff-item">
              <div class="sw-wsl-diff-head">
                <span class="sw-mono" style="font-size:11.5px;font-weight:600">${escapeHtml(f.appId)}</span>
                <span class="sw-pill ${f.changed ? 'is-router' : ''}">${escapeHtml(f.changed ? t('sw.wslChangedBadge') : t('sw.wslUnchangedBadge'))}</span>
                <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1" title="${escapeHtml(f.targetPath)}">${escapeHtml(f.targetPath)}</span>
              </div>
              ${f.diff ? `<pre class="sw-wsl-diff-pre">${escapeHtml(f.diff)}</pre>` : ''}
            </div>
          `).join('')}
        </div>
      `
    }

    bar.querySelector('#btn-wsl-refresh')?.addEventListener('click', () => loadWslSyncSection(page, true))
    bar.querySelector('#btn-wsl-plan')?.addEventListener('click', async (ev) => {
      const { distro, appIds } = getPayload()
      if (!distro) return
      await withButtonLoading(ev.currentTarget, async () => {
        try {
          const res = await api.switchWslPlanSync({ distro, appIds })
          renderPreview(res)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    })
    bar.querySelector('#btn-wsl-apply')?.addEventListener('click', async (ev) => {
      const { distro, appIds } = getPayload()
      if (!distro) return
      await withButtonLoading(ev.currentTarget, async () => {
        try {
          const res = await api.switchWslApplySync({ distro, appIds })
          renderPreview(res)
          toast(t('sw.wslAppliedToast', { count: res?.appliedCount || 0, distro }), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    })
  } catch (err) {
    bar.innerHTML = `<div class="sw-wsl-card" style="color:var(--text-tertiary)">${escapeHtml(err?.message || t('sw.wslUnsupported'))}</div>`
  }
}

async function loadCliMcpSection(page) {
  const bar = page.querySelector('#cli-mcp-bar')
  if (!bar) return
  try {
    const info = await api.switchCliIntegrationStatus()
    if (!page.isConnected) return
    const registeredSet = new Set(Array.isArray(info?.registeredApps) ? info.registeredApps : [])
    const targetApps = Array.isArray(info?.supportedApps) && info.supportedApps.length
      ? info.supportedApps
      : ['claude-code', 'codex', 'gemini-cli', 'antigravity', 'opencode']
    bar.innerHTML = `
      <div class="sw-wsl-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div>
            <div style="font-size:12.5px;font-weight:600">${escapeHtml(t('sw.cliMcpSubtitle'))}</div>
            <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px">${escapeHtml(info?.cliPath || 'scripts/clawpanel-cli.mjs')}</div>
          </div>
          <span class="sw-pill ${info?.cliExists ? 'is-ok' : 'is-warn'}">${escapeHtml(info?.cliExists ? t('sw.cliReadyBadge') : t('sw.cliMissingBadge'))}</span>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
          <input type="checkbox" id="cli-mcp-allow-writes" ${info?.cliAllowWrites ? 'checked' : ''}>
          <span>${escapeHtml(t('sw.cliAllowWritesToggle'))}</span>
        </label>
        <div class="sw-wsl-apps">
          ${targetApps.map(id => `
            <label class="sw-wsl-app-chk">
              <input type="checkbox" data-cli-mcp-app="${escapeHtml(id)}" ${(registeredSet.size ? registeredSet.has(id) : ['claude-code', 'codex', 'antigravity'].includes(id)) ? 'checked' : ''}>
              <span class="sw-mono">${escapeHtml(id)}</span>
            </label>
          `).join('')}
        </div>
        <pre class="sw-cli-snippet">${escapeHtml(info?.mcpConfigSnippet || '')}</pre>
        <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-cli-copy-snippet">${escapeHtml(t('sw.cliCopySnippetBtn'))}</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-cli-install-mcp">${escapeHtml(t('sw.cliInstallMcpBtn'))}</button>
        </div>
      </div>
    `

    bar.querySelector('#btn-cli-copy-snippet')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(info?.mcpConfigSnippet || '')
        toast(t('sw.drawerCopiedToast', { value: 'MCP Config' }), 'success')
      } catch {
        toast(t('sw.drawerCopyFailedToast'), 'error')
      }
    })
    bar.querySelector('#btn-cli-install-mcp')?.addEventListener('click', async (ev) => {
      const allowWrites = Boolean(bar.querySelector('#cli-mcp-allow-writes')?.checked)
      const appIds = [...bar.querySelectorAll('[data-cli-mcp-app]:checked')].map(el => el.dataset.cliMcpApp).filter(Boolean)
      await withButtonLoading(ev.currentTarget, async () => {
        try {
          await api.switchCliInstallIntegration({ appIds, allowWrites })
          toast(t('sw.cliInstalledToast', { count: appIds.length }), 'success')
          await loadCliMcpSection(page)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    })
  } catch (err) {
    bar.innerHTML = `<div class="sw-wsl-card" style="color:var(--text-tertiary)">${escapeHtml(err?.message || String(err))}</div>`
  }
}

async function loadEngineAdvanced(page, container) {
  const tasks = [loadHermesMirror(page)]
  if (getActiveEngineId() !== 'hermes') {
    tasks.push(
      loadOpenclawDir(page),
      loadOpenclawSearchPaths(page),
      loadDockerDefaults(page),
      loadGitPath(page),
      loadCliBinding(page),
      loadPortableMigration(page),
      loadRegistry(page),
    )
  }
  await Promise.all(tasks)
  enhanceSwSelects(container)
}

// ===== 统一网络代理（同时同步 clawpanel.json 与 switch.db outbound_proxy） =====

async function loadProxyConfig(page) {
  const bar = page.querySelector('#proxy-bar')
  if (!bar) return
  try {
    const [cfg, swProxy] = await Promise.all([
      api.readPanelConfig(),
      api.switchGetOutboundProxy().catch(() => null),
    ])
    const panelUrl = cfg?.networkProxy?.url || ''
    const proxyUrl = panelUrl || swProxy?.url || ''
    const enabled = Boolean(swProxy ? (swProxy.enabled && (swProxy.url || panelUrl)) : panelUrl)
    const noProxy = swProxy?.noProxy || 'localhost,127.0.0.1,::1'
    bar.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:8px">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:var(--font-size-sm);cursor:pointer">
          <input type="checkbox" data-name="proxy-enabled" ${enabled ? 'checked' : ''}>
          <span>${t('sw.proxyEnableSwitch')}</span>
        </label>
        <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
          <input class="form-input" data-name="proxy-url" placeholder="http://127.0.0.1:7897" value="${escapeHtml(proxyUrl)}" style="max-width:300px">
          <input class="form-input sw-mono" data-name="proxy-noproxy" placeholder="localhost,127.0.0.1,::1" value="${escapeHtml(noProxy)}" title="${escapeHtml(t('sw.proxyNoProxyLabel'))}" style="max-width:260px">
          <button class="btn btn-primary btn-sm" data-action="save-proxy">${t('common.save')}</button>
          <button class="btn btn-secondary btn-sm" data-action="test-proxy" ${proxyUrl ? '' : 'disabled'}>${t('settings.testProxy')}</button>
          <button class="btn btn-secondary btn-sm" data-action="clear-proxy" ${proxyUrl || enabled ? '' : 'disabled'}>${t('settings.clearProxy')}</button>
        </div>
      </div>
      <div id="proxy-test-result" style="margin-top:var(--space-xs);font-size:var(--font-size-xs);min-height:20px"></div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${t('sw.proxyUnifiedHint')}
      </div>
    `
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

// ===== 模型请求代理 =====

async function loadModelProxyConfig(page) {
  const bar = page.querySelector('#model-proxy-bar')
  if (!bar) return
  try {
    const cfg = await api.readPanelConfig()
    const proxyUrl = cfg?.networkProxy?.url || ''
    const modelProxy = !!cfg?.networkProxy?.proxyModelRequests
    const hasProxy = !!proxyUrl

    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:6px;font-size:var(--font-size-sm);cursor:pointer">
          <input type="checkbox" data-name="model-proxy-toggle" ${modelProxy ? 'checked' : ''} ${hasProxy ? '' : 'disabled'}>
          ${t('settings.modelProxyToggle')}
        </label>
        <button class="btn btn-primary btn-sm" data-action="save-model-proxy">${t('common.save')}</button>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${hasProxy
          ? t('settings.modelProxyHint')
          : t('settings.modelProxyNoProxy')
        }
      </div>
    `
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

// ===== npm 源设置 =====

async function loadRegistry(page) {
  const bar = page.querySelector('#registry-bar')
  if (!bar) return
  try {
    const current = await api.getNpmRegistry()
    const isPreset = REGISTRIES.some(r => r.value === current)
    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
        <select class="sw-select" data-name="registry" style="max-width:320px">
          ${REGISTRIES.map(r => `<option value="${r.value}" ${r.value === current ? 'selected' : ''}>${typeof r.label === 'function' ? r.label() : r.label}</option>`).join('')}
          <option value="custom" ${!isPreset ? 'selected' : ''}>${t('settings.registryCustom')}</option>
        </select>
        <input class="form-input" data-name="custom-registry" placeholder="https://..." value="${isPreset ? '' : escapeHtml(current)}" style="max-width:320px;${isPreset ? 'display:none' : ''}">
        <button class="btn btn-primary btn-sm" data-action="save-registry">${t('common.save')}</button>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">${t('settings.registryHint')}</div>
    `
    const select = bar.querySelector('[data-name="registry"]')
    const customInput = bar.querySelector('[data-name="custom-registry"]')
    select.onchange = () => {
      customInput.style.display = select.value === 'custom' ? '' : 'none'
    }
    enhanceSwSelects(bar)
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

// ===== OpenClaw 安装路径 =====

async function loadOpenclawDir(page) {
  const bar = page.querySelector('#openclaw-dir-bar')
  if (!bar) return
  try {
    const info = await api.getOpenclawDir()
    const cfg = await api.readPanelConfig()
    const customValue = cfg?.openclawDir || ''
    const statusText = info.configExists
      ? `<span style="color:var(--success)">${t('settings.configExists')}</span>`
      : `<span style="color:var(--warning)">${t('settings.configMissing')}</span>`
    bar.innerHTML = `
      <div style="margin-bottom:var(--space-xs)">
        <span class="form-hint">${t('settings.currentPath')}:</span>
        <strong style="font-size:var(--font-size-sm)">${escapeHtml(info.path)}</strong>
        <span style="margin-left:var(--space-xs);font-size:var(--font-size-xs)">${statusText}</span>
        ${info.isCustom ? `<span class="clawhub-badge" style="margin-left:var(--space-xs);background:var(--accent-muted);color:var(--accent);font-size:var(--font-size-xs)">${t('settings.customBadge')}</span>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
        <input class="form-input" data-name="openclaw-dir" placeholder="${t('settings.dirPlaceholder')}" value="${escapeHtml(customValue)}" style="max-width:420px">
        <button class="btn btn-primary btn-sm" data-action="save-openclaw-dir">${t('common.save')}</button>
        ${info.isCustom ? `<button class="btn btn-secondary btn-sm" data-action="reset-openclaw-dir">${t('settings.resetDefault')}</button>` : ''}
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${t('settings.dirHint')}
      </div>
    `
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

async function handleSaveOpenclawDir(page) {
  const input = page.querySelector('[data-name="openclaw-dir"]')
  const value = (input?.value || '').trim()
  const cfg = await api.readPanelConfig()
  if (value) {
    cfg.openclawDir = value
  } else {
    delete cfg.openclawDir
  }
  await api.writePanelConfig(cfg)
  await loadOpenclawDir(page)
  await loadCliBinding(page)
  const savedMsg = value ? t('settings.customPathSaved') : t('settings.defaultRestored')
  const refreshed = await maybeRefreshGatewayServiceBinding()
  if (refreshed) {
    toast(savedMsg, 'success')
    return
  }
  await promptRestart(savedMsg)
}

async function handleResetOpenclawDir(page) {
  const cfg = await api.readPanelConfig()
  delete cfg.openclawDir
  await api.writePanelConfig(cfg)
  await loadOpenclawDir(page)
  await loadCliBinding(page)
  const refreshed = await maybeRefreshGatewayServiceBinding()
  if (refreshed) {
    toast(t('settings.defaultRestored'), 'success')
    return
  }
  await promptRestart(t('settings.defaultRestored'))
}

async function loadOpenclawSearchPaths(page) {
  const bar = page.querySelector('#openclaw-search-bar')
  if (!bar) return
  try {
    const cfg = await api.readPanelConfig()
    const value = Array.isArray(cfg?.openclawSearchPaths) ? cfg.openclawSearchPaths.join('\n') : ''
    bar.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:var(--space-sm)">
        <textarea class="form-input" data-name="openclaw-search-paths" rows="4" placeholder="${t('settings.searchPathsPlaceholder')}" style="max-width:680px;min-height:108px;resize:vertical">${escapeHtml(value)}</textarea>
        <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" data-action="save-openclaw-search-paths">${t('common.save')}</button>
        </div>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${t('settings.searchPathsHint')}
      </div>
    `
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

function parseOpenclawSearchPaths(raw) {
  const values = []
  const seen = new Set()
  for (const part of String(raw || '').split(/[\r\n;]+/)) {
    const value = part.trim()
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    values.push(value)
  }
  return values
}

async function handleSaveOpenclawSearchPaths(page) {
  const input = page.querySelector('[data-name="openclaw-search-paths"]')
  const paths = parseOpenclawSearchPaths(input?.value || '')
  const cfg = await api.readPanelConfig()
  if (paths.length > 0) {
    cfg.openclawSearchPaths = paths
  } else {
    delete cfg.openclawSearchPaths
  }
  await api.writePanelConfig(cfg)
  await loadOpenclawSearchPaths(page)
  await loadCliBinding(page)
  toast(paths.length > 0 ? t('settings.searchPathsSaved') : t('settings.searchPathsCleared'), 'success')
}

async function loadDockerDefaults(page) {
  const bar = page.querySelector('#docker-defaults-bar')
  if (!bar) return
  try {
    const cfg = await api.readPanelConfig()
    const endpoint = cfg?.dockerEndpoint || ''
    const image = cfg?.dockerDefaultImage || ''
    const currentEndpoint = effectiveDockerEndpoint(cfg)
    const currentImage = effectiveDockerImage(cfg)
    bar.innerHTML = `
      <div style="margin-bottom:var(--space-xs);display:flex;flex-direction:column;gap:4px">
        <div><span class="form-hint">${t('settings.currentDefault')}:</span> <code style="font-size:var(--font-size-xs)">${escapeHtml(currentEndpoint)}</code></div>
        <div><span class="form-hint">${t('settings.dockerDefaultImage')}:</span> <code style="font-size:var(--font-size-xs)">${escapeHtml(currentImage)}</code></div>
      </div>
      <div style="display:flex;flex-direction:column;gap:var(--space-sm)">
        <input class="form-input" data-name="docker-endpoint" placeholder="${t('settings.dockerEndpointPlaceholder')}" value="${escapeHtml(endpoint)}" style="max-width:680px">
        <input class="form-input" data-name="docker-default-image" placeholder="${t('settings.dockerDefaultImagePlaceholder')}" value="${escapeHtml(image)}" style="max-width:680px">
        <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" data-action="save-docker-defaults">${t('common.save')}</button>
        </div>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${t('settings.dockerDefaultsHint')}
      </div>
    `
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

async function handleSaveDockerDefaults(page) {
  const endpointInput = page.querySelector('[data-name="docker-endpoint"]')
  const imageInput = page.querySelector('[data-name="docker-default-image"]')
  const endpoint = (endpointInput?.value || '').trim()
  const image = (imageInput?.value || '').trim()
  const cfg = await api.readPanelConfig()
  if (endpoint) cfg.dockerEndpoint = endpoint
  else delete cfg.dockerEndpoint
  if (image) cfg.dockerDefaultImage = image
  else delete cfg.dockerDefaultImage
  await api.writePanelConfig(cfg)
  await loadDockerDefaults(page)
  toast(t('settings.dockerDefaultsSaved'), 'success')
}

async function maybeRefreshGatewayServiceBinding() {
  if (!isMacPlatform()) return false

  const [versionInfo, dirInfo] = await Promise.all([
    api.getVersionInfo().catch(() => null),
    api.getOpenclawDir().catch(() => null),
  ])
  if (!versionInfo?.cli_path || dirInfo?.configExists === false) {
    return false
  }

  const shouldRefresh = await showConfirm(t('settings.gatewayServiceRefreshConfirm'))
  if (!shouldRefresh) return false

  toast(t('settings.gatewayServiceRefreshing'), 'info')
  try {
    const services = await api.getServicesStatus().catch(() => [])
    const gw = services?.find?.(s => s.label === 'ai.openclaw.gateway') || services?.[0] || null
    const shouldStartAgain = gw?.running === true && gw?.owned_by_current_instance !== false

    await api.uninstallGateway().catch(() => {})
    await api.installGateway()
    if (shouldStartAgain) {
      await api.startService('ai.openclaw.gateway')
    }

    toast(t('settings.gatewayServiceRefreshed'), 'success')
    return true
  } catch (e) {
    toast(`${t('settings.gatewayServiceRefreshFailed')}: ${e?.message || e}`, 'warning')
    return false
  }
}

async function promptRestart(msg) {
  if (!isTauriRuntime()) { toast(msg, 'success'); return }
  const ok = await showConfirm(`${msg}\n\n${t('settings.restartConfirm')}`)
  if (ok) {
    toast(t('settings.restarting'), 'info')
    try { await api.relaunchApp() } catch { toast(t('settings.restartFailed'), 'warning') }
  } else {
    toast(`${msg}, ${t('settings.effectNextLaunch')}`, 'success')
  }
}

// ===== 事件绑定 =====

function bindEvents(page) {
  page.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const action = btn.dataset.action
    const runAction = async () => {
      switch (action) {
        case 'save-proxy':
          await handleSaveProxy(page)
          break
        case 'test-proxy':
          await handleTestProxy(page)
          break
        case 'clear-proxy':
          await handleClearProxy(page)
          break
        case 'save-model-proxy':
          await handleSaveModelProxy(page)
          break
        case 'save-registry':
          await handleSaveRegistry(page)
          break
        case 'save-openclaw-dir':
          await handleSaveOpenclawDir(page)
          break
        case 'reset-openclaw-dir':
          await handleResetOpenclawDir(page)
          break
        case 'save-openclaw-search-paths':
          await handleSaveOpenclawSearchPaths(page)
          break
        case 'save-docker-defaults':
          await handleSaveDockerDefaults(page)
          break
        case 'save-git-path':
          await handleSaveGitPath(page)
          break
        case 'reset-git-path':
          await handleResetGitPath(page)
          break
        case 'save-hermes-mirror':
          await handleSaveHermesMirror(page)
          break
        case 'reset-hermes-mirror':
          await handleResetHermesMirror(page)
          break
        case 'scan-git-paths':
          await handleScanGitPaths(page)
          break
        case 'use-scanned-git':
          page.querySelector('[data-name="git-path"]').value = btn.dataset.gitPath || ''
          await handleSaveGitPath(page)
          break
        case 'bind-cli':
          await handleBindCli(page, btn.dataset.path)
          break
        case 'unbind-cli':
          await handleUnbindCli(page)
          break
        case 'migrate-portable':
          await handleMigrateToPortable(page)
          break
        case 'migrate-local':
          await handleMigrateToLocal(page)
          break
      }
    }
    const skipLoading = action === 'bind-cli' || action === 'migrate-portable' || action === 'migrate-local'
    if (skipLoading) {
      btn.disabled = true
      try {
        await runAction()
      } catch (err) {
        toast(err.toString(), 'error')
      } finally {
        btn.disabled = false
      }
      return
    }
    await withButtonLoading(btn, async () => {
      try {
        await runAction()
      } catch (err) {
        toast(err.toString(), 'error')
      }
    })
  })
}

function normalizeProxyUrl(value) {
  const url = String(value || '').trim()
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(t('settings.proxyUrlInvalid'))
  }
  return url
}

async function handleTestProxy(page) {
  const resultEl = page.querySelector('#proxy-test-result')
  if (resultEl) resultEl.innerHTML = `<span style="color:var(--text-tertiary)">${t('settings.testingProxy')}</span>`
  try {
    const r = await api.testProxy()
    if (resultEl) {
      resultEl.innerHTML = r.ok
        ? `<span style="color:var(--success)">✓ ${escapeHtml(t('settings.proxyOk', { status: r.status, ms: r.elapsed_ms, target: r.target }))}</span>`
        : `<span style="color:var(--warning)">⚠ ${escapeHtml(t('settings.proxyWarn', { status: r.status, ms: r.elapsed_ms }))}</span>`
    }
  } catch (e) {
    if (resultEl) resultEl.innerHTML = `<span style="color:var(--error)">✗ ${escapeHtml(String(e))}</span>`
  }
}

async function handleSaveProxy(page) {
  const enabledEl = page.querySelector('[data-name="proxy-enabled"]')
  const input = page.querySelector('[data-name="proxy-url"]')
  const noProxyEl = page.querySelector('[data-name="proxy-noproxy"]')
  const enabled = enabledEl ? Boolean(enabledEl.checked) : true
  const rawUrl = (input?.value || '').trim()
  const proxyUrl = rawUrl ? normalizeProxyUrl(rawUrl) : ''
  const noProxy = (noProxyEl?.value || '').trim() || 'localhost,127.0.0.1,::1'
  if (enabled && !proxyUrl) {
    toast(t('settings.proxyUrlEmpty'), 'error')
    return
  }
  const cfg = await api.readPanelConfig()
  if (enabled && proxyUrl) {
    if (!cfg.networkProxy || typeof cfg.networkProxy !== 'object') {
      cfg.networkProxy = {}
    }
    cfg.networkProxy.url = proxyUrl
  } else {
    delete cfg.networkProxy
  }
  await api.writePanelConfig(cfg)
  await api.switchSaveOutboundProxy({
    enabled: Boolean(enabled && proxyUrl),
    url: proxyUrl,
    noProxy,
  }).catch(() => {})
  toast(enabled && proxyUrl ? t('settings.proxySaved') : t('settings.proxyCleared'), 'success')
  await loadProxyConfig(page)
  await loadModelProxyConfig(page)
}

async function handleClearProxy(page) {
  const cfg = await api.readPanelConfig()
  delete cfg.networkProxy
  await api.writePanelConfig(cfg)
  await api.switchSaveOutboundProxy({
    enabled: false,
    url: '',
    noProxy: 'localhost,127.0.0.1,::1',
  }).catch(() => {})
  toast(t('settings.proxyCleared'), 'success')
  await loadProxyConfig(page)
  await loadModelProxyConfig(page)
}

async function handleSaveModelProxy(page) {
  const toggle = page.querySelector('[data-name="model-proxy-toggle"]')
  const checked = toggle?.checked || false
  const cfg = await api.readPanelConfig()
  if (!cfg.networkProxy || typeof cfg.networkProxy !== 'object') {
    cfg.networkProxy = {}
  }
  cfg.networkProxy.proxyModelRequests = checked
  await api.writePanelConfig(cfg)
  toast(checked ? t('settings.modelProxyOn') : t('settings.modelProxyOff'), 'success')
}

async function handleSaveRegistry(page) {
  const select = page.querySelector('[data-name="registry"]')
  const customInput = page.querySelector('[data-name="custom-registry"]')
  const registry = select.value === 'custom' ? customInput.value.trim() : select.value
  if (!registry) { toast(t('settings.registryEmpty'), 'error'); return }
  await api.setNpmRegistry(registry)
  toast(t('settings.registrySaved'), 'success')
}

// ===== Git 路径 =====

async function loadGitPath(page) {
  const bar = page.querySelector('#git-path-bar')
  if (!bar) return
  try {
    const gitInfo = await api.checkGit()
    const cfg = await api.readPanelConfig()
    const customValue = cfg?.gitPath || ''
    const invalidCustom = gitInfo.isCustom && !gitInfo.installed
    const notInstalledRaw = t('setup.notInstalled')
    const notInstalledLabel = notInstalledRaw && notInstalledRaw !== 'setup.notInstalled' ? notInstalledRaw : t('common.notInstalled')
    const statusText = gitInfo.installed
      ? `<span style="color:var(--success)">✓ ${escapeHtml(gitInfo.version || 'Git')}</span>`
      : invalidCustom
        ? `<span style="color:var(--error)">✗ ${escapeHtml(t('settings.gitPathInvalid'))}</span>`
        : `<span style="color:var(--error)">✗ Git ${escapeHtml(notInstalledLabel)}</span>`
    const pathText = gitInfo.path ? `<span style="font-size:var(--font-size-xs);opacity:0.7">${escapeHtml(gitInfo.path)}</span>` : ''
    const customBadge = gitInfo.isCustom ? `<span class="badge" style="margin-left:6px;font-size:10px">${t('settings.customBadge')}</span>` : ''
    bar.innerHTML = `
      <div class="stat-card" style="padding:16px">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
          ${statusText}${customBadge}
        </div>
        ${pathText ? `<div style="margin-bottom:10px">${pathText}</div>` : ''}
        <p style="font-size:var(--font-size-xs);color:var(--text-tertiary);margin-bottom:12px;line-height:1.5">${t('settings.gitPathHint')}</p>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input class="input" data-name="git-path" value="${escapeHtml(customValue)}" placeholder="${t('settings.gitPathPlaceholder')}" style="flex:1;min-width:200px">
          <button class="btn btn-primary btn-sm" data-action="save-git-path">${t('common.save')}</button>
          <button class="btn btn-secondary btn-sm" data-action="reset-git-path">${t('settings.resetDefault')}</button>
          <button class="btn btn-secondary btn-sm" data-action="scan-git-paths">${t('settings.gitScan')}</button>
        </div>
        <div id="git-scan-results"></div>
      </div>`
  } catch (e) {
    bar.innerHTML = `<div class="stat-card" style="padding:16px;color:var(--error)">${escapeHtml(String(e))}</div>`
  }
}

async function handleSaveGitPath(page) {
  const input = page.querySelector('[data-name="git-path"]')
  const value = (input?.value || '').trim()
  const cfg = await api.readPanelConfig()
  if (value) {
    cfg.gitPath = value
  } else {
    delete cfg.gitPath
  }
  await api.writePanelConfig(cfg)
  const gitInfo = await api.checkGit()
  if (value && gitInfo.isCustom && !gitInfo.installed) {
    toast(t('settings.gitPathInvalid'), 'error')
  } else {
    toast(value ? t('settings.gitPathSaved') : t('settings.gitPathCleared'), 'success')
  }
  await loadGitPath(page)
}

async function handleScanGitPaths(page) {
  const container = page.querySelector('#git-scan-results')
  if (!container) return
  container.innerHTML = `<div style="margin-top:10px;font-size:12px;color:var(--text-secondary)">${t('settings.gitScanning')}</div>`
  try {
    const results = await api.scanGitPaths()
    if (!results || results.length === 0) {
      container.innerHTML = `<div style="margin-top:10px;font-size:12px;color:var(--text-tertiary)">${t('settings.gitScanEmpty')}</div>`
      return
    }
    container.innerHTML = `<div style="margin-top:10px;display:flex;flex-direction:column;gap:6px">${results.map(r =>
      `<div style="display:flex;align-items:center;gap:8px;font-size:12px;padding:6px 8px;background:var(--bg-tertiary);border-radius:var(--radius-sm)">
        <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(r.path)}">${escapeHtml(r.path)}</span>
        <span style="color:var(--text-tertiary);flex-shrink:0">${escapeHtml(r.version || '')}</span>
        <span class="badge" style="font-size:10px;flex-shrink:0">${escapeHtml(r.source)}</span>
        <button class="btn btn-primary btn-sm" style="padding:2px 8px;font-size:11px" data-action="use-scanned-git" data-git-path="${escapeHtml(r.path)}">${t('settings.gitScanUse')}</button>
      </div>`
    ).join('')}</div>`
  } catch (e) {
    container.innerHTML = `<div style="margin-top:10px;font-size:12px;color:var(--error)">${escapeHtml(String(e))}</div>`
  }
}

async function handleResetGitPath(page) {
  const cfg = await api.readPanelConfig()
  delete cfg.gitPath
  await api.writePanelConfig(cfg)
  toast(t('settings.gitPathCleared'), 'success')
  await loadGitPath(page)
}

// ===== Hermes 安装镜像 =====

async function loadHermesMirror(page) {
  const bar = page.querySelector('#hermes-mirror-bar')
  if (!bar) return
  try {
    const cfg = await api.readPanelConfig()
    const value = cfg?.gitMirror || ''
    bar.innerHTML = `
      <div class="stat-card" style="padding:16px">
        <p style="font-size:var(--font-size-xs);color:var(--text-tertiary);margin-bottom:12px;line-height:1.5">${t('settings.hermesMirrorHint')}</p>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input class="input" data-name="hermes-mirror" value="${escapeHtml(value)}" placeholder="${t('settings.hermesMirrorPlaceholder')}" style="flex:1;min-width:240px">
          <button class="btn btn-primary btn-sm" data-action="save-hermes-mirror">${t('common.save')}</button>
          ${value ? `<button class="btn btn-secondary btn-sm" data-action="reset-hermes-mirror">${t('settings.resetDefault')}</button>` : ''}
        </div>
      </div>`
  } catch (e) {
    bar.innerHTML = `<div class="stat-card" style="padding:16px;color:var(--error)">${escapeHtml(String(e))}</div>`
  }
}

async function handleSaveHermesMirror(page) {
  const input = page.querySelector('[data-name="hermes-mirror"]')
  const value = (input?.value || '').trim()
  const cfg = await api.readPanelConfig()
  if (value) {
    cfg.gitMirror = value
  } else {
    delete cfg.gitMirror
  }
  await api.writePanelConfig(cfg)
  toast(value ? t('settings.hermesMirrorSaved') : t('settings.hermesMirrorCleared'), 'success')
  await loadHermesMirror(page)
}

async function handleResetHermesMirror(page) {
  const cfg = await api.readPanelConfig()
  delete cfg.gitMirror
  await api.writePanelConfig(cfg)
  toast(t('settings.hermesMirrorCleared'), 'success')
  await loadHermesMirror(page)
}

// ===== CLI 绑定 =====

async function loadCliBinding(page) {
  const bar = page.querySelector('#cli-binding-bar')
  if (!bar) return
  try {
    const version = await api.getVersionInfo()
    const cfg = await api.readPanelConfig()
    const boundPath = cfg?.openclawCliPath || ''
    const installations = dedupeOpenclawInstallations(version.all_installations || [])
    const currentPath = version.cli_path || ''

    const sourceLabel = (src) => ({
      portable: t('dashboard.cliSourcePortable'),
      standalone: t('dashboard.cliSourceStandalone'),
      'npm-zh': t('dashboard.cliSourceNpmZh'),
      'npm-official': t('dashboard.cliSourceNpmOfficial'),
      'npm-global': t('dashboard.cliSourceNpmGlobal'),
    })[src] || t('dashboard.cliSourceUnknown')

    let html = `<div class="form-hint" style="margin-bottom:var(--space-sm)">${t('settings.cliBindHint')}</div>`

    if (currentPath) {
      html += `<div style="margin-bottom:var(--space-sm);font-size:var(--font-size-sm)">
        <span style="color:var(--text-secondary)">${t('settings.cliCurrent')}:</span>
        <code style="font-size:var(--font-size-xs)">${escapeHtml(currentPath)}</code>
        ${boundPath ? `<span class="clawhub-badge" style="margin-left:var(--space-xs);background:var(--accent-muted);color:var(--accent);font-size:var(--font-size-xs)">${t('settings.cliBound')}</span>` : ''}
      </div>`
    }

    if (installations.length > 0) {
      html += '<div style="display:flex;flex-direction:column;gap:var(--space-xs)">'
      html += `<div style="display:flex;align-items:center;gap:var(--space-sm);padding:6px 10px;border-radius:var(--radius-sm);border:1px solid var(--border);${!boundPath ? 'background:var(--bg-active);border-color:var(--accent)' : ''}">
        <span style="flex:1;font-size:var(--font-size-sm)">${t('settings.cliAutoDetect')}</span>
        ${boundPath ? '<button class="btn btn-secondary btn-xs" data-action="unbind-cli">' + t('common.reset') + '</button>' : '<span style="color:var(--success);font-size:var(--font-size-xs)">✓ ' + t('settings.cliActive') + '</span>'}
      </div>`
      for (const inst of installations) {
        const isBound = boundPath && inst.path === boundPath
        html += `<div style="display:flex;align-items:center;gap:var(--space-sm);padding:6px 10px;border-radius:var(--radius-sm);border:1px solid var(--border);${isBound ? 'background:var(--bg-active);border-color:var(--accent)' : ''}">
          <div style="flex:1;min-width:0">
            <div style="font-size:var(--font-size-xs);font-family:var(--font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(inst.path)}">${escapeHtml(inst.path)}</div>
            <div style="font-size:11px;color:var(--text-tertiary)">${escapeHtml(sourceLabel(inst.source))}${inst.version ? ' · v' + escapeHtml(inst.version) : ''}</div>
          </div>
          ${isBound ? '<span style="color:var(--success);font-size:var(--font-size-xs)">✓ ' + t('settings.cliBound') + '</span>' : `<button class="btn btn-secondary btn-xs" data-action="bind-cli" data-path="${escapeHtml(inst.path)}">${t('common.confirm')}</button>`}
        </div>`
      }
      html += '</div>'
    } else {
      html += `<div style="color:var(--text-tertiary);font-size:var(--font-size-sm)">${t('common.noData')}</div>`
    }

    bar.innerHTML = html
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

async function handleBindCli(page, path) {
  if (!path) return
  const ok = await showConfirm(t('settings.cliSwitchConfirm'))
  if (!ok) return
  const cfg = await api.readPanelConfig()
  cfg.openclawCliPath = path
  await api.writePanelConfig(cfg)
  toast(t('common.saveSuccess'), 'success')
  await loadCliBinding(page)
  await maybeRefreshGatewayServiceBinding()
}

async function handleUnbindCli(page) {
  const cfg = await api.readPanelConfig()
  delete cfg.openclawCliPath
  await api.writePanelConfig(cfg)
  toast(t('common.saveSuccess'), 'success')
  await loadCliBinding(page)
  await maybeRefreshGatewayServiceBinding()
}

// ===== 便携模式迁移 =====

function portableTargetPlaceholder() {
  const isWin = navigator.platform?.startsWith('Win') || navigator.userAgent?.includes('Windows')
  return isWin ? 'E:\\ClawPanelPortable' : '/Volumes/USB/ClawPanelPortable'
}

function renderPortableDirection(toPortable) {
  const node = (label, iconName, active) => `
    <span style="display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:var(--radius-md,8px);border:1px solid ${active ? 'color-mix(in srgb,var(--primary) 45%,var(--border-primary))' : 'var(--border-primary)'};background:${active ? 'color-mix(in srgb,var(--primary) 8%,var(--bg-primary))' : 'var(--bg-primary)'};font-size:var(--font-size-sm);font-weight:600;color:var(--text-primary)">
      ${icon(iconName, 14)} ${label}
    </span>`
  const arrow = `<span style="display:inline-flex;align-items:center;color:var(--primary)">
    <svg width="34" height="14" viewBox="0 0 34 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="2" y1="7" x2="28" y2="7"/><polyline points="23 2 28 7 23 12"/></svg>
  </span>`
  const host = node(t('settings.portableThisPc'), 'monitor', !toPortable)
  const usb = node(t('settings.portableUsb'), 'inbox', toPortable)
  return `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:10px 0 14px">
    ${toPortable ? host + arrow + usb : usb + arrow + host}
  </div>`
}

async function loadPortableMigration(page) {
  const bar = page.querySelector('#portable-bar')
  if (!bar) return
  if (!isTauriRuntime()) {
    bar.innerHTML = `<div style="color:var(--text-tertiary);font-size:var(--font-size-sm)">${t('settings.portableDesktopOnly')}</div>`
    return
  }
  try {
    const status = await api.getPortableStatus()
    const card = (inner) => `
      <div style="border:1px solid var(--border-primary);border-radius:var(--radius-md,10px);background:var(--bg-secondary);padding:14px 16px">${inner}</div>`

    if (status?.enabled) {
      bar.innerHTML = card(`
        <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
          <span style="width:8px;height:8px;border-radius:999px;background:var(--success);flex:0 0 auto"></span>
          <span style="font-weight:600;color:var(--text-primary)">${t('settings.portableAlreadyEnabled')}</span>
          <code style="font-size:var(--font-size-xs);color:var(--text-secondary)">${escapeHtml(status.root || '')}</code>
        </div>
        <div class="form-hint" style="margin-top:var(--space-xs)">${t('settings.portableEnabledHint')}</div>
        ${renderPortableDirection(false)}
        <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" data-action="migrate-local">${icon('download', 13)} ${t('settings.portableRestoreBtn')}</button>
          <span class="form-hint" style="margin:0">${t('settings.portableRestoreHint')}</span>
        </div>
        <div id="portable-restore-result" style="margin-top:var(--space-sm);display:none"></div>
      `)
      return
    }

    bar.innerHTML = card(`
      <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
        <span style="width:8px;height:8px;border-radius:999px;background:var(--text-tertiary);flex:0 0 auto"></span>
        <span style="font-weight:600;color:var(--text-primary)">${t('settings.portableStatusLocal')}</span>
      </div>
      ${renderPortableDirection(true)}
      <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
        <input class="form-input" data-name="portable-target-root" placeholder="${escapeHtml(portableTargetPlaceholder())}" style="max-width:420px;min-width:260px">
        <button class="btn btn-primary btn-sm" data-action="migrate-portable">${icon('upload', 13)} ${t('settings.portableMigrateBtn')}</button>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">${t('settings.portableModeHint')}</div>
      <div id="portable-migrate-result" style="margin-top:var(--space-sm);display:none"></div>
    `)
  } catch (e) {
    bar.innerHTML = `<div style="color:var(--error)">${t('common.loadFailed')}: ${escapeHtml(String(e))}</div>`
  }
}

function renderPortableMigrationResult(report) {
  const notes = []
  if (report?.appCopied && report?.portableAppPath) {
    notes.push(`${t('settings.portableMigrateAppCopied')}: <code>${escapeHtml(report.portableAppPath)}</code>`)
  }
  if (report?.copiedEngine) {
    notes.push(t('settings.portableMigrateEngineCopied'))
  }
  if (report?.needsOpenclawInstall) {
    notes.push(t('settings.portableMigrateNeedInstall'))
  }
  if (report?.copiedHermesHome) {
    notes.push(t('settings.portableMigrateHermesCopied'))
  }
  if (report?.needsHermesInstall) {
    notes.push(t('settings.portableMigrateNeedHermesInstall'))
  }
  return `
    <div style="padding:10px 12px;border:1px solid var(--border-primary);border-radius:var(--radius-sm);background:var(--bg-secondary);font-size:var(--font-size-sm);line-height:1.6">
      <div style="font-weight:600;color:var(--success);margin-bottom:4px">${t('settings.portableMigrateDone')}</div>
      <div>${t('settings.portableMigrateRoot')}: <code>${escapeHtml(report?.root || '')}</code></div>
      <div>${t('settings.portableMigrateConfig')}: <code>${escapeHtml(report?.panelConfigPath || '')}</code></div>
      <div>${t('settings.portableMigrateOpenclaw')}: <code>${escapeHtml(report?.openclawDir || '')}</code></div>
      <div>${t('settings.portableMigrateHermes')}: <code>${escapeHtml(report?.hermesHome || '')}</code></div>
      ${notes.length ? `<ul style="margin:6px 0 0 18px;padding:0">${notes.map(n => `<li>${n}</li>`).join('')}</ul>` : ''}
    </div>
  `
}

async function handleMigrateToLocal(page) {
  const resultEl = page.querySelector('#portable-restore-result')
  const ok = await showConfirm({
    message: t('settings.portableRestoreConfirm'),
    impact: [
      t('settings.portableRestoreImpactBackup'),
      t('settings.portableRestoreImpactEngines'),
      t('settings.portableRestoreImpactRestart'),
    ],
  })
  if (!ok) return
  const btn = page.querySelector('[data-action="migrate-local"]')
  const originalLabel = btn?.innerHTML
  if (btn) btn.innerHTML = t('settings.portableRestoring')
  if (resultEl) {
    resultEl.style.display = 'block'
    resultEl.innerHTML = `<div style="color:var(--text-tertiary);font-size:var(--font-size-sm)">${t('settings.portableRestoring')}</div>`
  }
  let report
  try {
    report = await api.migrateToLocal()
  } catch (e) {
    if (resultEl) {
      resultEl.innerHTML = `<div style="color:var(--error);font-size:var(--font-size-sm)">${escapeHtml(e?.message || String(e))}</div>`
    }
    throw e
  } finally {
    if (btn && originalLabel) btn.innerHTML = originalLabel
  }
  if (resultEl) {
    const backups = Array.isArray(report?.backups) ? report.backups : []
    resultEl.innerHTML = `
      <div style="padding:10px 12px;border:1px solid var(--border-primary);border-radius:var(--radius-sm);background:var(--bg-secondary);font-size:var(--font-size-sm);line-height:1.6">
        <div style="font-weight:600;color:var(--success);margin-bottom:4px">${t('settings.portableRestoreDone')}</div>
        <div>${t('settings.portableMigrateOpenclaw')}: <code>${escapeHtml(report?.openclawDir || '')}</code></div>
        <div>${t('settings.portableMigrateHermes')}: <code>${escapeHtml(report?.hermesHome || '')}</code></div>
        ${backups.length ? `<div style="margin-top:4px">${t('settings.portableRestoreBackups')}:</div><ul style="margin:2px 0 0 18px;padding:0">${backups.map(b => `<li><code style="font-size:var(--font-size-xs)">${escapeHtml(b)}</code></li>`).join('')}</ul>` : ''}
        <div style="margin-top:6px;color:var(--text-secondary)">${t('settings.portableRestoreNext')}</div>
      </div>
    `
  }
  toast(t('settings.portableRestoreDone'), 'success')
}

async function handleMigrateToPortable(page) {
  const input = page.querySelector('[data-name="portable-target-root"]')
  const resultEl = page.querySelector('#portable-migrate-result')
  const targetRoot = input?.value?.trim() || ''
  if (!targetRoot) {
    toast(t('settings.portableTargetRequired'), 'warning')
    return
  }
  const ok = await showConfirm(t('settings.portableMigrateConfirm'))
  if (!ok) return
  const btn = page.querySelector('[data-action="migrate-portable"]')
  const originalLabel = btn?.innerHTML
  if (btn) btn.innerHTML = t('settings.portableMigrating')
  if (resultEl) {
    resultEl.style.display = 'block'
    resultEl.innerHTML = `<div style="color:var(--text-tertiary);font-size:var(--font-size-sm)">${t('settings.portableMigrating')}</div>`
  }
  let report
  try {
    report = await api.migrateToPortable(targetRoot)
  } catch (e) {
    if (resultEl) {
      resultEl.innerHTML = `<div style="color:var(--error);font-size:var(--font-size-sm)">${escapeHtml(e?.message || String(e))}</div>`
    }
    throw e
  } finally {
    if (btn && originalLabel) btn.innerHTML = originalLabel
  }
  if (resultEl) {
    resultEl.innerHTML = renderPortableMigrationResult(report)
  }
  toast(t('settings.portableMigrateDone'), 'success')
}

// ===== 语言切换 =====

function loadLanguageSwitcher(page) {
  const bar = page.querySelector('#language-bar')
  if (!bar) return
  const langs = getAvailableLangs()
  const current = getLang()
  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap">
      <select class="sw-select" id="lang-select" style="max-width:200px">
        ${langs.map(l => `<option value="${l.code}" ${l.code === current ? 'selected' : ''}>${l.label}</option>`).join('')}
      </select>
    </div>
    <div class="form-hint" style="margin-top:var(--space-xs)">${t('settings.languageHint')}</div>
  `
  const select = bar.querySelector('#lang-select')
  select.onchange = async () => {
    await setLang(select.value)
    const sidebarEl = document.getElementById('sidebar')
    if (sidebarEl) renderSidebar(sidebarEl)
    reloadCurrentRoute()
  }
  enhanceSwSelects(bar)
}

// ===== 开机自启 =====

async function loadAutostart(page) {
  const bar = page.querySelector('#autostart-bar')
  if (!bar) return
  try {
    const { isEnabled, enable, disable } = await import('@tauri-apps/plugin-autostart')
    const enabled = await isEnabled()
    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:var(--space-sm)">
        <label style="display:flex;align-items:center;gap:6px;font-size:var(--font-size-sm);cursor:pointer">
          <input type="checkbox" id="autostart-toggle" ${enabled ? 'checked' : ''}>
          ${t('settings.autostartToggle')}
        </label>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${t('settings.autostartHint')}
      </div>
    `
    bar.querySelector('#autostart-toggle')?.addEventListener('change', async (e) => {
      try {
        if (e.target.checked) {
          await enable()
          toast(t('settings.autostartEnabled'), 'success')
        } else {
          await disable()
          toast(t('settings.autostartDisabled'), 'success')
        }
      } catch (err) {
        e.target.checked = !e.target.checked
        toast(t('settings.autostartFailed') + ': ' + err, 'error')
      }
    })
  } catch {
    bar.innerHTML = `<div style="color:var(--text-tertiary);font-size:var(--font-size-sm)">${t('settings.autostartUnavailable')}</div>`
  }
}

// ===== 桌面轻量模式 =====

async function loadLightweightMode(page) {
  const bar = page.querySelector('#lightweight-bar')
  if (!bar) return
  try {
    const res = await api.switchGetLightweightMode()
    const supported = res?.supported !== false
    const enabled = Boolean(res?.enabled)
    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:var(--space-sm)">
        <label style="display:flex;align-items:center;gap:6px;font-size:var(--font-size-sm);cursor:${supported ? 'pointer' : 'not-allowed'}">
          <input type="checkbox" id="lightweight-toggle" ${enabled ? 'checked' : ''} ${supported ? '' : 'disabled'}>
          <span>${t('sw.lightweightToggle')}</span>
        </label>
      </div>
      <div class="form-hint" style="margin-top:var(--space-xs)">
        ${supported ? t('sw.lightweightHint') : t('sw.lightweightUnsupported')}
      </div>
    `
    bar.querySelector('#lightweight-toggle')?.addEventListener('change', async (e) => {
      const next = Boolean(e.target.checked)
      try {
        const updated = await api.switchSetLightweightMode({ enabled: next })
        toast(updated?.enabled ? t('sw.lightweightEnabled') : t('sw.lightweightDisabled'), 'success')
      } catch (err) {
        e.target.checked = !next
        toast(err?.message || String(err), 'error')
      }
    })
  } catch {
    bar.innerHTML = `<div style="color:var(--text-tertiary);font-size:var(--font-size-sm)">${t('sw.lightweightUnsupported')}</div>`
  }
}
