/**
 * 跨工具统一共享资产中心（#/assets）
 *
 * 4 大核心标签页：
 * 1. MCP 矩阵（quote-aware args 分词、Diff + 快照写入、同步删除确认文案对齐）
 * 2. 全局 Prompts（未保存草稿预览 Diff 绝不提前写 DB，确认后才落盘）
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

function isPromptDraftClean(state) {
  const d = state.promptDraft
  if (!d?.id) return false
  const saved = state.prompts.find(p => p.id === d.id)
  if (!saved) return false
  return saved.name === d.name
    && (saved.description || '') === (d.description || '')
    && (saved.content || '') === (d.content || '')
}

function buildUnsavedPromptDiffPlan(state, targets) {
  const byPath = new Map()
  for (const appId of targets) {
    const live = state.promptLiveApps.find(a => a.appId === appId)
    if (!live?.promptFile) continue
    if (!byPath.has(live.promptFile)) {
      byPath.set(live.promptFile, live)
    }
  }
  const content = String(state.promptDraft?.content || '')
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const files = []
  for (const live of byPath.values()) {
    const isMdc = live.promptFile.toLowerCase().endsWith('.mdc')
    const rendered = isMdc && !content.trimStart().startsWith('---')
      ? ['---', 'alwaysApply: true', '---', '', ...lines]
      : lines
    const diffText = [
      `--- ${live.promptFile}`,
      `+++ ${live.promptFile}`,
      `@@ -0,0 +1,${rendered.length} @@`,
      ...rendered.map(l => `+${l}`),
    ].join('\n')
    files.push({
      path: live.promptFile,
      exists: live.exists,
      changed: true,
      summary: t('sw.diffWillChange'),
      diff: diffText,
    })
  }
  return {
    files,
    warnings: [t('sw.promptsDraftDiffWarning')],
  }
}

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const initialTab = sessionStorage.getItem('clawpanel_assets_tab') || 'mcp'
  sessionStorage.removeItem('clawpanel_assets_tab')

  const state = {
    tab: ['mcp', 'prompts', 'skills', 'snapshots'].includes(initialTab) ? initialTab : 'mcp',
    apps: [],
    mcpServers: [],
    mcpApps: [],
    mcpTemplates: [],
    mcpDirty: false,
    editingMcp: null,
    prompts: [],
    promptLiveApps: [],
    promptTemplates: [],
    selectedPromptId: '',
    promptDraft: null,
    promptTargetApps: new Set(),
    skillsCentralDir: '',
    skills: [],
    discoveredSkills: [],
    discoveredQuery: '',
    discoveredComposing: false,
    skillApps: [],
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

  bindEvents(page, state)
  loadData(page, state)
  return page
}

async function loadData(page, state) {
  try {
    const [appsRes, mcpRes, promptsRes, skillsRes, snapsRes, reposRes] = await Promise.all([
      api.switchAppsStatus(),
      api.switchMcpList().catch(() => ({ servers: [], supportedApps: [], templates: [] })),
      api.switchPromptsList().catch(() => ({ presets: [], liveApps: [], templates: [] })),
      api.switchSkillsList().catch(() => ({ skills: [], discovered: [], supportedApps: [] })),
      api.switchSnapshotsList(state.appFilter, 60).catch(() => ({ snapshots: [] })),
      api.switchSkillsListRepos().catch(() => ({ repos: [] })),
    ])
    state.skillRepos = Array.isArray(reposRes?.repos) ? reposRes.repos : []
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.mcpServers = Array.isArray(mcpRes?.servers) ? mcpRes.servers : []
    state.mcpApps = Array.isArray(mcpRes?.supportedApps) ? mcpRes.supportedApps : []
    state.mcpTemplates = Array.isArray(mcpRes?.templates) ? mcpRes.templates : []

    state.prompts = Array.isArray(promptsRes?.presets) ? promptsRes.presets : []
    state.promptLiveApps = Array.isArray(promptsRes?.liveApps) ? promptsRes.liveApps : []
    state.promptTemplates = Array.isArray(promptsRes?.templates) ? promptsRes.templates : []
    if (!state.promptDraft && state.prompts.length) {
      selectPrompt(state, state.prompts[0])
    } else if (state.selectedPromptId) {
      const updated = state.prompts.find(p => p.id === state.selectedPromptId)
      if (updated) selectPrompt(state, updated)
    }

    state.skillsCentralDir = skillsRes?.centralDir || ''
    state.skills = Array.isArray(skillsRes?.skills) ? skillsRes.skills : []
    state.discoveredSkills = Array.isArray(skillsRes?.discovered) ? skillsRes.discovered : []
    state.skillApps = Array.isArray(skillsRes?.supportedApps) ? skillsRes.supportedApps : []

    state.snapshots = Array.isArray(snapsRes?.snapshots) ? snapsRes.snapshots : []
    renderBody(page, state)
  } catch (err) {
    const root = page.querySelector('#sw-assets-root')
    const activeNode = getActiveSwitchNode()
    if (root) {
      root.innerHTML = `
        <div class="sw-empty">
          <div>${esc(activeNode.id !== 'local'
            ? t('sw.remoteNodeLoadFailed', { error: err?.message || String(err) })
            : (err?.message || String(err)))}</div>
          ${activeNode.id !== 'local' ? `<div style="margin-top:12px"><button type="button" class="btn btn-primary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button></div>` : ''}
        </div>
      `
    }
  }
}

function selectPrompt(state, preset) {
  state.selectedPromptId = preset?.id || ''
  state.promptDraft = preset
    ? { id: preset.id, name: preset.name, description: preset.description || '', content: preset.content || '' }
    : { id: '', name: '', description: '', content: '' }
  state.promptTargetApps = new Set(preset?.targetApps?.length ? preset.targetApps : (preset?.activeApps || []))
}

function orderedMatrixApps(allCatalogApps, stateApps) {
  const readySet = new Set(stateApps.filter(a => a.installed || a.configExists).map(a => a.id))
  return [...allCatalogApps].sort((a, b) => (readySet.has(b.id) ? 1 : 0) - (readySet.has(a.id) ? 1 : 0))
}

function renderMcpEditor(draft, state) {
  const isStdio = (draft.transport || 'stdio') === 'stdio'
  const matrixApps = orderedMatrixApps(state.mcpApps, state.apps)
  const enabledSet = new Set(draft.enabledApps || [])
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
            ${matrixApps.map(a => `
              <button type="button" class="sw-chip-toggle ${enabledSet.has(a.id) ? 'is-on' : ''}" data-ed-mcp-app="${esc(a.id)}">
                ${renderAppIcon(a.id, a.glyph, 14)}
                <span>${esc(a.name)}</span>
              </button>
            `).join('')}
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
  const readySet = new Set(state.apps.filter(a => a.installed || a.configExists).map(a => a.id))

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
                  ${matrixApps.map(a => {
                    const isOn = enabledSet.has(a.id)
                    const isReady = readySet.has(a.id)
                    return `
                      <button type="button" class="sw-chip-toggle ${isOn ? 'is-on' : ''}"
                        style="${!isReady && !isOn ? 'opacity:0.65' : ''}"
                        title="${esc(a.name)} (${esc(a.mcpFormat)})"
                        data-mcp-toggle-srv="${esc(srv.id)}" data-mcp-toggle-app="${esc(a.id)}">
                        ${renderAppIcon(a.id, a.glyph, 14)}
                        <span>${esc(a.name)}</span>
                      </button>
                    `
                  }).join('')}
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
  const draft = state.promptDraft || { id: '', name: '', description: '', content: '' }
  const existingLiveApps = state.promptLiveApps.filter(a => a.exists)
  const chars = (draft.content || '').length
  const estTokens = Math.ceil(chars / 3.2)

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <span class="sw-panel-title">${esc(t('sw.promptsTitle'))}</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            ${esc(t('sw.promptsDesc'))}
          </div>
        </div>
        <div class="sw-head-actions">
          ${existingLiveApps.length ? `
            <select class="sw-select" id="prompt-import-app" style="width:190px">
              <option value="">${esc(t('sw.promptImportApp'))}…</option>
              ${existingLiveApps.map(a => `<option value="${esc(a.appId)}" data-icon-app="${esc(a.appId)}">${esc(a.name)} (${a.bytes}B)</option>`).join('')}
            </select>
          ` : ''}
          <button type="button" class="btn btn-primary btn-sm" id="btn-prompt-new">+ ${esc(t('sw.promptNew'))}</button>
        </div>
      </div>

      <div class="sw-prompt-layout">
        <div class="sw-panel" style="display:flex;flex-direction:column;gap:8px;padding:12px">
          <div class="sw-section-title" style="margin-bottom:2px">${esc(t('sw.promptsSavedList', { count: state.prompts.length }))}</div>
          ${state.prompts.map(p => `
            <button type="button" class="sw-preset-item ${state.selectedPromptId === p.id ? 'is-active' : ''}" data-prompt-select="${esc(p.id)}">
              <strong style="font-size:13px">${esc(p.name)}</strong>
              <span style="font-size:11.5px;color:var(--text-secondary)">${esc(p.description || `${(p.content || '').length} chars`)}</span>
              ${p.activeApps?.length ? `<span class="sw-mono" style="font-size:10.5px;color:var(--accent)">${esc(t('sw.promptsActiveOn', { apps: p.activeApps.join(', ') }))}</span>` : ''}
            </button>
          `).join('')}
          ${!state.prompts.length ? `<div style="font-size:12px;color:var(--text-tertiary);padding:8px 2px">${esc(t('sw.promptsEmptyList'))}</div>` : ''}

          <div class="sw-section-title" style="margin-top:8px">${esc(t('sw.promptsQuickTemplates'))}</div>
          ${state.promptTemplates.map(tpl => `
            <button type="button" class="sw-preset-item" data-prompt-tpl="${esc(tpl.id)}">
              <strong style="font-size:12.5px">+ ${esc(tpl.name)}</strong>
              <span style="font-size:11px;color:var(--text-tertiary)">${esc(tpl.description)}</span>
            </button>
          `).join('')}
        </div>

        <div class="sw-panel" style="display:flex;flex-direction:column;gap:12px">
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">${esc(t('sw.promptsNameLabel'))}</label>
              <input class="sw-input" id="pr-name" value="${esc(draft.name || '')}">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.promptsDescLabel'))}</label>
              <input class="sw-input" id="pr-desc" value="${esc(draft.description || '')}">
            </div>
          </div>

          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
              <label class="sw-field-label" style="margin:0">${esc(t('sw.promptsContentLabel'))}</label>
              <span class="sw-mono" id="pr-counter" style="font-size:11px;color:var(--text-tertiary)">${esc(t('sw.promptsCounter', { chars, tokens: estTokens }))}</span>
            </div>
            <div class="sw-md-split">
              <textarea class="sw-textarea" id="pr-content" style="min-height:240px;font-size:12.5px">${esc(draft.content || '')}</textarea>
              <div class="sw-md-preview" id="pr-preview">${renderSimpleMarkdown(draft.content || '')}</div>
            </div>
          </div>

          <div>
            <label class="sw-field-label">${esc(t('sw.promptsTargetsLabel'))}</label>
            <div class="sw-chip-row">
              ${state.promptLiveApps.map(a => {
                const selected = state.promptTargetApps.has(a.appId)
                const matched = draft.id && a.matchedPresetId === draft.id
                return `
                  <button type="button" class="sw-chip-toggle ${selected ? 'is-on' : ''}"
                    title="${esc(a.promptFile)}" data-pr-app="${esc(a.appId)}">
                    ${renderAppIcon(a.appId, a.glyph, 14)}
                    <span>${esc(a.name)}${matched ? ' ✓' : ''}</span>
                  </button>
                `
              }).join('')}
            </div>
          </div>

          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border-secondary)">
            <div>
              ${draft.id ? `<button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" id="btn-pr-delete">${esc(t('common.delete'))}</button>` : ''}
            </div>
            <div class="sw-head-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-pr-save">${esc(t('sw.promptsSaveOnly'))}</button>
              <button type="button" class="btn btn-primary btn-sm" id="btn-pr-apply">${esc(t('sw.promptApplyDiff'))}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `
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
  const readySet = new Set(state.apps.filter(a => a.installed || a.configExists).map(a => a.id))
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
            ${esc(t('sw.skillsImportZip'))}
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
                  ${matrixApps.map(a => {
                    const isOn = enabledSet.has(a.id)
                    const isReady = readySet.has(a.id)
                    return `
                      <button type="button" class="sw-chip-toggle ${isOn ? 'is-on' : ''}"
                        style="${!isReady && !isOn ? 'opacity:0.65' : ''}"
                        data-skill-toggle-slug="${esc(sk.slug)}" data-skill-toggle-app="${esc(a.id)}">
                        ${renderAppIcon(a.id, a.glyph, 14)}
                        <span>${esc(a.name)}</span>
                      </button>
                    `
                  }).join('')}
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
  if (state.tab === 'mcp') root.innerHTML = renderMcpTab(state)
  else if (state.tab === 'prompts') root.innerHTML = renderPromptsTab(state)
  else if (state.tab === 'skills') root.innerHTML = renderSkillsTab(state)
  else root.innerHTML = renderSnapshotsTab(state)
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
      await withButtonLoading(zipLabel, async () => {
        try {
          const zipBase64 = await readFileAsBase64(file)
          const res = await api.switchSkillsInstallZip({ filename: file.name, zipBase64 })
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
    if (e.target.id === 'prompt-import-app' && e.target.value) {
      const appId = e.target.value
      e.target.value = ''
      const trigger = page.querySelector('[data-sw-for="prompt-import-app"] .sw-cselect-trigger')
      await withButtonLoading(trigger, async () => {
        try {
          const res = await api.switchPromptsImportFromApp({ appId })
          if (res?.preset) selectPrompt(state, res.preset)
          toast(t('sw.promptsImportedToast'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    }
  })

  page.addEventListener('input', e => {
    if (e.target.id === 'pr-content' && state.promptDraft) {
      state.promptDraft.content = e.target.value
      const preview = page.querySelector('#pr-preview')
      if (preview) preview.innerHTML = renderSimpleMarkdown(e.target.value)
      const counter = page.querySelector('#pr-counter')
      if (counter) {
        const chars = e.target.value.length
        counter.textContent = t('sw.promptsCounter', { chars, tokens: Math.ceil(chars / 3.2) })
      }
    }
    if (e.target.id === 'pr-name' && state.promptDraft) state.promptDraft.name = e.target.value
    if (e.target.id === 'pr-desc' && state.promptDraft) state.promptDraft.description = e.target.value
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
          await api.switchMcpSave(payload, false)
          state.editingMcp = null
          state.mcpDirty = true
          toast(t('sw.mcpSavedCenter'), 'success')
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
            await api.switchMcpSave({ ...srv, enabledApps: updatedApps }, false)
            srv.enabledApps = updatedApps
            state.mcpDirty = true
            toggleMcpBtn.classList.toggle('is-on', nextApps.has(appId))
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

    // --- Prompts 事件 ---
    if (e.target.closest('#btn-prompt-new')) {
      selectPrompt(state, null)
      renderBody(page, state)
      return
    }
    const selPrBtn = e.target.closest('[data-prompt-select]')
    if (selPrBtn) {
      const p = state.prompts.find(x => x.id === selPrBtn.dataset.promptSelect)
      if (p) {
        selectPrompt(state, p)
        renderBody(page, state)
      }
      return
    }
    const tplPrBtn = e.target.closest('[data-prompt-tpl]')
    if (tplPrBtn) {
      const tpl = state.promptTemplates.find(x => x.id === tplPrBtn.dataset.promptTpl)
      if (tpl) {
        state.selectedPromptId = ''
        state.promptDraft = { id: '', name: tpl.name, description: tpl.description, content: tpl.content }
        state.promptTargetApps = new Set()
        renderBody(page, state)
      }
      return
    }
    const prAppBtn = e.target.closest('[data-pr-app]')
    if (prAppBtn) {
      const id = prAppBtn.dataset.prApp
      if (state.promptTargetApps.has(id)) state.promptTargetApps.delete(id)
      else state.promptTargetApps.add(id)
      renderBody(page, state)
      return
    }
    const savePrBtn = e.target.closest('#btn-pr-save')
    if (savePrBtn && state.promptDraft) {
      await withButtonLoading(savePrBtn, async () => {
        try {
          const res = await api.switchPromptsSave({
            ...state.promptDraft,
            targetApps: Array.from(state.promptTargetApps),
          })
          if (res?.preset) selectPrompt(state, res.preset)
          toast(t('sw.promptsSavedToast'), 'success')
          await loadData(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const applyPrBtn = e.target.closest('#btn-pr-apply')
    if (applyPrBtn && state.promptDraft) {
      const targets = Array.from(state.promptTargetApps)
      if (!targets.length) {
        toast(t('sw.promptsNeedTarget'), 'warning')
        return
      }
      const draftSnapshot = { ...state.promptDraft }
      let plan
      await withButtonLoading(applyPrBtn, async () => {
        try {
          const cleanSaved = isPromptDraftClean(state)
          if (cleanSaved) {
            plan = await api.switchPromptsApply({
              presetId: draftSnapshot.id,
              appIds: targets,
              dryRun: true,
            })
          } else {
            // 未保存草稿在弹窗预览阶段绝不提前写入数据库；仅当用户明确点击确认后才保存并落盘
            plan = buildUnsavedPromptDiffPlan(state, targets)
          }
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      if (!plan) return

      await showConfigDiffModal(
        {
          files: plan?.files || [],
          warnings: plan?.warnings || [],
        },
        {
          onConfirm: async () => {
            try {
              const saved = await api.switchPromptsSave({
                ...draftSnapshot,
                targetApps: targets,
              })
              const presetId = saved?.preset?.id
              await api.switchPromptsApply({ presetId, appIds: targets, dryRun: false })
              selectPrompt(state, saved.preset)
              toast(t('sw.promptsAppliedToast'), 'success')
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
    const delPrBtn = e.target.closest('#btn-pr-delete')
    if (delPrBtn && state.promptDraft?.id) {
      if (!await showConfirm(t('sw.promptsDeleteConfirm', { name: state.promptDraft.name }))) return
      await withButtonLoading(delPrBtn, async () => {
        try {
          await api.switchPromptsDelete(state.promptDraft.id)
          selectPrompt(state, null)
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
    const instRepoBtn = e.target.closest('[data-install-repo-skill]')
    if (instRepoBtn) {
      await withButtonLoading(instRepoBtn, async () => {
        try {
          const res = await api.switchSkillsInstallRepoSkill({
            owner: instRepoBtn.dataset.repoOwner,
            repo: instRepoBtn.dataset.repoName,
            branch: instRepoBtn.dataset.repoBranch || 'main',
            skillDir: instRepoBtn.dataset.installRepoSkill,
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
      let payload
      if (state.skillInstallMode === 'local') {
        payload = {
          sourceType: 'local',
          sourcePath: page.querySelector('#sk-local-path')?.value?.trim() || '',
          installMode,
        }
      } else if (state.skillInstallMode === 'skillhub') {
        payload = {
          sourceType: 'skillhub',
          slug: page.querySelector('#sk-hub-slug')?.value?.trim() || '',
          installMode,
        }
      } else {
        payload = {
          sourceType: 'custom',
          slug: page.querySelector('#sk-slug')?.value?.trim() || '',
          name: page.querySelector('#sk-name')?.value?.trim() || '',
          description: page.querySelector('#sk-desc')?.value?.trim() || '',
          content: page.querySelector('#sk-content')?.value || '',
          installMode,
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
