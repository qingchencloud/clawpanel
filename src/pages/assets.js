/**
 * 跨工具统一共享资产中心（#/assets）
 *
 * 4 大核心标签页：
 * 1. MCP 矩阵（quote-aware args 分词、Diff + 快照写入、同步删除确认文案对齐）
 * 2. 全局 Prompts（以工具为核心的 App-First 工作台：选工具 -> 实时状态 -> 一键切换启用 -> 宽敞弹窗编辑）
 * 3. Skills 中心仓（FileReader 异步 base64 导入 ZIP、symlink/copy 模式选择、仓库描述预览与更新提示、IME 安全搜索）
 * 4. 配置快照与回滚（按应用过滤只增量拉取快照列表，字节级一键回滚）
 */
import { api, getActiveSwitchNode, setActiveSwitchNode } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { enhanceSwSelects } from '../components/sw-select.js'
import { showConfigDiffModal } from '../components/config-diff-modal.js'
import { withButtonLoading, renderSpinner } from '../lib/sw-loading.js'
import { renderAppIcon } from '../lib/switch-app-icons.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 支持引号与空格路径的 Shell 参数解析（保留 `"C:\Program Files\..."`） */
function splitShellArgs(raw) {
  const s = String(raw || '').trim()
  if (!s) return []
  const out = []
  let cur = ''
  let quote = ''
  let hasToken = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && (s[i + 1] === '"' || s[i + 1] === '\\')) {
        cur += s[++i]
      } else if (ch === quote) {
        quote = ''
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        out.push(cur)
        cur = ''
        hasToken = false
      }
      continue
    }
    cur += ch
    hasToken = true
  }
  if (hasToken || cur.length > 0) out.push(cur)
  return out
}

function formatShellArgs(args) {
  if (!Array.isArray(args)) return ''
  return args.map(arg => {
    const str = String(arg ?? '')
    return /[\s"']/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str
  }).join(' ')
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result || '')
      const comma = dataUrl.indexOf(',')
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : '')
    }
    reader.onerror = () => reject(reader.error || new Error('Failed to read ZIP file'))
    reader.readAsDataURL(file)
  })
}

function tr(k, fb, p) {
  const v = t(k, p)
  if (v && v !== k) return v
  let out = String(fb ?? '')
  if (p) {
    for (const [pk, pv] of Object.entries(p)) {
      out = out.replace(new RegExp(`\\{${pk}\\}`, 'g'), String(pv))
    }
  }
  return out
}

function renderRemoteNodeBar(activeNode) {
  if (!activeNode || activeNode.id === 'local') return ''
  return `
    <div class="sw-dirty-bar" id="sw-remote-node-bar">
      <span>${esc(t('sw.remoteNodeControlling', { name: activeNode.name, url: activeNode.url }))}</span>
      <button type="button" class="btn btn-secondary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button>
    </div>
  `
}

/** 若目标工具当前存在未纳管或非 UTF-8 手写提示词文件，写入前二次确认防误覆盖 */
async function confirmPromptOverwrite(appObjs) {
  const list = (Array.isArray(appObjs) ? appObjs : []).filter(a => a && ((a.exists && !a.matchedPresetId) || a.nonUtf8))
  if (!list.length) return true
  return showConfirm({
    title: tr('sw.promptsOverwriteConfirmTitle', '确认覆盖现有全局提示词文件？'),
    message: tr(
      'sw.promptsOverwriteConfirmMsg',
      '检测到「{app}」当前存在未受控的系统提示词文件：\n{path}\n继续应用将备份旧文件至快照并覆盖写入，是否确认？',
      {
        app: list.map(a => a.name).join('、'),
        path: list.map(a => a.promptFile).filter(Boolean).join('\n'),
      }
    ),
    variant: 'danger',
  })
}

let _activePromptModalClose = null
let disposeSwitchUpdatedSub = null

export function cleanup() {
  _activePromptModalClose?.(true)
  _activePromptModalClose = null
  disposeSwitchUpdatedSub?.()
  disposeSwitchUpdatedSub = null
}

/** 零依赖轻量 Markdown 实时预览（仅处理标题、列表、行内代码、加粗与段落，全部先做 HTML 转义防 XSS） */
function renderSimpleMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  let inList = false
  const fmtInline = text => esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) {
      if (inList) { out.push('</ul>'); inList = false }
      continue
    }
    if (line.startsWith('### ')) {
      if (inList) { out.push('</ul>'); inList = false }
      out.push(`<h3>${fmtInline(line.slice(4))}</h3>`)
    } else if (line.startsWith('## ')) {
      if (inList) { out.push('</ul>'); inList = false }
      out.push(`<h2>${fmtInline(line.slice(3))}</h2>`)
    } else if (line.startsWith('# ')) {
      if (inList) { out.push('</ul>'); inList = false }
      out.push(`<h1>${fmtInline(line.slice(2))}</h1>`)
    } else if (/^[-*]\s+/.test(line)) {
      if (!inList) { out.push('<ul>'); inList = true }
      out.push(`<li>${fmtInline(line.replace(/^[-*]\s+/, ''))}</li>`)
    } else {
      if (inList) { out.push('</ul>'); inList = false }
      out.push(`<p style="margin:4px 0">${fmtInline(line)}</p>`)
    }
  }
  if (inList) out.push('</ul>')
  return out.join('') || '<span style="color:var(--text-tertiary)">—</span>'
}

function parseKvLines(text) {
  const out = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=')
    if (idx <= 0) continue
    const k = trimmed.slice(0, idx).trim()
    const v = trimmed.slice(idx + 1).trim()
    if (k) out[k] = v
  }
  return out
}

function formatKvLines(obj) {
  if (!obj || typeof obj !== 'object') return ''
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n')
}

function canonicalPromptPath(filePath) {
  const s = String(filePath || '').trim().replace(/\\/g, '/')
  if (!s) return ''
  // Windows 盘符与 UNC 路径大小写不敏感
  return /^[a-zA-Z]:\/|^\/\//.test(s) ? s.toLowerCase() : s
}

function promptFileBasename(filePath) {
  const s = String(filePath || '').trim().replace(/\\/g, '/')
  const parts = s.split('/').filter(Boolean)
  return parts[parts.length - 1] || s
}

/** 提取纯文本 2 行摘要，便于用户在预设卡片上一眼识别规则内容 */
function extractPromptSnippet(md) {
  const cleaned = String(md || '')
    .replace(/\r\n/g, '\n')
    .replace(/^---[\s\S]*?---\n?/, '')
    .split('\n')
    .map(l => l.trim().replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '• '))
    .filter(Boolean)
    .join('\n')
  if (!cleaned) return '—'
  return cleaned.length > 220 ? `${cleaned.slice(0, 220)}…` : cleaned
}

async function copyTextToClipboard(text) {
  const value = String(text || '')
  if (!value) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // 降级到临时 textarea 复制
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = value
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

/** 按「已安装优先 -> 磁盘已有规则/已匹配预设 -> 未安装」排序支持全局 Prompt 的工具 */
function getOrderedPromptApps(state) {
  const hasAppsInfo = Array.isArray(state.apps) && state.apps.length > 0
  const installedSet = new Set(state.apps.filter(a => a.installed).map(a => a.id))
  const isInstalled = live => (hasAppsInfo ? installedSet.has(live.appId) : Boolean(live.exists))
  const isPrimary = live => isInstalled(live) || Boolean(live.exists) || Boolean(live.matchedPresetId)

  const tier = live => {
    if (isInstalled(live)) return 0
    if (live.exists || live.matchedPresetId) return 1
    return 2
  }

  const ordered = [...state.promptLiveApps].sort((a, b) => tier(a) - tier(b))
  const primary = ordered.filter(isPrimary)
  const uninstalled = ordered.filter(a => !isPrimary(a))
  return { ordered, primary, uninstalled, isInstalled }
}

/** 确保当前选中的 Prompt 工具始终有效：默认选中首个已安装且已有规则/预设的工具，否则首个已安装工具 */
function ensureSelectedPromptApp(state) {
  if (!state.promptLiveApps.length) {
    state.selectedPromptAppId = ''
    return null
  }
  const existing = state.promptLiveApps.find(a => a.appId === state.selectedPromptAppId)
  if (existing) return existing

  const { ordered, isInstalled } = getOrderedPromptApps(state)
  const picked =
    ordered.find(a => isInstalled(a) && (a.matchedPresetId || a.exists))
    || ordered.find(a => isInstalled(a))
    || ordered.find(a => a.matchedPresetId || a.exists)
    || ordered[0]
  state.selectedPromptAppId = picked?.appId || ''
  return picked || null
}

/** 找出与当前工具共用同一物理 Prompt 文件的兄弟工具（如 Codex CLI 与 ChatGPT Desktop） */
function getSiblingPromptApps(state, app) {
  const key = canonicalPromptPath(app?.promptFile)
  if (!key) return []
  return state.promptLiveApps.filter(a => a.appId !== app.appId && canonicalPromptPath(a.promptFile) === key)
}

export async function render() {
  cleanup()
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const initialTab = sessionStorage.getItem('clawpanel_assets_tab') || 'mcp'
  const initialPromptApp = sessionStorage.getItem('clawpanel_assets_prompt_app') || ''
  sessionStorage.removeItem('clawpanel_assets_tab')
  sessionStorage.removeItem('clawpanel_assets_prompt_app')

  const state = {
    loadSeq: 0,
    tab: ['mcp', 'prompts', 'skills', 'snapshots'].includes(initialTab) ? initialTab : 'mcp',
    apps: [],
    mcpServers: [],
    mcpApps: [],
    mcpTemplates: [],
    mcpDirty: false,
    editingMcp: null,
    mcpEditorShowAllApps: false,
    expandedMcpApps: new Set(),
    expandedSkillApps: new Set(),
    prompts: [],
    promptLiveApps: [],
    promptTemplates: [],
    selectedPromptAppId: initialPromptApp,
    showAllPromptApps: false,
    promptSyncPresetId: '',
    promptSyncTargets: new Set(),
    skillsCentralDir: '',
    skills: [],
    discoveredSkills: [],
    discoveredQuery: '',
    discoveredComposing: false,
    skillApps: [],
    skillTargetApps: null,
    skillShowAllTargets: false,
    skillRepos: [],
    repoBrowse: null,
    repoLoading: false,
    repoReqSeq: 0,
    showSkillInstall: false,
    skillInstallMode: 'github',
    skillDistributeMode: 'symlink',
    appFilter: '',
    snapshots: [],
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.assetsTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.assetsDesc'))}</p>
      </div>
      <div class="sw-tabs" role="tablist">
        <button type="button" class="sw-tab is-active" data-tab="mcp">${esc(t('sw.tabMcp'))}</button>
        <button type="button" class="sw-tab" data-tab="prompts">${esc(t('sw.tabPrompts'))}</button>
        <button type="button" class="sw-tab" data-tab="skills">${esc(t('sw.tabSkills'))}</button>
        <button type="button" class="sw-tab" data-tab="snapshots">${esc(t('sw.tabSnapshots'))}</button>
      </div>
    </div>
    <div id="sw-assets-root">
      <div class="stat-card loading-placeholder" style="height:140px"></div>
    </div>
  `

  const onSwitchUpdated = () => {
    if (page.isConnected) loadData(page, state)
  }
  window.addEventListener('clawpanel:switch-updated', onSwitchUpdated)
  disposeSwitchUpdatedSub = () => window.removeEventListener('clawpanel:switch-updated', onSwitchUpdated)
  bindEvents(page, state)
  loadData(page, state)
  return page
}

async function loadData(page, state) {
  const reqSeq = ++state.loadSeq
  try {
    const [appsRes, mcpRes, promptsRes, skillsRes, snapsRes, reposRes] = await Promise.all([
      api.switchAppsStatus(),
      api.switchMcpList().catch(() => ({ servers: [], supportedApps: [], templates: [] })),
      api.switchPromptsList().catch(() => ({ presets: [], liveApps: [], templates: [] })),
      api.switchSkillsList().catch(() => ({ skills: [], discovered: [], supportedApps: [] })),
      api.switchSnapshotsList(state.appFilter, 60).catch(() => ({ snapshots: [] })),
      api.switchSkillsListRepos().catch(() => ({ repos: [] })),
    ])
    if (reqSeq !== state.loadSeq || !page.isConnected) return
    state.skillRepos = Array.isArray(reposRes?.repos) ? reposRes.repos : []
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.mcpServers = Array.isArray(mcpRes?.servers) ? mcpRes.servers : []
    state.mcpApps = Array.isArray(mcpRes?.supportedApps) ? mcpRes.supportedApps : []
    state.mcpTemplates = Array.isArray(mcpRes?.templates) ? mcpRes.templates : []

    state.prompts = Array.isArray(promptsRes?.presets) ? promptsRes.presets : []
    state.promptLiveApps = Array.isArray(promptsRes?.liveApps) ? promptsRes.liveApps : []
    state.promptTemplates = Array.isArray(promptsRes?.templates) ? promptsRes.templates : []
    ensureSelectedPromptApp(state)
    if (state.promptSyncPresetId && !state.prompts.some(p => p.id === state.promptSyncPresetId)) {
      state.promptSyncPresetId = ''
      state.promptSyncTargets = new Set()
    }

    state.skillsCentralDir = skillsRes?.centralDir || ''
    state.skills = Array.isArray(skillsRes?.skills) ? skillsRes.skills : []
    state.discoveredSkills = Array.isArray(skillsRes?.discovered) ? skillsRes.discovered : []
    state.skillApps = Array.isArray(skillsRes?.supportedApps) ? skillsRes.supportedApps : []
    if (state.skillTargetApps === null && state.skillApps.length) {
      const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
      state.skillTargetApps = state.skillApps.filter(a => installedSet.has(a.id)).map(a => a.id)
    }

    state.snapshots = Array.isArray(snapsRes?.snapshots) ? snapsRes.snapshots : []
    renderBody(page, state)
  } catch (err) {
    if (reqSeq !== state.loadSeq || !page.isConnected) return
    const root = page.querySelector('#sw-assets-root')
    const activeNode = getActiveSwitchNode()
    if (root) {
      root.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          ${renderRemoteNodeBar(activeNode)}
          <div class="sw-empty">
            <div>${esc(activeNode.id !== 'local'
              ? t('sw.remoteNodeLoadFailed', { error: err?.message || String(err) })
              : (err?.message || String(err)))}</div>
            ${activeNode.id !== 'local' ? `<div style="margin-top:12px"><button type="button" class="btn btn-primary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button></div>` : ''}
          </div>
        </div>
      `
    }
  }
}

function orderedMatrixApps(allCatalogApps, stateApps) {
  const readySet = new Set(stateApps.filter(a => a.installed || a.configExists).map(a => a.id))
  return [...allCatalogApps].sort((a, b) => (readySet.has(b.id) ? 1 : 0) - (readySet.has(a.id) ? 1 : 0))
}

function renderMcpEditor(draft, state) {
  const isStdio = (draft.transport || 'stdio') === 'stdio'
  const matrixApps = orderedMatrixApps(state.mcpApps, state.apps)
  const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
  const enabledSet = new Set(draft.enabledApps || [])
  const primaryApps = matrixApps.filter(a => installedSet.has(a.id) || enabledSet.has(a.id))
  const hiddenApps = matrixApps.filter(a => !installedSet.has(a.id) && !enabledSet.has(a.id))
  const visibleApps = (primaryApps.length === 0 || state.mcpEditorShowAllApps) ? matrixApps : primaryApps
  return `
    <div class="sw-panel" id="sw-mcp-editor">
      <div class="sw-panel-head">
        <span class="sw-panel-title">${esc(draft.id ? t('sw.mcpEditTitle', { id: draft.id }) : t('sw.mcpNew'))}</span>
        <div class="sw-head-actions">
          ${!draft.id && state.mcpTemplates.length ? `
            <select class="sw-select" id="mcp-tpl-select" style="width:210px">
              <option value="">${esc(t('sw.mcpTplQuickFill'))}</option>
              ${state.mcpTemplates.map(tpl => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}
            </select>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm" id="btn-mcp-cancel">${esc(t('common.cancel'))}</button>
        </div>
      </div>

      <div class="sw-form-grid">
        <div>
          <label class="sw-field-label">${esc(t('sw.mcpServerName'))}</label>
          <input class="sw-input" id="mcp-name" value="${esc(draft.name || '')}" placeholder="Context7">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.mcpServerId'))}</label>
          <input class="sw-input sw-mono" id="mcp-id" value="${esc(draft.id || '')}" placeholder="context7" ${draft._existing ? 'readonly' : ''}>
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.mcpTransport'))}</label>
          <select class="sw-select" id="mcp-transport">
            <option value="stdio" ${isStdio ? 'selected' : ''}>stdio (CLI)</option>
            <option value="http" ${draft.transport === 'http' ? 'selected' : ''}>HTTP (Streamable HTTP)</option>
            <option value="sse" ${draft.transport === 'sse' ? 'selected' : ''}>SSE (Server-Sent Events)</option>
          </select>
        </div>
        <div>
          <label class="sw-field-label">${esc(t('sw.mcpDesc'))}</label>
          <input class="sw-input" id="mcp-desc" value="${esc(draft.description || '')}" placeholder="...">
        </div>

        ${isStdio ? `
          <div>
            <label class="sw-field-label">${esc(t('sw.mcpCommand'))}</label>
            <input class="sw-input sw-mono" id="mcp-cmd" value="${esc(draft.command || '')}" placeholder="npx / uvx / node">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.mcpArgs'))}</label>
            <input class="sw-input sw-mono" id="mcp-args" value="${esc(formatShellArgs(draft.args))}" placeholder='-y @upstash/context7-mcp "C:\\Program Files\\..."'>
          </div>
          <div class="wide">
            <label class="sw-field-label">${esc(t('sw.mcpEnv'))}</label>
            <textarea class="sw-textarea" id="mcp-env" style="min-height:66px" placeholder="GITHUB_PERSONAL_ACCESS_TOKEN=ghp_...">${esc(formatKvLines(draft.env))}</textarea>
          </div>
        ` : `
          <div class="wide">
            <label class="sw-field-label">${esc(t('sw.mcpUrl'))}</label>
            <input class="sw-input sw-mono" id="mcp-url" value="${esc(draft.url || '')}" placeholder="https://mcp.example.com/v1">
          </div>
          <div class="wide">
            <label class="sw-field-label">${esc(t('sw.mcpHeaders'))}</label>
            <textarea class="sw-textarea" id="mcp-headers" style="min-height:66px" placeholder="Authorization=Bearer ...">${esc(formatKvLines(draft.headers))}</textarea>
          </div>
        `}

        <div class="wide">
          <label class="sw-field-label">${esc(t('sw.mcpEnableApps'))}</label>
          <div class="sw-chip-row">
            ${visibleApps.map(a => {
              const isOn = enabledSet.has(a.id)
              const isInstalled = installedSet.has(a.id)
              return `
                <button type="button" class="sw-chip-toggle ${isOn ? 'is-on' : ''}" style="${!isInstalled && !isOn ? 'opacity:0.65' : ''}" data-ed-mcp-app="${esc(a.id)}">
                  ${renderAppIcon(a.id, a.glyph, 14)}
                  <span>${esc(a.name)}</span>
                </button>
              `
            }).join('')}
            ${primaryApps.length > 0 && hiddenApps.length > 0 ? `
              <button type="button" class="sw-chip-more" id="btn-mcp-ed-toggle-apps">
                ${esc(state.mcpEditorShowAllApps
                  ? t('sw.matrixCollapseUninstalled')
                  : t('sw.matrixMoreUninstalled', { count: hiddenApps.length }))}
              </button>
            ` : ''}
          </div>
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-mcp-cancel-2">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-mcp-save">${esc(t('sw.mcpSaveCenter'))}</button>
      </div>
    </div>
  `
}

function renderMcpTab(state) {
  const matrixApps = orderedMatrixApps(state.mcpApps, state.apps)
  const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <span class="sw-panel-title">${esc(t('sw.mcpMatrixTitle', { count: state.mcpServers.length }))}</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            ${esc(t('sw.mcpMatrixDesc'))}
          </div>
        </div>
        <div class="sw-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-mcp-import">${esc(t('sw.mcpImportApps'))}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-mcp-add">+ ${esc(t('sw.mcpNew'))}</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-mcp-sync">${esc(t('sw.mcpPreviewSync'))}</button>
        </div>
      </div>

      ${state.mcpDirty ? `
        <div class="sw-dirty-bar">
          <span>${esc(t('sw.mcpDirtyHint'))}</span>
          <button type="button" class="btn btn-primary btn-sm" id="btn-mcp-sync-2">${esc(t('sw.mcpPreviewSync'))}</button>
        </div>
      ` : ''}

      ${state.editingMcp ? renderMcpEditor(state.editingMcp, state) : ''}

      ${state.mcpServers.length ? `
        <div style="display:flex;flex-direction:column;gap:10px">
          ${state.mcpServers.map(srv => {
            const enabledSet = new Set(srv.enabledApps || [])
            const targetSummary = srv.transport === 'stdio'
              ? `${srv.command} ${formatShellArgs(srv.args)}`.trim()
              : srv.url
            return `
              <div class="sw-panel" style="padding:14px 16px">
                <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap">
                  <div style="min-width:0;flex:1">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      <strong style="font-size:14px">${esc(srv.name)}</strong>
                      <span class="sw-pill sw-mono">${esc(srv.id)}</span>
                      <span class="sw-pill is-router sw-mono">${esc(srv.transport)}</span>
                      <span class="sw-pill">${esc(t('sw.mcpCheckedApps', { count: enabledSet.size }))}</span>
                    </div>
                    <div class="sw-mono" style="font-size:11.5px;color:var(--text-secondary);margin-top:4px;word-break:break-all">
                      ${esc(targetSummary)}
                    </div>
                    ${srv.description ? `<div style="font-size:12px;color:var(--text-tertiary);margin-top:3px">${esc(srv.description)}</div>` : ''}
                  </div>
                  <div style="display:flex;gap:6px">
                    <button type="button" class="btn btn-secondary btn-sm" data-mcp-edit="${esc(srv.id)}">${esc(t('common.edit'))}</button>
                    <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-mcp-del="${esc(srv.id)}">${esc(t('common.delete'))}</button>
                  </div>
                </div>
                <div class="sw-chip-row" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border-secondary)">
                  ${(() => {
                    const primaryApps = matrixApps.filter(a => installedSet.has(a.id) || enabledSet.has(a.id))
                    const hiddenApps = matrixApps.filter(a => !installedSet.has(a.id) && !enabledSet.has(a.id))
                    const isExpanded = state.expandedMcpApps.has(srv.id)
                    const visibleApps = (primaryApps.length === 0 || isExpanded) ? matrixApps : primaryApps
                    return visibleApps.map(a => {
                      const isOn = enabledSet.has(a.id)
                      const isInstalled = installedSet.has(a.id)
                      return `
                        <button type="button" class="sw-chip-toggle ${isOn ? 'is-on' : ''}"
                          style="${!isInstalled && !isOn ? 'opacity:0.65' : ''}"
                          title="${esc(a.name)} (${esc(a.mcpFormat)})"
                          data-mcp-toggle-srv="${esc(srv.id)}" data-mcp-toggle-app="${esc(a.id)}">
                          ${renderAppIcon(a.id, a.glyph, 14)}
                          <span>${esc(a.name)}</span>
                        </button>
                      `
                    }).join('') + (primaryApps.length > 0 && hiddenApps.length > 0 ? `
                      <button type="button" class="sw-chip-more" data-mcp-expand-apps="${esc(srv.id)}">
                        ${esc(isExpanded
                          ? t('sw.matrixCollapseUninstalled')
                          : t('sw.matrixMoreUninstalled', { count: hiddenApps.length }))}
                      </button>
                    ` : '')
                  })()}
                </div>
              </div>
            `
          }).join('')}
        </div>
      ` : `
        <div class="sw-panel" style="display:flex;flex-direction:column;gap:12px;align-items:center;padding:28px 18px;text-align:center">
          <div style="font-size:13.5px;color:var(--text-secondary)">${esc(t('sw.mcpEmptyHint'))}</div>
          <div class="sw-head-actions">
            <button type="button" class="btn btn-primary btn-sm" id="btn-mcp-import-empty">${esc(t('sw.mcpImportApps'))}</button>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-mcp-add-empty">+ ${esc(t('sw.mcpNew'))}</button>
          </div>
        </div>
      `}
    </div>
  `
}

function renderPromptsTab(state) {
  const selectedApp = ensureSelectedPromptApp(state)
  const { ordered, primary, uninstalled, isInstalled } = getOrderedPromptApps(state)

  // 若所有工具均未安装且无现存规则，直接展示全部以免选择栏为空；收起时保留当前已选中的未安装工具以免丢失上下文
  const selectedInUninstalled = selectedApp && uninstalled.some(a => a.appId === selectedApp.appId)
  const visibleApps = primary.length === 0 || state.showAllPromptApps
    ? ordered
    : (selectedInUninstalled ? [...primary, selectedApp] : primary)
  const hiddenUninstalledCount = primary.length === 0
    ? 0
    : (state.showAllPromptApps
        ? uninstalled.length
        : uninstalled.filter(a => a.appId !== selectedApp?.appId).length)

  const matchedPreset = selectedApp?.matchedPresetId
    ? state.prompts.find(p => p.id === selectedApp.matchedPresetId)
    : null
  const siblings = selectedApp ? getSiblingPromptApps(state, selectedApp) : []

  // 将当前选中工具已启用的预设排在最前面，一目了然
  const orderedPresets = [...state.prompts].sort((a, b) => {
    const aActive = selectedApp?.matchedPresetId === a.id ? 1 : 0
    const bActive = selectedApp?.matchedPresetId === b.id ? 1 : 0
    return bActive - aActive
  })

  const renderTemplatesGrid = () => `
    <div class="sw-prompt-template-grid">
      ${state.promptTemplates.map(tpl => `
        <button type="button" class="sw-prompt-template-card" data-prompt-tpl="${esc(tpl.id)}">
          <div class="sw-prompt-template-top">
            <span class="sw-prompt-template-name">${esc(tpl.name)}</span>
            <span class="sw-prompt-template-cta">+ ${esc(t('sw.promptUseTemplate'))}</span>
          </div>
          <span class="sw-prompt-template-desc">${esc(tpl.description)}</span>
        </button>
      `).join('')}
    </div>
  `

  const liveStatusPill = !selectedApp
    ? ''
    : matchedPreset
      ? `<span class="sw-pill is-ok">${esc(t('sw.promptStatusActive', { name: matchedPreset.name }))}</span>`
      : selectedApp.nonUtf8
        ? `<span class="sw-pill is-err">${esc(t('sw.promptStatusNonUtf8'))}</span>`
        : selectedApp.exists
          ? `<span class="sw-pill is-warn">${esc(t('sw.promptStatusUnmanaged'))}</span>`
          : `<span class="sw-pill">${esc(t('sw.promptStatusNone'))}</span>`

  const canImportLive = Boolean(selectedApp && selectedApp.exists && !selectedApp.matchedPresetId && !selectedApp.nonUtf8)

  return `
    <div class="sw-prompt-workbench">
      <!-- 第一步：顶部工具选择胶囊条 -->
      <div class="sw-prompt-appbar" role="tablist" aria-label="${esc(t('sw.promptsTitle'))}">
        ${visibleApps.map(a => {
          const isSel = selectedApp?.appId === a.appId
          const hasRule = Boolean(a.matchedPresetId || (a.exists && !a.nonUtf8))
          const uninst = !isInstalled(a) && !a.exists && !a.matchedPresetId
          const dotCls = a.nonUtf8
            ? 'sw-prompt-app-dot is-err-dot'
            : hasRule
              ? 'sw-prompt-app-dot is-active-dot'
              : ''
          return `
            <button type="button"
              class="sw-prompt-app-pill ${isSel ? 'is-selected' : ''} ${uninst ? 'is-uninstalled' : ''}"
              role="tab" aria-selected="${isSel ? 'true' : 'false'}"
              data-prompt-app="${esc(a.appId)}"
              title="${esc(a.promptFile)}">
              ${renderAppIcon(a.appId, a.glyph, 18)}
              <span class="sw-prompt-app-name">${esc(a.name)}</span>
              ${dotCls ? `<span class="${dotCls}"></span>` : ''}
            </button>
          `
        }).join('')}
        ${hiddenUninstalledCount > 0 ? `
          <button type="button" class="sw-prompt-app-more" id="btn-prompt-toggle-uninstalled">
            ${esc(state.showAllPromptApps
              ? t('sw.promptHideUninstalled')
              : t('sw.promptShowUninstalled', { count: hiddenUninstalledCount }))}
          </button>
        ` : ''}
      </div>

      <!-- 第二步：当前选中工具的实时状态卡 -->
      ${selectedApp ? `
        <div class="sw-panel sw-prompt-tool-card">
          <div class="sw-prompt-tool-main">
            <div class="sw-prompt-tool-icon">${renderAppIcon(selectedApp.appId, selectedApp.glyph, 28)}</div>
            <div class="sw-prompt-tool-info">
              <div class="sw-prompt-tool-head">
                <strong class="sw-prompt-tool-name">${esc(selectedApp.name)}</strong>
                ${liveStatusPill}
              </div>
              <div class="sw-prompt-tool-meta">
                <code class="sw-prompt-path sw-mono" title="${esc(selectedApp.promptFile)}">${esc(selectedApp.promptFile)}</code>
                <button type="button" class="btn btn-ghost btn-sm sw-copy-btn" data-prompt-copy-path="${esc(selectedApp.promptFile)}">
                  ${esc(t('sw.promptCopyPath'))}
                </button>
                ${siblings.length ? `
                  <span class="sw-pill is-router">${esc(t('sw.promptSharedFileBadge', { apps: siblings.map(s => s.name).join(' / ') }))}</span>
                ` : ''}
              </div>
            </div>
          </div>
          <div class="sw-prompt-tool-actions">
            ${canImportLive ? `
              <button type="button" class="btn btn-secondary btn-sm" id="btn-prompt-import-live">
                ${esc(t('sw.promptImportCurrent'))}
              </button>
            ` : ''}
            ${selectedApp.exists && !selectedApp.matchedPresetId ? `
              <button type="button" class="btn btn-ghost btn-sm" data-prompt-deactivate>${esc(tr('sw.promptsDeactivateBtn', '停用规则'))}</button>
            ` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="btn-prompt-new">
              + ${esc(t('sw.promptNewBtn'))}
            </button>
          </div>
        </div>
      ` : ''}

      <!-- 第三步：预设卡片列表与一键切换启用 -->
      ${orderedPresets.length ? `
        <div class="sw-prompt-section-head">
          <span class="sw-section-title">${esc(t('sw.promptPresetsTitle', { count: orderedPresets.length }))}</span>
        </div>
        <div class="sw-prompt-card-grid">
          ${orderedPresets.map(p => {
            const isActiveOnSelected = Boolean(selectedApp && selectedApp.matchedPresetId === p.id)
            const chars = (p.content || '').length
            const tokens = Math.ceil(chars / 3.2)
            const otherActiveApps = state.promptLiveApps.filter(a =>
              a.appId !== selectedApp?.appId
              && (a.matchedPresetId === p.id || (!a.matchedPresetId && Array.isArray(p.activeApps) && p.activeApps.includes(a.appId) && a.exists))
            )
            const isSyncOpen = state.promptSyncPresetId === p.id
            const syncCandidates = ordered.filter(a => a.appId !== selectedApp?.appId)

            return `
              <div class="sw-prompt-card ${isActiveOnSelected ? 'is-active' : ''}">
                <div class="sw-prompt-card-top">
                  <div class="sw-prompt-card-title-wrap">
                    <div class="sw-prompt-card-title-row">
                      <strong class="sw-prompt-card-name">${esc(p.name)}</strong>
                      ${isActiveOnSelected ? `<span class="sw-pill is-ok">${esc(t('sw.promptActiveBadge'))}</span>` : ''}
                      <span class="sw-pill sw-mono">${esc(t('sw.promptsCounter', { chars, tokens }))}</span>
                    </div>
                    ${p.description ? `<div class="sw-prompt-card-desc">${esc(p.description)}</div>` : ''}
                  </div>
                  ${selectedApp ? (
                    isActiveOnSelected
                      ? `<div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
                          <span class="sw-pill is-running">✓ ${esc(t('sw.promptEnabledDone'))}</span>
                          <button type="button" class="btn btn-ghost btn-sm" data-prompt-deactivate>${esc(tr('sw.promptsDeactivateBtn', '停用规则'))}</button>
                        </div>`
                      : `<button type="button" class="btn btn-primary btn-sm" style="flex-shrink:0" data-prompt-enable="${esc(p.id)}">${esc(t('sw.promptEnableForApp', { app: selectedApp.name }))}</button>`
                  ) : ''}
                </div>

                <div class="sw-prompt-snippet sw-clamp-2">${esc(extractPromptSnippet(p.content))}</div>

                ${otherActiveApps.length ? `
                  <div class="sw-prompt-also-row">
                    <span>${esc(t('sw.promptAlsoActiveOn'))}</span>
                    ${otherActiveApps.map(a => `
                      <span class="sw-prompt-also-chip">
                        ${renderAppIcon(a.appId, a.glyph, 14)}
                        <span>${esc(a.name)}</span>
                      </span>
                    `).join('')}
                  </div>
                ` : ''}

                ${isSyncOpen ? `
                  <div class="sw-prompt-sync-box">
                    <div class="sw-prompt-sync-head">${esc(t('sw.promptSyncOthersTitle'))}</div>
                    ${syncCandidates.length ? `
                      <div class="sw-target-chips">
                        ${syncCandidates.map(a => {
                          const checked = state.promptSyncTargets.has(a.appId)
                          const uninst = !isInstalled(a) && !a.exists
                          return `
                            <label class="sw-target-chip ${checked ? 'is-checked' : ''}" style="${uninst && !checked ? 'opacity:0.68' : ''}">
                              <input type="checkbox" data-prompt-sync-toggle="${esc(a.appId)}" ${checked ? 'checked' : ''}>
                              ${renderAppIcon(a.appId, a.glyph, 14)}
                              <span>${esc(a.name)}</span>
                            </label>
                          `
                        }).join('')}
                      </div>
                    ` : `<div style="font-size:12px;color:var(--text-tertiary)">${esc(t('sw.promptNoOtherApps'))}</div>`}
                    <div class="sw-prompt-sync-foot">
                      <button type="button" class="btn btn-ghost btn-sm" data-prompt-sync-cancel>${esc(t('common.cancel'))}</button>
                      ${syncCandidates.length ? `
                        <button type="button" class="btn btn-primary btn-sm" data-prompt-sync-apply="${esc(p.id)}">
                          ${esc(t('sw.promptSyncOneClick'))}
                        </button>
                      ` : ''}
                    </div>
                  </div>
                ` : ''}

                <div class="sw-prompt-card-actions">
                  <div class="sw-prompt-card-actions-left">
                    <button type="button" class="btn btn-secondary btn-sm" data-prompt-edit="${esc(p.id)}">${esc(t('common.edit'))}</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-prompt-sync-open="${esc(p.id)}">${esc(t('sw.promptSyncOthers'))}</button>
                    ${selectedApp ? `
                      <button type="button" class="btn btn-ghost btn-sm" data-prompt-diff="${esc(p.id)}">${esc(t('sw.promptPreviewDiff'))}</button>
                    ` : ''}
                  </div>
                  <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-prompt-del="${esc(p.id)}">${esc(t('common.delete'))}</button>
                </div>
              </div>
            `
          }).join('')}
        </div>

        ${state.promptTemplates.length ? `
          <div class="sw-panel sw-prompt-templates-section">
            <div class="sw-section-title">${esc(t('sw.promptTemplatesSection'))}</div>
            ${renderTemplatesGrid()}
          </div>
        ` : ''}
      ` : `
        <div class="sw-panel sw-prompt-empty">
          <div class="sw-prompt-empty-title">${esc(t('sw.promptEmptyTitle', { app: selectedApp?.name || 'AI' }))}</div>
          <div class="sw-prompt-empty-sub">${esc(t('sw.promptEmptySub'))}</div>
          <div class="sw-head-actions" style="justify-content:center">
            ${canImportLive ? `
              <button type="button" class="btn btn-primary btn-sm" id="btn-prompt-import-live-empty">
                ${esc(t('sw.promptImportCurrent'))}
              </button>
            ` : ''}
            <button type="button" class="btn ${canImportLive ? 'btn-secondary' : 'btn-primary'} btn-sm" id="btn-prompt-new-empty">
              + ${esc(t('sw.promptNewBlank'))}
            </button>
          </div>
          ${state.promptTemplates.length ? `
            <div style="width:100%;text-align:left;margin-top:8px;padding-top:14px;border-top:1px solid var(--border-secondary)">
              <div class="sw-section-title" style="margin-bottom:8px">${esc(t('sw.promptTemplatesSection'))}</div>
              ${renderTemplatesGrid()}
            </div>
          ` : ''}
        </div>
      `}
    </div>
  `
}

/** 打开宽敞的全局提示词编辑弹窗（挂载至 document.body，全宽编写/实时预览分段切换） */
function openPromptEditorModal(page, state, { preset = null, template = null } = {}) {
  _activePromptModalClose?.(true)
  const old = document.getElementById('sw-prompt-editor-overlay')
  if (old) old.remove()

  const selectedApp = ensureSelectedPromptApp(state)
  const isEdit = Boolean(preset?.id)
  const initName = isEdit ? (preset.name || '') : (template?.name || '')
  const initDesc = isEdit ? (preset.description || '') : (template?.description || '')
  const initContent = isEdit ? (preset.content || '') : (template?.content || '')
  const initChars = initContent.length
  const initTokens = Math.ceil(initChars / 3.2)

  const overlay = document.createElement('div')
  overlay.id = 'sw-prompt-editor-overlay'
  overlay.className = 'modal-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.innerHTML = `
    <div class="modal sw-prompt-editor-modal" tabindex="-1">
      <div class="sw-prompt-editor-head">
        <div>
          <div class="sw-prompt-editor-title">${esc(isEdit ? t('sw.promptEditorEditTitle') : t('sw.promptEditorNewTitle'))}</div>
          ${selectedApp ? `
            <div class="sw-prompt-editor-sub">
              ${renderAppIcon(selectedApp.appId, selectedApp.glyph, 16)}
              <span>${esc(t('sw.promptEditorTargetSub', { app: selectedApp.name, file: promptFileBasename(selectedApp.promptFile) }))}</span>
            </div>
          ` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-pr-ed-close" aria-label="${esc(t('common.close'))}">✕</button>
      </div>

      <div class="sw-prompt-editor-body">
        <div class="sw-form-grid">
          <div>
            <label class="sw-field-label" for="pr-name">${esc(t('sw.promptsNameLabel'))}</label>
            <input class="sw-input" id="pr-name" value="${esc(initName)}" placeholder="${esc(t('sw.promptNamePlaceholder'))}">
          </div>
          <div>
            <label class="sw-field-label" for="pr-desc">${esc(t('sw.promptDescOptional'))}</label>
            <input class="sw-input" id="pr-desc" value="${esc(initDesc)}" placeholder="${esc(t('sw.promptDescPlaceholder'))}">
          </div>
        </div>

        <div>
          <div class="sw-prompt-editor-toolbar">
            <div class="sw-tabs" role="tablist">
              <button type="button" class="sw-tab is-active" data-pr-ed-tab="write" role="tab" aria-selected="true">${esc(t('sw.promptTabWrite'))}</button>
              <button type="button" class="sw-tab" data-pr-ed-tab="preview" role="tab" aria-selected="false">${esc(t('sw.promptTabPreview'))}</button>
            </div>
            <span class="sw-mono" id="pr-counter" style="font-size:11.5px;color:var(--text-tertiary)">
              ${esc(t('sw.promptsCounter', { chars: initChars, tokens: initTokens }))}
            </span>
          </div>
          <textarea class="sw-textarea sw-prompt-textarea" id="pr-content" placeholder="${esc(t('sw.promptContentPlaceholder'))}">${esc(initContent)}</textarea>
          <div class="sw-md-preview sw-prompt-md-preview" id="pr-preview" hidden>${renderSimpleMarkdown(initContent)}</div>
        </div>
      </div>

      <div class="sw-prompt-editor-foot">
        <button type="button" class="btn btn-ghost btn-sm" id="btn-pr-cancel">${esc(t('common.cancel'))}</button>
        <div class="sw-head-actions">
          <button type="button" class="btn ${selectedApp ? 'btn-secondary' : 'btn-primary'} btn-sm" id="btn-pr-save">
            ${esc(t('sw.promptSaveOnlyShort'))}
          </button>
          ${selectedApp ? `
            <button type="button" class="btn btn-primary btn-sm" id="btn-pr-save-apply">
              ${esc(t('sw.promptSaveAndEnable', { app: selectedApp.name }))}
            </button>
          ` : ''}
        </div>
      </div>
    </div>
  `

  const nameInput = overlay.querySelector('#pr-name')
  const descInput = overlay.querySelector('#pr-desc')
  const contentArea = overlay.querySelector('#pr-content')
  const previewBox = overlay.querySelector('#pr-preview')
  const counterEl = overlay.querySelector('#pr-counter')
  const closeBtn = overlay.querySelector('#btn-pr-ed-close')
  const cancelBtn = overlay.querySelector('#btn-pr-cancel')
  const saveBtn = overlay.querySelector('#btn-pr-save')
  const saveApplyBtn = overlay.querySelector('#btn-pr-save-apply')
  let saving = false
  let closed = false

  const closeModal = (force = false) => {
    if ((saving && !force) || closed) return
    closed = true
    if (_activePromptModalClose === closeModal) _activePromptModalClose = null
    document.removeEventListener('keydown', onKeyDown)
    overlay.remove()
  }
  _activePromptModalClose = closeModal

  const onKeyDown = e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      closeModal()
    }
  }

  const setSavingState = (busy, activeBtn = null) => {
    saving = busy
    if (closeBtn?.isConnected) closeBtn.disabled = busy
    if (cancelBtn?.isConnected) cancelBtn.disabled = busy
    if (saveBtn?.isConnected && saveBtn !== activeBtn) saveBtn.disabled = busy
    if (saveApplyBtn?.isConnected && saveApplyBtn !== activeBtn) saveApplyBtn.disabled = busy
  }

  const collectPayload = () => {
    const name = (nameInput?.value || '').trim()
    if (!name) {
      toast(t('sw.promptNameRequired'), 'warning')
      nameInput?.focus()
      return null
    }
    const existingTargets = Array.isArray(preset?.targetApps) ? preset.targetApps : []
    const nextTargets = selectedApp
      ? Array.from(new Set([...existingTargets, selectedApp.appId]))
      : existingTargets
    return {
      id: isEdit ? preset.id : '',
      name,
      description: (descInput?.value || '').trim(),
      content: contentArea?.value || '',
      targetApps: nextTargets,
    }
  }

  // 分段切换「编写 / 实时预览」，保留 textarea 内容与撤销栈
  overlay.addEventListener('click', e => {
    if (e.target === overlay) {
      closeModal()
      return
    }
    const tabBtn = e.target.closest('[data-pr-ed-tab]')
    if (tabBtn) {
      const mode = tabBtn.dataset.prEdTab
      overlay.querySelectorAll('[data-pr-ed-tab]').forEach(btn => {
        const active = btn.dataset.prEdTab === mode
        btn.classList.toggle('is-active', active)
        btn.setAttribute('aria-selected', active ? 'true' : 'false')
      })
      if (mode === 'preview') {
        if (previewBox) {
          previewBox.innerHTML = renderSimpleMarkdown(contentArea?.value || '')
          previewBox.hidden = false
        }
        if (contentArea) contentArea.hidden = true
      } else {
        if (previewBox) previewBox.hidden = true
        if (contentArea) {
          contentArea.hidden = false
          contentArea.focus()
        }
      }
    }
  })

  contentArea?.addEventListener('input', () => {
    const chars = (contentArea.value || '').length
    if (counterEl) {
      counterEl.textContent = t('sw.promptsCounter', { chars, tokens: Math.ceil(chars / 3.2) })
    }
  })

  closeBtn?.addEventListener('click', closeModal)
  cancelBtn?.addEventListener('click', closeModal)

  saveBtn?.addEventListener('click', async () => {
    if (saving) return
    const payload = collectPayload()
    if (!payload) return
    setSavingState(true, saveBtn)
    try {
      await withButtonLoading(saveBtn, async () => {
        await api.switchPromptsSave(payload)
        toast(t('sw.promptsSavedToast'), 'success')
        saving = false
        closeModal()
        await loadData(page, state)
      })
    } catch (err) {
      toast(err?.message || String(err), 'error')
    } finally {
      setSavingState(false)
    }
  })

  saveApplyBtn?.addEventListener('click', async () => {
    if (saving || !selectedApp) return
    const payload = collectPayload()
    if (!payload) return
    if (!await confirmPromptOverwrite([selectedApp])) return
    setSavingState(true, saveApplyBtn)
    try {
      await withButtonLoading(saveApplyBtn, async () => {
        const saved = await api.switchPromptsSave(payload)
        const presetId = saved?.preset?.id
        await api.switchPromptsApply({ presetId, appIds: [selectedApp.appId], dryRun: false })
        toast(t('sw.promptEnabledToast', { app: selectedApp.name, name: payload.name }), 'success')
        saving = false
        closeModal()
        await loadData(page, state)
      })
    } catch (err) {
      toast(err?.message || String(err), 'error')
    } finally {
      setSavingState(false)
    }
  })

  document.addEventListener('keydown', onKeyDown)
  document.body.appendChild(overlay)
  if (!initName) nameInput?.focus()
  else contentArea?.focus()
}

function renderDiscoveredSkillsHtml(state) {
  const q = (state.discoveredQuery || '').trim().toLowerCase()
  const filtered = q
    ? state.discoveredSkills.filter(item =>
        `${item.name} ${item.slug} ${item.description} ${item.sourceAppName}`.toLowerCase().includes(q)
      )
    : state.discoveredSkills
  return {
    title: t('sw.skillsDiscoveredTitle', { shown: filtered.length, total: state.discoveredSkills.length }),
    listHtml: filtered.slice(0, 40).map(item => `
      <div class="sw-catalog-row">
        <div style="min-width:0;flex:1">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong style="font-size:13px">${esc(item.name)}</strong>
            ${item.name.toLowerCase() !== item.slug.toLowerCase() ? `<span class="sw-pill sw-mono">${esc(item.slug)}</span>` : ''}
            <span class="sw-pill is-ok">${esc(t('sw.skillsFromApp', { app: item.sourceAppName }))}</span>
          </div>
          <div class="sw-clamp-2" style="font-size:12px;color:var(--text-secondary);margin-top:2px" title="${esc(item.description || item.sourcePath)}">${esc(item.description || item.sourcePath)}</div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" style="flex-shrink:0"
          data-skill-adopt-path="${esc(item.sourcePath)}" data-skill-adopt-app="${esc(item.sourceAppId)}">
          ${esc(t('sw.skillsAdopt'))}
        </button>
      </div>
    `).join('') || `<div class="sw-empty">${esc(t('sw.noMatchingReadyApps', { query: state.discoveredQuery }))}</div>`,
  }
}

function renderSkillsTab(state) {
  const matrixApps = orderedMatrixApps(state.skillApps, state.apps)
  const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
  const discoveredView = state.discoveredSkills.length ? renderDiscoveredSkillsHtml(state) : null

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <span class="sw-panel-title">${esc(t('sw.skillsHubTitle', { managed: state.skills.length, discovered: state.discoveredSkills.length }))}</span>
          <div class="sw-mono" style="font-size:11.5px;color:var(--text-tertiary);margin-top:3px">
            ${esc(t('sw.skillsCentralDirLabel'))}: ${esc(state.skillsCentralDir || '~/.openclaw/clawpanel/skills')}
          </div>
        </div>
        <div class="sw-head-actions">
          <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin:0">
            <span data-sw-btn-label>${esc(t('sw.skillsImportZip'))}</span>
            <input type="file" id="sk-zip-file" accept=".zip,application/zip" style="display:none">
          </label>
          <button type="button" class="btn btn-secondary btn-sm" data-go-asset="/skills">OpenClaw Skills →</button>
          <button type="button" class="btn btn-secondary btn-sm" data-go-asset="/h/skills">Hermes Skills →</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-skill-install-toggle">+ ${esc(t('sw.skillsNew'))}</button>
        </div>
      </div>

      ${state.showSkillInstall ? `
        <div class="sw-panel">
          <div class="sw-panel-head">
            <span class="sw-panel-title">${esc(t('sw.skillsNew'))}</span>
            <div class="sw-tabs">
              <button type="button" class="sw-tab ${state.skillInstallMode === 'github' ? 'is-active' : ''}" data-sk-mode="github">${esc(t('sw.skillsModeGithub'))}</button>
              <button type="button" class="sw-tab ${state.skillInstallMode === 'custom' ? 'is-active' : ''}" data-sk-mode="custom">${esc(t('sw.skillsModeCustom'))}</button>
              <button type="button" class="sw-tab ${state.skillInstallMode === 'local' ? 'is-active' : ''}" data-sk-mode="local">${esc(t('sw.skillsModeLocal'))}</button>
              <button type="button" class="sw-tab ${state.skillInstallMode === 'skillhub' ? 'is-active' : ''}" data-sk-mode="skillhub">${esc(t('sw.skillsModeHub'))}</button>
            </div>
          </div>
          ${state.skillInstallMode === 'github' ? `
            <div style="display:flex;flex-direction:column;gap:10px">
              <div class="sw-chip-row">
                ${state.skillRepos.map((r, idx) => `
                  <button type="button" class="sw-chip-toggle ${state.repoBrowse?.owner === r.owner && state.repoBrowse?.repo === r.repo ? 'is-on' : ''}"
                    data-browse-repo-idx="${idx}">
                    <span>${esc(r.name || `${r.owner}/${r.repo}`)}</span>
                  </button>
                `).join('')}
              </div>
              <div class="sw-grid-repo">
                <input class="sw-input sw-mono" id="sk-repo-owner" placeholder="owner (anthropics)">
                <input class="sw-input sw-mono" id="sk-repo-name" placeholder="repo (skills)">
                <input class="sw-input sw-mono" id="sk-repo-branch" value="main" placeholder="branch">
                <input class="sw-input sw-mono" id="sk-repo-sub" placeholder="subpath">
                <button type="button" class="btn btn-secondary btn-sm" id="btn-sk-repo-add">${esc(t('sw.skillsRepoAddBtn'))}</button>
              </div>
              <div id="sk-repo-browse-body">
              ${state.repoLoading ? `<div class="sw-empty" style="display:flex;align-items:center;justify-content:center;gap:8px">${renderSpinner(14)}<span>${esc(t('sw.skillsRepoScanning'))}</span></div>` : (
                state.repoBrowse ? `
                  <div style="font-size:12px;color:var(--text-secondary)">
                    ${esc(t('sw.skillsRepoSummary', { owner: state.repoBrowse.owner, repo: state.repoBrowse.repo, branch: state.repoBrowse.branch, count: state.repoBrowse.count || 0 }))}
                  </div>
                  <div class="sw-catalog-list" style="max-height:320px;overflow:auto;margin-top:8px">
                    ${(state.repoBrowse.skills || []).map(sk => `
                      <div class="sw-catalog-row">
                        <div style="min-width:0;flex:1">
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                            <strong style="font-size:13px">${esc(sk.name)}</strong>
                            <span class="sw-pill sw-mono">${esc(sk.skillDir || '/')}</span>
                            ${sk.hasUpdate ? `<span class="sw-pill is-warn">${esc(t('sw.skillsHasUpdate'))}</span>` : ''}
                          </div>
                          ${sk.description ? `<div class="sw-clamp-2" style="font-size:12px;color:var(--text-secondary);margin-top:3px">${esc(sk.description)}</div>` : ''}
                        </div>
                        <button type="button" class="btn ${sk.installed ? 'btn-secondary' : 'btn-primary'} btn-sm"
                          data-install-repo-skill="${esc(sk.skillDir)}"
                          data-repo-owner="${esc(sk.owner)}" data-repo-name="${esc(sk.repo)}" data-repo-branch="${esc(sk.branch)}">
                          ${esc(sk.installed ? t('sw.skillsReinstall') : t('sw.skillsInstallOneClick'))}
                        </button>
                      </div>
                    `).join('') || `<div class="sw-empty">${esc(t('sw.skillsRepoEmpty'))}</div>`}
                  </div>
                ` : `<div style="font-size:12px;color:var(--text-tertiary)">${esc(t('sw.skillsRepoHint'))}</div>`
              )}
              </div>
            </div>
          ` : `
            <div style="display:flex;flex-direction:column;gap:12px">
              ${state.skillInstallMode === 'custom' ? `
                <div class="sw-form-grid">
                  <div>
                    <label class="sw-field-label">Slug</label>
                    <input class="sw-input sw-mono" id="sk-slug" placeholder="code-review-checklist">
                  </div>
                  <div>
                    <label class="sw-field-label">${esc(t('sw.promptsNameLabel'))}</label>
                    <input class="sw-input" id="sk-name">
                  </div>
                  <div class="wide">
                    <label class="sw-field-label">${esc(t('sw.promptsDescLabel'))}</label>
                    <input class="sw-input" id="sk-desc">
                  </div>
                  <div class="wide">
                    <label class="sw-field-label">SKILL.md</label>
                    <textarea class="sw-textarea" id="sk-content" style="min-height:110px"></textarea>
                  </div>
                </div>
              ` : (state.skillInstallMode === 'local' ? `
                <div>
                  <label class="sw-field-label">SKILL.md Path</label>
                  <input class="sw-input sw-mono" id="sk-local-path" placeholder="C:\\Users\\me\\.agents\\skills\\my-skill">
                </div>
              ` : `
                <div>
                  <label class="sw-field-label">SkillHub Slug</label>
                  <input class="sw-input sw-mono" id="sk-hub-slug" placeholder="github-pr-reviewer">
                </div>
              `)}
              <div>
                <label class="sw-field-label">${esc(t('sw.skillsInstallModeLabel'))}</label>
                <select class="sw-select" id="sk-install-mode" style="max-width:340px">
                  <option value="symlink" ${state.skillDistributeMode === 'symlink' ? 'selected' : ''}>${esc(t('sw.skillsInstallModeSymlink'))}</option>
                  <option value="copy" ${state.skillDistributeMode === 'copy' ? 'selected' : ''}>${esc(t('sw.skillsInstallModeCopy'))}</option>
                </select>
              </div>
            </div>
          `}
          ${(() => {
            const targetSet = new Set(Array.isArray(state.skillTargetApps)
              ? state.skillTargetApps
              : matrixApps.filter(a => installedSet.has(a.id)).map(a => a.id))
            const primaryTargets = matrixApps.filter(a => installedSet.has(a.id) || targetSet.has(a.id))
            const hiddenTargets = matrixApps.filter(a => !installedSet.has(a.id) && !targetSet.has(a.id))
            const visibleTargets = (primaryTargets.length === 0 || state.skillShowAllTargets) ? matrixApps : primaryTargets
            if (!matrixApps.length) return ''
            return `
              <div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border-secondary)">
                <label class="sw-field-label">${esc(t('sw.mcpEnableApps'))}</label>
                <div class="sw-chip-row">
                  ${visibleTargets.map(a => {
                    const isOn = targetSet.has(a.id)
                    const isInst = installedSet.has(a.id)
                    return `
                      <button type="button" class="sw-chip-toggle ${isOn ? 'is-on' : ''}" style="${!isInst && !isOn ? 'opacity:0.65' : ''}" data-sk-target-app="${esc(a.id)}">
                        ${renderAppIcon(a.id, a.glyph, 14)}
                        <span>${esc(a.name)}</span>
                      </button>
                    `
                  }).join('')}
                  ${primaryTargets.length > 0 && hiddenTargets.length > 0 ? `
                    <button type="button" class="sw-chip-more" id="btn-sk-toggle-targets">
                      ${esc(state.skillShowAllTargets
                        ? t('sw.matrixCollapseUninstalled')
                        : t('sw.matrixMoreUninstalled', { count: hiddenTargets.length }))}
                    </button>
                  ` : ''}
                </div>
              </div>
            `
          })()}
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-sk-cancel">${esc(t('common.cancel'))}</button>
            ${state.skillInstallMode !== 'github' ? `<button type="button" class="btn btn-primary btn-sm" id="btn-sk-submit">${esc(t('sw.skillsAddToCenter'))}</button>` : ''}
          </div>
        </div>
      ` : ''}

      ${discoveredView ? `
        <div class="sw-panel">
          <div class="sw-panel-head">
            <span class="sw-panel-title" id="sk-discover-title">${esc(discoveredView.title)}</span>
            <input class="sw-input" id="sk-discover-search" style="width:240px;height:30px;font-size:12px"
              value="${esc(state.discoveredQuery || '')}" placeholder="${esc(t('sw.skillsDiscoverSearchPh'))}">
          </div>
          <div class="sw-catalog-list" id="sk-discover-list">
            ${discoveredView.listHtml}
          </div>
        </div>
      ` : ''}

      ${state.skills.length ? `
        <div style="display:flex;flex-direction:column;gap:10px">
          ${state.skills.map(sk => {
            const enabledSet = new Set(sk.enabledApps || [])
            return `
              <div class="sw-panel" style="padding:14px 16px">
                <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap">
                  <div style="min-width:0;flex:1">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      <strong style="font-size:14px">${esc(sk.name)}</strong>
                      <span class="sw-pill sw-mono">${esc(sk.slug)}</span>
                      <span class="sw-pill">${esc(sk.installMode || 'symlink')}</span>
                      <span class="sw-pill is-router">${esc(t('sw.skillsDistributedCount', { count: enabledSet.size }))}</span>
                    </div>
                    ${sk.description ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:4px">${esc(sk.description)}</div>` : ''}
                  </div>
                  <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-skill-del="${esc(sk.slug)}">${esc(t('common.delete'))}</button>
                </div>
                <div class="sw-chip-row" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border-secondary)">
                  ${(() => {
                    const primaryApps = matrixApps.filter(a => installedSet.has(a.id) || enabledSet.has(a.id))
                    const hiddenApps = matrixApps.filter(a => !installedSet.has(a.id) && !enabledSet.has(a.id))
                    const isExpanded = state.expandedSkillApps.has(sk.slug)
                    const visibleApps = (primaryApps.length === 0 || isExpanded) ? matrixApps : primaryApps
                    return visibleApps.map(a => {
                      const isOn = enabledSet.has(a.id)
                      const isInstalled = installedSet.has(a.id)
                      return `
                        <button type="button" class="sw-chip-toggle ${isOn ? 'is-on' : ''}"
                          style="${!isInstalled && !isOn ? 'opacity:0.65' : ''}"
                          data-skill-toggle-slug="${esc(sk.slug)}" data-skill-toggle-app="${esc(a.id)}">
                          ${renderAppIcon(a.id, a.glyph, 14)}
                          <span>${esc(a.name)}</span>
                        </button>
                      `
                    }).join('') + (primaryApps.length > 0 && hiddenApps.length > 0 ? `
                      <button type="button" class="sw-chip-more" data-skill-expand-apps="${esc(sk.slug)}">
                        ${esc(isExpanded
                          ? t('sw.matrixCollapseUninstalled')
                          : t('sw.matrixMoreUninstalled', { count: hiddenApps.length }))}
                      </button>
                    ` : '')
                  })()}
                </div>
              </div>
            `
          }).join('')}
        </div>
      ` : `<div class="sw-empty">${esc(t('sw.skillsEmptyHub'))}</div>`}
    </div>
  `
}

function renderSnapshotsTab(state) {
  const appChoices = state.apps.length
    ? state.apps.map(a => ({ id: a.id, name: a.name }))
    : [
        { id: 'claude-code', name: 'Claude Code' },
        { id: 'codex', name: 'Codex CLI' },
        { id: 'chatgpt', name: 'ChatGPT Desktop' },
        { id: 'gemini-cli', name: 'Gemini CLI' },
        { id: 'antigravity', name: 'Antigravity' },
        { id: 'cursor', name: 'Cursor' },
        { id: 'openclaw', name: 'OpenClaw' },
      ]
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap">
      <select class="sw-select" id="snap-app-filter" style="width:200px">
        <option value="">${esc(t('sw.filterAllApps'))}</option>
        ${appChoices.map(a => `<option value="${esc(a.id)}" data-icon-app="${esc(a.id)}" ${state.appFilter === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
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
              <th>${esc(t('sw.snapColTarget'))}</th>
              <th>${esc(t('sw.snapColReason'))}</th>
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
}

function renderBody(page, state) {
  page.querySelectorAll('.sw-tab[data-tab]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.tab === state.tab)
  })
  const root = page.querySelector('#sw-assets-root')
  if (!root) return
  const remoteBar = renderRemoteNodeBar(getActiveSwitchNode())
  let tabHtml = ''
  if (state.tab === 'mcp') tabHtml = renderMcpTab(state)
  else if (state.tab === 'prompts') tabHtml = renderPromptsTab(state)
  else if (state.tab === 'skills') tabHtml = renderSkillsTab(state)
  else tabHtml = renderSnapshotsTab(state)
  root.innerHTML = remoteBar
    ? `<div style="display:flex;flex-direction:column;gap:14px">${remoteBar}${tabHtml}</div>`
    : tabHtml
  enhanceSwSelects(page)
}

async function runMcpDiffSync(page, state, triggerBtn = null) {
  try {
    const plan = await withButtonLoading(triggerBtn, () => api.switchMcpPlanSync())
    if (!plan) return
    await showConfigDiffModal(
      { files: plan?.files || [], warnings: [] },
      {
        onConfirm: async () => {
          try {
            const res = await api.switchMcpSync()
            state.mcpDirty = false
            const count = res?.filesWritten?.length || 0
            toast(count ? t('sw.mcpSyncWritten', { count }) : t('sw.mcpSyncUpToDate'), 'success')
            await loadData(page, state)
          } catch (err) {
            toast(err?.message || String(err), 'error')
            return false
          }
        },
      },
    )
  } catch (err) {
    toast(err?.message || String(err), 'error')
  }
}

function bindEvents(page, state) {
  const opQueues = new Map()
  let pendingMatrixSyncs = 0
  function enqueueAssetOp(key, task) {
    const prev = opQueues.get(key) || Promise.resolve()
    const next = prev.then(task, task)
    opQueues.set(key, next)
    next.finally(() => {
      if (opQueues.get(key) === next) opQueues.delete(key)
    })
    return next
  }

  page.addEventListener('compositionstart', e => {
    if (e.target.id === 'sk-discover-search') state.discoveredComposing = true
  })

  page.addEventListener('compositionend', e => {
    if (e.target.id === 'sk-discover-search') {
      state.discoveredComposing = false
      state.discoveredQuery = e.target.value
      const view = renderDiscoveredSkillsHtml(state)
      const titleEl = page.querySelector('#sk-discover-title')
      const listEl = page.querySelector('#sk-discover-list')
      if (titleEl) titleEl.textContent = view.title
      if (listEl) listEl.innerHTML = view.listHtml
    }
  })

  page.addEventListener('change', async e => {
    if (e.target.id === 'sk-zip-file' && e.target.files?.[0]) {
      const file = e.target.files[0]
      e.target.value = ''
      const zipLabel = e.target.closest('label')
      const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
      const enabledApps = Array.isArray(state.skillTargetApps)
        ? state.skillTargetApps
        : state.skillApps.filter(a => installedSet.has(a.id)).map(a => a.id)
      const installMode = state.skillDistributeMode || 'symlink'
      await withButtonLoading(zipLabel, async () => {
        try {
          const zipBase64 = await readFileAsBase64(file)
          const res = await api.switchSkillsInstallZip({
            filename: file.name,
            zipBase64,
            enabledApps,
            installMode,
          })
          toast(t('sw.skillsZipImported', { file: file.name, count: res?.count || 0 }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    if (e.target.id === 'sk-install-mode') {
      state.skillDistributeMode = e.target.value === 'copy' ? 'copy' : 'symlink'
      return
    }
    if (e.target.id === 'snap-app-filter') {
      state.appFilter = e.target.value
      try {
        const snapRes = await api.switchSnapshotsList(state.appFilter, 60)
        state.snapshots = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : []
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.id === 'mcp-transport' && state.editingMcp) {
      state.editingMcp.transport = e.target.value
      renderBody(page, state)
      return
    }
    if (e.target.id === 'mcp-tpl-select' && state.editingMcp) {
      const tpl = state.mcpTemplates.find(x => x.id === e.target.value)
      if (tpl) {
        state.editingMcp = {
          ...state.editingMcp,
          id: tpl.id,
          name: tpl.name,
          transport: tpl.transport,
          command: tpl.command || '',
          args: tpl.args || [],
          env: tpl.env || {},
          url: tpl.url || '',
          headers: tpl.headers || {},
          description: tpl.description || '',
          tags: tpl.tags || [],
        }
        renderBody(page, state)
      }
      return
    }
    if (e.target.matches('[data-prompt-sync-toggle]')) {
      const appId = e.target.dataset.promptSyncToggle
      if (e.target.checked) state.promptSyncTargets.add(appId)
      else state.promptSyncTargets.delete(appId)
      e.target.closest('.sw-target-chip')?.classList.toggle('is-checked', e.target.checked)
    }
  })

  page.addEventListener('input', e => {
    if (e.target.id === 'sk-discover-search') {
      state.discoveredQuery = e.target.value
      if (!state.discoveredComposing) {
        const view = renderDiscoveredSkillsHtml(state)
        const titleEl = page.querySelector('#sk-discover-title')
        const listEl = page.querySelector('#sk-discover-list')
        if (titleEl) titleEl.textContent = view.title
        if (listEl) listEl.innerHTML = view.listHtml
      }
    }
  })

  page.addEventListener('click', async e => {
    const backLocalBtn = e.target.closest('#btn-node-back-local')
    if (backLocalBtn) {
      await withButtonLoading(backLocalBtn, async () => {
        setActiveSwitchNode('local')
        toast(t('sw.switchedBackLocal'), 'success')
        await loadData(page, state)
      })
      return
    }

    const tabBtn = e.target.closest('[data-tab]')
    if (tabBtn) {
      state.tab = tabBtn.dataset.tab
      renderBody(page, state)
      return
    }
    const goAsset = e.target.closest('[data-go-asset]')
    if (goAsset) {
      navigate(goAsset.dataset.goAsset)
      return
    }

    // --- MCP 事件 ---
    if (e.target.closest('#btn-mcp-add') || e.target.closest('#btn-mcp-add-empty')) {
      const defaultApps = state.apps.filter(a => (a.installed || a.configExists) && a.capabilities?.mcp).map(a => a.id)
      state.editingMcp = {
        id: '',
        name: '',
        transport: 'stdio',
        command: 'npx',
        args: [],
        env: {},
        url: '',
        headers: {},
        description: '',
        enabledApps: defaultApps,
        _existing: false,
      }
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-mcp-cancel') || e.target.closest('#btn-mcp-cancel-2')) {
      state.editingMcp = null
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-mcp-ed-toggle-apps')) {
      state.mcpEditorShowAllApps = !state.mcpEditorShowAllApps
      renderBody(page, state)
      return
    }
    const expandMcpBtn = e.target.closest('[data-mcp-expand-apps]')
    if (expandMcpBtn) {
      const srvId = expandMcpBtn.dataset.mcpExpandApps
      if (state.expandedMcpApps.has(srvId)) state.expandedMcpApps.delete(srvId)
      else state.expandedMcpApps.add(srvId)
      renderBody(page, state)
      return
    }
    const expandSkillBtn = e.target.closest('[data-skill-expand-apps]')
    if (expandSkillBtn) {
      const slug = expandSkillBtn.dataset.skillExpandApps
      if (state.expandedSkillApps.has(slug)) state.expandedSkillApps.delete(slug)
      else state.expandedSkillApps.add(slug)
      renderBody(page, state)
      return
    }
    const edMcpAppBtn = e.target.closest('[data-ed-mcp-app]')
    if (edMcpAppBtn && state.editingMcp) {
      const appId = edMcpAppBtn.dataset.edMcpApp
      const set = new Set(state.editingMcp.enabledApps || [])
      if (set.has(appId)) set.delete(appId)
      else set.add(appId)
      state.editingMcp.enabledApps = Array.from(set)
      renderBody(page, state)
      return
    }
    const saveMcpBtn = e.target.closest('#btn-mcp-save')
    if (saveMcpBtn && state.editingMcp) {
      const transport = page.querySelector('#mcp-transport')?.value || 'stdio'
      const argsRaw = (page.querySelector('#mcp-args')?.value || '').trim()
      const payload = {
        id: page.querySelector('#mcp-id')?.value?.trim() || state.editingMcp.id,
        name: page.querySelector('#mcp-name')?.value?.trim() || '',
        transport,
        description: page.querySelector('#mcp-desc')?.value?.trim() || '',
        command: transport === 'stdio' ? (page.querySelector('#mcp-cmd')?.value?.trim() || '') : '',
        args: transport === 'stdio' && argsRaw ? splitShellArgs(argsRaw) : [],
        env: transport === 'stdio' ? parseKvLines(page.querySelector('#mcp-env')?.value) : {},
        url: transport !== 'stdio' ? (page.querySelector('#mcp-url')?.value?.trim() || '') : '',
        headers: transport !== 'stdio' ? parseKvLines(page.querySelector('#mcp-headers')?.value) : {},
        enabledApps: state.editingMcp.enabledApps || [],
      }
      await withButtonLoading(saveMcpBtn, async () => {
        try {
          // 保存即同步到全部勾选工具的配置文件，消除“中心保存但未下发”脑裂态
          const res = await api.switchMcpSave(payload, true)
          state.editingMcp = null
          state.mcpDirty = false
          const written = res?.sync?.filesWritten?.length ?? res?.filesWritten?.length ?? 0
          toast(written ? t('sw.mcpSyncWritten', { count: written }) : t('sw.mcpSavedCenter'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const editMcpBtn = e.target.closest('[data-mcp-edit]')
    if (editMcpBtn) {
      const srv = state.mcpServers.find(s => s.id === editMcpBtn.dataset.mcpEdit)
      if (srv) {
        state.editingMcp = { ...srv, _existing: true }
        renderBody(page, state)
      }
      return
    }
    const delMcpBtn = e.target.closest('[data-mcp-del]')
    if (delMcpBtn) {
      const id = delMcpBtn.dataset.mcpDel
      if (!await showConfirm(t('sw.mcpDeleteConfirm', { id }))) return
      await withButtonLoading(delMcpBtn, async () => {
        try {
          await api.switchMcpDelete(id, true)
          toast(t('sw.mcpDeletedSynced'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const toggleMcpBtn = e.target.closest('[data-mcp-toggle-srv]')
    if (toggleMcpBtn) {
      const srvId = toggleMcpBtn.dataset.mcpToggleSrv
      const appId = toggleMcpBtn.dataset.mcpToggleApp
      pendingMatrixSyncs++
      await withButtonLoading(toggleMcpBtn, async () => {
        try {
          await enqueueAssetOp(`mcp:${srvId}`, async () => {
            const srv = state.mcpServers.find(s => s.id === srvId)
            if (!srv) return
            const nextApps = new Set(srv.enabledApps || [])
            if (nextApps.has(appId)) nextApps.delete(appId)
            else nextApps.add(appId)
            const updatedApps = Array.from(nextApps)
            const res = await api.switchMcpSave({ ...srv, enabledApps: updatedApps }, true)
            srv.enabledApps = updatedApps
            state.mcpDirty = false
            toggleMcpBtn.classList.toggle('is-on', nextApps.has(appId))
            const written = res?.sync?.filesWritten?.length ?? res?.filesWritten?.length ?? 0
            if (written > 0) toast(t('sw.mcpSyncWritten', { count: written }), 'success')
          })
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          pendingMatrixSyncs--
          if (pendingMatrixSyncs === 0 && page.isConnected) {
            await loadData(page, state)
          }
        }
      }, { compact: true })
      return
    }
    const mcpImportBtn = e.target.closest('#btn-mcp-import') || e.target.closest('#btn-mcp-import-empty')
    if (mcpImportBtn) {
      await withButtonLoading(mcpImportBtn, async () => {
        try {
          const res = await api.switchMcpImportFromApps()
          toast(t('sw.mcpImportSummary', { imported: res?.imported || 0, merged: res?.merged || 0 }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const mcpSyncBtn = e.target.closest('#btn-mcp-sync') || e.target.closest('#btn-mcp-sync-2')
    if (mcpSyncBtn) {
      await runMcpDiffSync(page, state, mcpSyncBtn)
      return
    }

    // --- Prompts 事件（App-First 全局提示词工作台） ---
    const promptAppBtn = e.target.closest('[data-prompt-app]')
    if (promptAppBtn) {
      state.selectedPromptAppId = promptAppBtn.dataset.promptApp
      state.promptSyncPresetId = ''
      state.promptSyncTargets = new Set()
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-prompt-toggle-uninstalled')) {
      state.showAllPromptApps = !state.showAllPromptApps
      renderBody(page, state)
      return
    }
    const copyPathBtn = e.target.closest('[data-prompt-copy-path]')
    if (copyPathBtn) {
      const ok = await copyTextToClipboard(copyPathBtn.dataset.promptCopyPath)
      if (ok) toast(t('sw.promptPathCopied'), 'success')
      return
    }
    const importLiveBtn = e.target.closest('#btn-prompt-import-live') || e.target.closest('#btn-prompt-import-live-empty')
    if (importLiveBtn) {
      const selectedApp = ensureSelectedPromptApp(state)
      if (!selectedApp) return
      await withButtonLoading(importLiveBtn, async () => {
        try {
          await api.switchPromptsImportFromApp({ appId: selectedApp.appId })
          toast(t('sw.promptImportedLiveToast', { app: selectedApp.name }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    if (e.target.closest('#btn-prompt-new') || e.target.closest('#btn-prompt-new-empty')) {
      openPromptEditorModal(page, state, {})
      return
    }
    const editPrBtn = e.target.closest('[data-prompt-edit]')
    if (editPrBtn) {
      const preset = state.prompts.find(x => x.id === editPrBtn.dataset.promptEdit)
      if (preset) openPromptEditorModal(page, state, { preset })
      return
    }
    const tplPrBtn = e.target.closest('[data-prompt-tpl]')
    if (tplPrBtn) {
      const tpl = state.promptTemplates.find(x => x.id === tplPrBtn.dataset.promptTpl)
      if (tpl) openPromptEditorModal(page, state, { template: tpl })
      return
    }
    const enablePrBtn = e.target.closest('[data-prompt-enable]')
    if (enablePrBtn) {
      const selectedApp = ensureSelectedPromptApp(state)
      const preset = state.prompts.find(x => x.id === enablePrBtn.dataset.promptEnable)
      if (!selectedApp || !preset) return
      if (!await confirmPromptOverwrite([selectedApp])) return
      await withButtonLoading(enablePrBtn, async () => {
        try {
          await api.switchPromptsApply({
            presetId: preset.id,
            appIds: [selectedApp.appId],
            dryRun: false,
          })
          toast(t('sw.promptEnabledToast', { app: selectedApp.name, name: preset.name }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const deactivatePrBtn = e.target.closest('[data-prompt-deactivate]')
    if (deactivatePrBtn) {
      const selectedApp = ensureSelectedPromptApp(state)
      if (!selectedApp) return
      await withButtonLoading(deactivatePrBtn, async () => {
        try {
          await api.switchPromptsApply({
            presetId: '',
            appIds: [selectedApp.appId],
            dryRun: false,
          })
          toast(tr('sw.promptsDeactivated', '已停用 {app} 的全局提示词规则', { app: selectedApp.name }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const syncOpenBtn = e.target.closest('[data-prompt-sync-open]')
    if (syncOpenBtn) {
      const presetId = syncOpenBtn.dataset.promptSyncOpen
      if (state.promptSyncPresetId === presetId) {
        state.promptSyncPresetId = ''
        state.promptSyncTargets = new Set()
      } else {
        const selectedApp = ensureSelectedPromptApp(state)
        const preChecked = state.promptLiveApps
          .filter(a => a.appId !== selectedApp?.appId && a.matchedPresetId === presetId)
          .map(a => a.appId)
        state.promptSyncPresetId = presetId
        state.promptSyncTargets = new Set(preChecked)
      }
      renderBody(page, state)
      return
    }
    if (e.target.closest('[data-prompt-sync-cancel]')) {
      state.promptSyncPresetId = ''
      state.promptSyncTargets = new Set()
      renderBody(page, state)
      return
    }
    const syncApplyBtn = e.target.closest('[data-prompt-sync-apply]')
    if (syncApplyBtn) {
      const preset = state.prompts.find(x => x.id === syncApplyBtn.dataset.promptSyncApply)
      const targets = Array.from(state.promptSyncTargets)
      if (!preset) return
      if (!targets.length) {
        toast(t('sw.promptsNeedTarget'), 'warning')
        return
      }
      const targetObjs = targets.map(id => state.promptLiveApps.find(a => a.appId === id)).filter(Boolean)
      if (!await confirmPromptOverwrite(targetObjs)) return
      await withButtonLoading(syncApplyBtn, async () => {
        try {
          await api.switchPromptsApply({ presetId: preset.id, appIds: targets, dryRun: false })
          state.promptSyncPresetId = ''
          state.promptSyncTargets = new Set()
          toast(t('sw.promptSyncedOthersToast', { name: preset.name, count: targets.length }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const diffPrBtn = e.target.closest('[data-prompt-diff]')
    if (diffPrBtn) {
      const selectedApp = ensureSelectedPromptApp(state)
      const preset = state.prompts.find(x => x.id === diffPrBtn.dataset.promptDiff)
      if (!selectedApp || !preset) return
      let plan
      await withButtonLoading(diffPrBtn, async () => {
        try {
          plan = await api.switchPromptsApply({
            presetId: preset.id,
            appIds: [selectedApp.appId],
            dryRun: true,
          })
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      if (!plan) return
      await showConfigDiffModal(
        { files: plan?.files || [], warnings: plan?.warnings || [] },
        {
          onConfirm: async () => {
            try {
              await api.switchPromptsApply({ presetId: preset.id, appIds: [selectedApp.appId], dryRun: false })
              toast(t('sw.promptEnabledToast', { app: selectedApp.name, name: preset.name }), 'success')
              await loadData(page, state)
            } catch (err) {
              toast(err?.message || String(err), 'error')
              return false
            }
          },
        },
      )
      return
    }
    const delPrBtn = e.target.closest('[data-prompt-del]')
    if (delPrBtn) {
      const preset = state.prompts.find(x => x.id === delPrBtn.dataset.promptDel)
      if (!preset) return
      if (!await showConfirm(t('sw.promptsDeleteConfirm', { name: preset.name }))) return
      await withButtonLoading(delPrBtn, async () => {
        try {
          await api.switchPromptsDelete(preset.id)
          if (state.promptSyncPresetId === preset.id) {
            state.promptSyncPresetId = ''
            state.promptSyncTargets = new Set()
          }
          toast(t('sw.promptsDeletedToast'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    // --- Skills 事件 ---
    if (e.target.closest('#btn-skill-install-toggle')) {
      state.showSkillInstall = !state.showSkillInstall
      renderBody(page, state)
      return
    }
    if (e.target.closest('#btn-sk-cancel')) {
      state.showSkillInstall = false
      renderBody(page, state)
      return
    }
    const skModeBtn = e.target.closest('[data-sk-mode]')
    if (skModeBtn) {
      state.skillInstallMode = skModeBtn.dataset.skMode
      renderBody(page, state)
      return
    }
    const browseBtn = e.target.closest('[data-browse-repo-idx]')
    if (browseBtn) {
      const repo = state.skillRepos[Number(browseBtn.dataset.browseRepoIdx)]
      if (!repo) return
      const reqSeq = ++state.repoReqSeq
      state.repoLoading = true
      const browseBody = page.querySelector('#sk-repo-browse-body')
      if (browseBody) {
        browseBody.innerHTML = `<div class="sw-empty" style="display:flex;align-items:center;justify-content:center;gap:8px">${renderSpinner(14)}<span>${esc(t('sw.skillsRepoScanning'))}</span></div>`
      }
      await withButtonLoading(browseBtn, async () => {
        try {
          const res = await api.switchSkillsBrowseRepo({
            owner: repo.owner,
            repo: repo.repo,
            branch: repo.branch || 'main',
            subpath: repo.subpath || '',
          })
          if (reqSeq === state.repoReqSeq) state.repoBrowse = res
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          if (reqSeq === state.repoReqSeq) {
            state.repoLoading = false
            renderBody(page, state)
          }
        }
      }, { compact: true })
      return
    }
    const repoAddBtn = e.target.closest('#btn-sk-repo-add')
    if (repoAddBtn) {
      const owner = page.querySelector('#sk-repo-owner')?.value?.trim() || ''
      const repo = page.querySelector('#sk-repo-name')?.value?.trim() || ''
      const branch = page.querySelector('#sk-repo-branch')?.value?.trim() || 'main'
      const subpath = page.querySelector('#sk-repo-sub')?.value?.trim() || ''
      if (!owner || !repo) { toast(t('sw.skillsRepoNeedInput'), 'warning'); return }
      const reqSeq = ++state.repoReqSeq
      state.repoLoading = true
      const browseBody = page.querySelector('#sk-repo-browse-body')
      if (browseBody) {
        browseBody.innerHTML = `<div class="sw-empty" style="display:flex;align-items:center;justify-content:center;gap:8px">${renderSpinner(14)}<span>${esc(t('sw.skillsRepoScanning'))}</span></div>`
      }
      await withButtonLoading(repoAddBtn, async () => {
        try {
          const nextRepos = [
            ...state.skillRepos.filter(r => !(r.owner === owner && r.repo === repo && (r.subpath || '') === subpath)),
            { owner, repo, branch, subpath, name: subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}` },
          ]
          const saved = await api.switchSkillsSaveRepos(nextRepos)
          if (reqSeq === state.repoReqSeq) state.skillRepos = saved?.repos || nextRepos
          const res = await api.switchSkillsBrowseRepo({ owner, repo, branch, subpath })
          if (reqSeq === state.repoReqSeq) {
            state.repoBrowse = res
            toast(t('sw.skillsRepoScanned', { owner, repo }), 'success')
          }
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          if (reqSeq === state.repoReqSeq) {
            state.repoLoading = false
            renderBody(page, state)
          }
        }
      })
      return
    }
    if (e.target.closest('#btn-sk-toggle-targets')) {
      state.skillShowAllTargets = !state.skillShowAllTargets
      renderBody(page, state)
      return
    }
    const skTargetBtn = e.target.closest('[data-sk-target-app]')
    if (skTargetBtn) {
      const appId = skTargetBtn.dataset.skTargetApp
      const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
      const cur = new Set(Array.isArray(state.skillTargetApps)
        ? state.skillTargetApps
        : state.skillApps.filter(a => installedSet.has(a.id)).map(a => a.id))
      if (cur.has(appId)) cur.delete(appId)
      else cur.add(appId)
      state.skillTargetApps = Array.from(cur)
      renderBody(page, state)
      return
    }
    const instRepoBtn = e.target.closest('[data-install-repo-skill]')
    if (instRepoBtn) {
      const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
      const enabledApps = Array.isArray(state.skillTargetApps)
        ? state.skillTargetApps
        : state.skillApps.filter(a => installedSet.has(a.id)).map(a => a.id)
      const installMode = page.querySelector('#sk-install-mode')?.value || state.skillDistributeMode || 'symlink'
      await withButtonLoading(instRepoBtn, async () => {
        try {
          const res = await api.switchSkillsInstallRepoSkill({
            owner: instRepoBtn.dataset.repoOwner,
            repo: instRepoBtn.dataset.repoName,
            branch: instRepoBtn.dataset.repoBranch || 'main',
            skillDir: instRepoBtn.dataset.installRepoSkill,
            enabledApps,
            installMode,
          })
          toast(t('sw.skillsRepoInstalled', { slug: res?.skill?.slug || 'Skill', count: res?.filesCount || 1 }), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const skSubmitBtn = e.target.closest('#btn-sk-submit')
    if (skSubmitBtn) {
      const installMode = page.querySelector('#sk-install-mode')?.value || state.skillDistributeMode || 'symlink'
      const installedSet = new Set(state.apps.filter(a => Boolean(a.installed)).map(a => a.id))
      const enabledApps = Array.isArray(state.skillTargetApps)
        ? state.skillTargetApps
        : state.skillApps.filter(a => installedSet.has(a.id)).map(a => a.id)
      let payload
      if (state.skillInstallMode === 'local') {
        payload = {
          sourceType: 'local',
          sourcePath: page.querySelector('#sk-local-path')?.value?.trim() || '',
          installMode,
          enabledApps,
        }
      } else if (state.skillInstallMode === 'skillhub') {
        payload = {
          sourceType: 'skillhub',
          slug: page.querySelector('#sk-hub-slug')?.value?.trim() || '',
          installMode,
          enabledApps,
        }
      } else {
        payload = {
          sourceType: 'custom',
          slug: page.querySelector('#sk-slug')?.value?.trim() || '',
          name: page.querySelector('#sk-name')?.value?.trim() || '',
          description: page.querySelector('#sk-desc')?.value?.trim() || '',
          content: page.querySelector('#sk-content')?.value || '',
          installMode,
          enabledApps,
        }
      }
      await withButtonLoading(skSubmitBtn, async () => {
        try {
          await api.switchSkillsInstall(payload)
          state.showSkillInstall = false
          toast(t('sw.skillsAddedToast'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const adoptBtn = e.target.closest('[data-skill-adopt-path]')
    if (adoptBtn) {
      await withButtonLoading(adoptBtn, async () => {
        try {
          await api.switchSkillsScanImport({
            sourcePath: adoptBtn.dataset.skillAdoptPath,
            sourceAppId: adoptBtn.dataset.skillAdoptApp || '',
            installMode: state.skillDistributeMode || 'symlink',
          })
          toast(t('sw.skillsAdoptedToast'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const skToggleBtn = e.target.closest('[data-skill-toggle-slug]')
    if (skToggleBtn) {
      const slug = skToggleBtn.dataset.skillToggleSlug
      const appId = skToggleBtn.dataset.skillToggleApp
      pendingMatrixSyncs++
      await withButtonLoading(skToggleBtn, async () => {
        try {
          await enqueueAssetOp(`skill:${slug}`, async () => {
            const sk = state.skills.find(s => s.slug === slug)
            if (!sk) return
            const next = new Set(sk.enabledApps || [])
            if (next.has(appId)) next.delete(appId)
            else next.add(appId)
            const updatedApps = Array.from(next)
            const res = await api.switchSkillsToggle({ slug, enabledApps: updatedApps })
            sk.enabledApps = updatedApps
            skToggleBtn.classList.toggle('is-on', next.has(appId))
            if (res?.warnings?.length) toast(res.warnings[0], 'warning')
            else toast(t('sw.skillsTargetsUpdated', { slug }), 'success')
          })
        } catch (err) {
          toast(err?.message || String(err), 'error')
        } finally {
          pendingMatrixSyncs--
          if (pendingMatrixSyncs === 0) {
            await loadData(page, state)
          }
        }
      }, { compact: true })
      return
    }
    const skDelBtn = e.target.closest('[data-skill-del]')
    if (skDelBtn) {
      const slug = skDelBtn.dataset.skillDel
      if (!await showConfirm(t('sw.skillsDeleteConfirm', { slug }))) return
      await withButtonLoading(skDelBtn, async () => {
        try {
          await api.switchSkillsDelete(slug)
          toast(t('sw.skillsDeletedToast'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    // --- 快照事件 ---
    const snapRefreshBtn = e.target.closest('#btn-snap-refresh')
    if (snapRefreshBtn) {
      await withButtonLoading(snapRefreshBtn, async () => {
        try {
          const snapRes = await api.switchSnapshotsList(state.appFilter, 60)
          state.snapshots = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : []
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const restoreBtn = e.target.closest('[data-restore-snap]')
    if (restoreBtn) {
      const id = restoreBtn.dataset.restoreSnap
      const file = restoreBtn.dataset.restoreFile
      const ok = await showConfirm(t('sw.restoreConfirm', { file }))
      if (!ok) return
      await withButtonLoading(restoreBtn, async () => {
        try {
          await api.switchSnapshotRestore(id)
          toast(t('sw.restoredOk'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    }
  })
}
