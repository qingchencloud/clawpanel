/**
 * 跨工具统一共享资产中心（#/assets）
 *
 * 4 大核心标签页：
 * 1. MCP 矩阵（stdio / http / sse 跨 15 款工具勾选同步、内置模板、从本机工具一键导入、Diff + 快照写入）
 * 2. 全局 Prompts（多套 Markdown 规则预设、实时预览、从现有工具反向导入、Diff + 快照应用）
 * 3. Skills 中心仓（统一 SSOT 目录、自动发现本机未纳管 Skill、一键纳管与跨工具安全分发）
 * 4. 配置快照与回滚（覆盖 Provider / MCP / Prompt 的 SHA-256 原子快照一键字节级回滚）
 */
import { api } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { showConfigDiffModal } from '../components/config-diff-modal.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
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
  return out.join('') || '<span style="color:var(--text-tertiary)">（空内容）</span>'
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

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const initialTab = sessionStorage.getItem('clawpanel_assets_tab') || 'mcp'
  sessionStorage.removeItem('clawpanel_assets_tab')

  const state = {
    tab: ['mcp', 'prompts', 'skills', 'snapshots'].includes(initialTab) ? initialTab : 'mcp',
    apps: [],
    // MCP
    mcpServers: [],
    mcpApps: [],
    mcpTemplates: [],
    mcpDirty: false,
    editingMcp: null,
    // Prompts
    prompts: [],
    promptLiveApps: [],
    promptTemplates: [],
    selectedPromptId: '',
    promptDraft: null,
    promptTargetApps: new Set(),
    // Skills
    skillsCentralDir: '',
    skills: [],
    discoveredSkills: [],
    discoveredQuery: '',
    skillApps: [],
    skillRepos: [],
    repoBrowse: null,
    repoLoading: false,
    showSkillInstall: false,
    skillInstallMode: 'github',
    // Snapshots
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
      api.switchAppsStatus().catch(() => ({ apps: [] })),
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
    if (root) root.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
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
        <span class="sw-panel-title">${esc(draft.id ? `编辑 MCP · ${draft.id}` : t('sw.mcpNew'))}</span>
        <div class="sw-head-actions">
          ${!draft.id && state.mcpTemplates.length ? `
            <select class="sw-select" id="mcp-tpl-select" style="width:210px">
              <option value="">从常用模板快速填充…</option>
              ${state.mcpTemplates.map(tpl => `<option value="${esc(tpl.id)}">${esc(tpl.name)}</option>`).join('')}
            </select>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm" id="btn-mcp-cancel">${esc(t('common.cancel'))}</button>
        </div>
      </div>

      <div class="sw-form-grid">
        <div>
          <label class="sw-field-label">服务器名称</label>
          <input class="sw-input" id="mcp-name" value="${esc(draft.name || '')}" placeholder="例如 Context7 文档检索">
        </div>
        <div>
          <label class="sw-field-label">唯一标识 ID（写入配置键名）</label>
          <input class="sw-input sw-mono" id="mcp-id" value="${esc(draft.id || '')}" placeholder="例如 context7" ${draft._existing ? 'readonly' : ''}>
        </div>
        <div>
          <label class="sw-field-label">传输协议</label>
          <select class="sw-select" id="mcp-transport">
            <option value="stdio" ${isStdio ? 'selected' : ''}>stdio（本地命令行）</option>
            <option value="http" ${draft.transport === 'http' ? 'selected' : ''}>HTTP（Streamable HTTP）</option>
            <option value="sse" ${draft.transport === 'sse' ? 'selected' : ''}>SSE（Server-Sent Events）</option>
          </select>
        </div>
        <div>
          <label class="sw-field-label">说明（可选）</label>
          <input class="sw-input" id="mcp-desc" value="${esc(draft.description || '')}" placeholder="用途简介">
        </div>

        ${isStdio ? `
          <div>
            <label class="sw-field-label">启动命令（command）</label>
            <input class="sw-input sw-mono" id="mcp-cmd" value="${esc(draft.command || '')}" placeholder="npx / uvx / node">
          </div>
          <div>
            <label class="sw-field-label">参数（每行一个或空格分隔）</label>
            <input class="sw-input sw-mono" id="mcp-args" value="${esc((draft.args || []).join(' '))}" placeholder="-y @upstash/context7-mcp">
          </div>
          <div class="wide">
            <label class="sw-field-label">环境变量（每行 KEY=VALUE）</label>
            <textarea class="sw-textarea" id="mcp-env" style="min-height:66px" placeholder="GITHUB_PERSONAL_ACCESS_TOKEN=ghp_...">${esc(formatKvLines(draft.env))}</textarea>
          </div>
        ` : `
          <div class="wide">
            <label class="sw-field-label">远程端点 URL</label>
            <input class="sw-input sw-mono" id="mcp-url" value="${esc(draft.url || '')}" placeholder="https://mcp.example.com/v1">
          </div>
          <div class="wide">
            <label class="sw-field-label">请求头 Headers（每行 Key=Value）</label>
            <textarea class="sw-textarea" id="mcp-headers" style="min-height:66px" placeholder="Authorization=Bearer ...">${esc(formatKvLines(draft.headers))}</textarea>
          </div>
        `}

        <div class="wide">
          <label class="sw-field-label">启用到哪些工具（勾选后同步写入对应原生格式）</label>
          <div class="sw-chip-row">
            ${matrixApps.map(a => `
              <button type="button" class="sw-chip-toggle ${enabledSet.has(a.id) ? 'is-on' : ''}" data-ed-mcp-app="${esc(a.id)}">
                <span class="sw-chip-glyph">${esc(a.glyph || 'AI')}</span>
                <span>${esc(a.name)}</span>
              </button>
            `).join('')}
          </div>
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-mcp-cancel-2">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-mcp-save">保存至中心库</button>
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
          <span class="sw-panel-title">跨工具 MCP 矩阵（${state.mcpServers.length} 项）</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            一处编辑，自动按各工具原生格式同步（JSON / Codex 无损 TOML / Gemini httpUrl / OpenCode / Hermes YAML），绝不删除未纳管的手动配置。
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
              ? `${srv.command} ${(srv.args || []).join(' ')}`.trim()
              : srv.url
            return `
              <div class="sw-panel" style="padding:14px 16px">
                <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap">
                  <div style="min-width:0;flex:1">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      <strong style="font-size:14px">${esc(srv.name)}</strong>
                      <span class="sw-pill sw-mono">${esc(srv.id)}</span>
                      <span class="sw-pill is-router sw-mono">${esc(srv.transport)}</span>
                      <span class="sw-pill">已勾选 ${enabledSet.size} 个工具</span>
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
                        <span class="sw-chip-glyph">${esc(a.glyph || 'AI')}</span>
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
          <div style="font-size:13.5px;color:var(--text-secondary)">中心库尚未添加 MCP 服务器。你可以直接扫描本机已安装的 Claude Code / Codex / Antigravity / Cursor 一键导入，或从常用模板快速添加。</div>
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
          <span class="sw-panel-title">跨工具全局 Prompts / 规则预设</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            统一维护 CLAUDE.md / AGENTS.md / GEMINI.md / QWEN.md / SOUL.md，应用前自动留存快照随时回滚。
          </div>
        </div>
        <div class="sw-head-actions">
          ${existingLiveApps.length ? `
            <select class="sw-select" id="prompt-import-app" style="width:190px">
              <option value="">${esc(t('sw.promptImportApp'))}…</option>
              ${existingLiveApps.map(a => `<option value="${esc(a.appId)}">${esc(a.name)} (${a.bytes}B)</option>`).join('')}
            </select>
          ` : ''}
          <button type="button" class="btn btn-primary btn-sm" id="btn-prompt-new">+ ${esc(t('sw.promptNew'))}</button>
        </div>
      </div>

      <div class="sw-prompt-layout">
        <div class="sw-panel" style="display:flex;flex-direction:column;gap:8px;padding:12px">
          <div class="sw-section-title" style="margin-bottom:2px">已保存预设 (${state.prompts.length})</div>
          ${state.prompts.map(p => `
            <button type="button" class="sw-preset-item ${state.selectedPromptId === p.id ? 'is-active' : ''}" data-prompt-select="${esc(p.id)}">
              <strong style="font-size:13px">${esc(p.name)}</strong>
              <span style="font-size:11.5px;color:var(--text-secondary)">${esc(p.description || `${(p.content || '').length} 字符`)}</span>
              ${p.activeApps?.length ? `<span class="sw-mono" style="font-size:10.5px;color:var(--accent)">生效：${esc(p.activeApps.join(', '))}</span>` : ''}
            </button>
          `).join('')}
          ${!state.prompts.length ? '<div style="font-size:12px;color:var(--text-tertiary);padding:8px 2px">暂无已保存预设，可点下方模板或从本机工具导入。</div>' : ''}

          <div class="sw-section-title" style="margin-top:8px">快速模板</div>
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
              <label class="sw-field-label">预设名称</label>
              <input class="sw-input" id="pr-name" value="${esc(draft.name || '')}" placeholder="例如：主力全栈工程规范">
            </div>
            <div>
              <label class="sw-field-label">简介</label>
              <input class="sw-input" id="pr-desc" value="${esc(draft.description || '')}" placeholder="简述适用场景">
            </div>
          </div>

          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
              <label class="sw-field-label" style="margin:0">Markdown 规则正文（左编辑 · 右实时预览）</label>
              <span class="sw-mono" id="pr-counter" style="font-size:11px;color:var(--text-tertiary)">${chars} 字符 · ~${estTokens} tokens</span>
            </div>
            <div class="sw-md-split">
              <textarea class="sw-textarea" id="pr-content" style="min-height:240px;font-size:12.5px">${esc(draft.content || '')}</textarea>
              <div class="sw-md-preview" id="pr-preview">${renderSimpleMarkdown(draft.content || '')}</div>
            </div>
          </div>

          <div>
            <label class="sw-field-label">选择要写入同步的目标工具（带 ✓ 表示当前磁盘文件与此预设一致）</label>
            <div class="sw-chip-row">
              ${state.promptLiveApps.map(a => {
                const selected = state.promptTargetApps.has(a.appId)
                const matched = draft.id && a.matchedPresetId === draft.id
                return `
                  <button type="button" class="sw-chip-toggle ${selected ? 'is-on' : ''}"
                    title="${esc(a.promptFile)}" data-pr-app="${esc(a.appId)}">
                    <span class="sw-chip-glyph">${esc(a.glyph || 'AI')}</span>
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
              <button type="button" class="btn btn-secondary btn-sm" id="btn-pr-save">仅保存预设</button>
              <button type="button" class="btn btn-primary btn-sm" id="btn-pr-apply">${esc(t('sw.promptApplyDiff'))}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `
}

function renderSkillsTab(state) {
  const matrixApps = orderedMatrixApps(state.skillApps, state.apps)
  const readySet = new Set(state.apps.filter(a => a.installed || a.configExists).map(a => a.id))

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <span class="sw-panel-title">跨工具 Skills 中心仓（${state.skills.length} 已纳管 · ${state.discoveredSkills.length} 本机可纳管）</span>
          <div class="sw-mono" style="font-size:11.5px;color:var(--text-tertiary);margin-top:3px">
            SSOT 目录：${esc(state.skillsCentralDir || '~/.openclaw/clawpanel/skills')}
          </div>
        </div>
        <div class="sw-head-actions">
          <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin:0">
            导入 .zip 技能包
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
              <button type="button" class="sw-tab ${state.skillInstallMode === 'github' ? 'is-active' : ''}" data-sk-mode="github">GitHub 仓库发现</button>
              <button type="button" class="sw-tab ${state.skillInstallMode === 'custom' ? 'is-active' : ''}" data-sk-mode="custom">自定义编写</button>
              <button type="button" class="sw-tab ${state.skillInstallMode === 'local' ? 'is-active' : ''}" data-sk-mode="local">本地目录导入</button>
              <button type="button" class="sw-tab ${state.skillInstallMode === 'skillhub' ? 'is-active' : ''}" data-sk-mode="skillhub">SkillHub Slug</button>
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
              <div class="sw-form-grid" style="grid-template-columns:1fr 1fr 0.7fr 0.8fr auto">
                <input class="sw-input sw-mono" id="sk-repo-owner" placeholder="owner (如 anthropics)">
                <input class="sw-input sw-mono" id="sk-repo-name" placeholder="repo (如 skills)">
                <input class="sw-input sw-mono" id="sk-repo-branch" value="main" placeholder="分支">
                <input class="sw-input sw-mono" id="sk-repo-sub" placeholder="子目录(可选)">
                <button type="button" class="btn btn-secondary btn-sm" id="btn-sk-repo-add">添加并浏览</button>
              </div>
              ${state.repoLoading ? '<div class="sw-empty">正在通过 GitHub API（遵循出站代理）扫描仓库 SKILL.md…</div>' : (
                state.repoBrowse ? `
                  <div style="font-size:12px;color:var(--text-secondary)">
                    仓库 <span class="sw-mono">${esc(state.repoBrowse.owner)}/${esc(state.repoBrowse.repo)}@${esc(state.repoBrowse.branch)}</span> 共发现 <strong>${state.repoBrowse.count || 0}</strong> 个技能：
                  </div>
                  <div class="sw-catalog-list" style="max-height:280px;overflow:auto">
                    ${(state.repoBrowse.skills || []).map(sk => `
                      <div class="sw-catalog-row">
                        <div style="min-width:0;flex:1">
                          <strong style="font-size:13px">${esc(sk.name)}</strong>
                          <span class="sw-pill sw-mono" style="margin-left:6px">${esc(sk.skillDir || '/')}</span>
                        </div>
                        <button type="button" class="btn ${sk.installed ? 'btn-secondary' : 'btn-primary'} btn-sm"
                          data-install-repo-skill="${esc(sk.skillDir)}"
                          data-repo-owner="${esc(sk.owner)}" data-repo-name="${esc(sk.repo)}" data-repo-branch="${esc(sk.branch)}">
                          ${sk.installed ? '重新下载覆盖' : '一键安装到中心仓'}
                        </button>
                      </div>
                    `).join('') || '<div class="sw-empty">该仓库路径下未找到 SKILL.md</div>'}
                  </div>
                ` : '<div style="font-size:12px;color:var(--text-tertiary)">点击上方任意预设仓库卡片，或在输入框添加自定义 GitHub 技能仓库即可一键浏览安装。</div>'
              )}
            </div>
          ` : (state.skillInstallMode === 'custom' ? `
            <div class="sw-form-grid">
              <div>
                <label class="sw-field-label">Skill 标识（slug）</label>
                <input class="sw-input sw-mono" id="sk-slug" placeholder="例如 code-review-checklist">
              </div>
              <div>
                <label class="sw-field-label">显示名称</label>
                <input class="sw-input" id="sk-name" placeholder="例如 代码评审清单">
              </div>
              <div class="wide">
                <label class="sw-field-label">简介</label>
                <input class="sw-input" id="sk-desc" placeholder="一句话说明何时触发该技能">
              </div>
              <div class="wide">
                <label class="sw-field-label">SKILL.md 正文</label>
                <textarea class="sw-textarea" id="sk-content" style="min-height:110px" placeholder="在这里填写技能说明与执行步骤…"></textarea>
              </div>
            </div>
          ` : (state.skillInstallMode === 'local' ? `
            <div>
              <label class="sw-field-label">包含 SKILL.md 的本地目录绝对路径</label>
              <input class="sw-input sw-mono" id="sk-local-path" placeholder="例如 C:\\Users\\me\\.agents\\skills\\my-skill">
            </div>
          ` : `
            <div>
              <label class="sw-field-label">SkillHub 技能 Slug</label>
              <input class="sw-input sw-mono" id="sk-hub-slug" placeholder="例如 github-pr-reviewer">
            </div>
          `))}
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-sk-cancel">${esc(t('common.cancel'))}</button>
            ${state.skillInstallMode !== 'github' ? '<button type="button" class="btn btn-primary btn-sm" id="btn-sk-submit">添加到中心仓</button>' : ''}
          </div>
        </div>
      ` : ''}

      ${state.discoveredSkills.length ? (() => {
        const q = (state.discoveredQuery || '').trim().toLowerCase()
        const filtered = q
          ? state.discoveredSkills.filter(item =>
              `${item.name} ${item.slug} ${item.description} ${item.sourceAppName}`.toLowerCase().includes(q)
            )
          : state.discoveredSkills
        return `
        <div class="sw-panel">
          <div class="sw-panel-head">
            <span class="sw-panel-title">发现本机未纳管 Skills（${filtered.length} / ${state.discoveredSkills.length}）</span>
            <input class="sw-input" id="sk-discover-search" style="width:240px;height:30px;font-size:12px"
              value="${esc(state.discoveredQuery || '')}" placeholder="搜索本机可纳管 Skills…">
          </div>
          <div class="sw-catalog-list" id="sk-discover-list">
            ${filtered.slice(0, 40).map(item => `
              <div class="sw-catalog-row">
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <strong style="font-size:13px">${esc(item.name)}</strong>
                    ${item.name.toLowerCase() !== item.slug.toLowerCase() ? `<span class="sw-pill sw-mono">${esc(item.slug)}</span>` : ''}
                    <span class="sw-pill is-ok">来自 ${esc(item.sourceAppName)}</span>
                  </div>
                  <div class="sw-clamp-2" style="font-size:12px;color:var(--text-secondary);margin-top:2px" title="${esc(item.description || item.sourcePath)}">${esc(item.description || item.sourcePath)}</div>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" style="flex-shrink:0"
                  data-skill-adopt-path="${esc(item.sourcePath)}" data-skill-adopt-app="${esc(item.sourceAppId)}">
                  ${esc(t('sw.skillsAdopt'))}
                </button>
              </div>
            `).join('') || '<div class="sw-empty">未找到匹配的 Skill</div>'}
          </div>
        </div>
      `
      })() : ''}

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
                      <span class="sw-pill is-router">已分发 ${enabledSet.size} 个工具</span>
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
                        <span class="sw-chip-glyph">${esc(a.glyph || 'AI')}</span>
                        <span>${esc(a.name)}</span>
                      </button>
                    `
                  }).join('')}
                </div>
              </div>
            `
          }).join('')}
        </div>
      ` : '<div class="sw-empty">中心仓暂无已纳管的 Skill；可从上方「发现本机未纳管 Skills」一键纳管，或点击「新建 / 安装 Skill」。</div>'}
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
        ${appChoices.map(a => `<option value="${esc(a.id)}" ${state.appFilter === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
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
}

async function runMcpDiffSync(page, state) {
  try {
    const plan = await api.switchMcpPlanSync()
    const ok = await showConfigDiffModal({ files: plan?.files || [], warnings: [] })
    if (!ok) return
    const res = await api.switchMcpSync()
    state.mcpDirty = false
    const count = res?.filesWritten?.length || 0
    toast(count ? `已安全同步 ${count} 个配置文件并生成回滚快照` : '所有目标配置文件已是最新', 'success')
    await loadData(page, state)
  } catch (err) {
    toast(err?.message || String(err), 'error')
  }
}

function bindEvents(page, state) {
  page.addEventListener('change', async e => {
    if (e.target.id === 'sk-zip-file' && e.target.files?.[0]) {
      const file = e.target.files[0]
      e.target.value = ''
      try {
        const buf = new Uint8Array(await file.arrayBuffer())
        let bin = ''
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i])
        const zipBase64 = btoa(bin)
        const res = await api.switchSkillsInstallZip({ filename: file.name, zipBase64 })
        toast(`已从 ${file.name} 导入 ${res?.count || 0} 个 Skill 至中心仓`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.id === 'snap-app-filter') {
      state.appFilter = e.target.value
      loadData(page, state)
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
      try {
        const res = await api.switchPromptsImportFromApp({ appId })
        if (res?.preset) selectPrompt(state, res.preset)
        toast('已导入现有规则为预设', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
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
        counter.textContent = `${chars} 字符 · ~${Math.ceil(chars / 3.2)} tokens`
      }
    }
    if (e.target.id === 'pr-name' && state.promptDraft) state.promptDraft.name = e.target.value
    if (e.target.id === 'pr-desc' && state.promptDraft) state.promptDraft.description = e.target.value
    if (e.target.id === 'sk-discover-search') {
      state.discoveredQuery = e.target.value
      const caret = e.target.selectionStart
      renderBody(page, state)
      const nextInput = page.querySelector('#sk-discover-search')
      if (nextInput) {
        nextInput.focus()
        if (typeof caret === 'number') nextInput.setSelectionRange(caret, caret)
      }
    }
  })

  page.addEventListener('click', async e => {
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
    if (e.target.closest('#btn-mcp-save') && state.editingMcp) {
      const transport = page.querySelector('#mcp-transport')?.value || 'stdio'
      const argsRaw = (page.querySelector('#mcp-args')?.value || '').trim()
      const payload = {
        id: page.querySelector('#mcp-id')?.value?.trim() || state.editingMcp.id,
        name: page.querySelector('#mcp-name')?.value?.trim() || '',
        transport,
        description: page.querySelector('#mcp-desc')?.value?.trim() || '',
        command: transport === 'stdio' ? (page.querySelector('#mcp-cmd')?.value?.trim() || '') : '',
        args: transport === 'stdio' && argsRaw ? argsRaw.split(/\s+/).filter(Boolean) : [],
        env: transport === 'stdio' ? parseKvLines(page.querySelector('#mcp-env')?.value) : {},
        url: transport !== 'stdio' ? (page.querySelector('#mcp-url')?.value?.trim() || '') : '',
        headers: transport !== 'stdio' ? parseKvLines(page.querySelector('#mcp-headers')?.value) : {},
        enabledApps: state.editingMcp.enabledApps || [],
      }
      try {
        await api.switchMcpSave(payload, false)
        state.editingMcp = null
        state.mcpDirty = true
        toast('MCP 已保存至中心库，请点击「预览 Diff 并同步」写入各工具', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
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
      if (!await showConfirm(`确定删除 MCP「${id}」？如需同步从各工具配置中移除，删除后点击「预览 Diff 并同步」或直接确认。`)) return
      try {
        await api.switchMcpDelete(id, true)
        toast('已删除并同步清理受管配置', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const toggleMcpBtn = e.target.closest('[data-mcp-toggle-srv]')
    if (toggleMcpBtn) {
      const srvId = toggleMcpBtn.dataset.mcpToggleSrv
      const appId = toggleMcpBtn.dataset.mcpToggleApp
      const srv = state.mcpServers.find(s => s.id === srvId)
      if (!srv) return
      const nextApps = new Set(srv.enabledApps || [])
      if (nextApps.has(appId)) nextApps.delete(appId)
      else nextApps.add(appId)
      try {
        await api.switchMcpSave({ ...srv, enabledApps: Array.from(nextApps) }, false)
        state.mcpDirty = true
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-mcp-import') || e.target.closest('#btn-mcp-import-empty')) {
      try {
        const res = await api.switchMcpImportFromApps()
        toast(`扫描完成：新增 ${res?.imported || 0} 项，合并 ${res?.merged || 0} 项`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-mcp-sync') || e.target.closest('#btn-mcp-sync-2')) {
      await runMcpDiffSync(page, state)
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
    if (e.target.closest('#btn-pr-save') && state.promptDraft) {
      try {
        const res = await api.switchPromptsSave({
          ...state.promptDraft,
          targetApps: Array.from(state.promptTargetApps),
        })
        if (res?.preset) selectPrompt(state, res.preset)
        toast('Prompt 预设已保存', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-pr-apply') && state.promptDraft) {
      const targets = Array.from(state.promptTargetApps)
      if (!targets.length) {
        toast('请先勾选至少一个目标工具', 'warning')
        return
      }
      try {
        const saved = await api.switchPromptsSave({
          ...state.promptDraft,
          targetApps: targets,
        })
        const presetId = saved?.preset?.id
        const plan = await api.switchPromptsApply({ presetId, appIds: targets, dryRun: true })
        const ok = await showConfigDiffModal({ files: plan?.files || [], warnings: [] })
        if (!ok) return
        await api.switchPromptsApply({ presetId, appIds: targets, dryRun: false })
        selectPrompt(state, saved.preset)
        toast('全局规则已安全写入并生成快照', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-pr-delete') && state.promptDraft?.id) {
      if (!await showConfirm(`确定删除预设「${state.promptDraft.name}」？（不会删除磁盘上已生效的规则文件）`)) return
      try {
        await api.switchPromptsDelete(state.promptDraft.id)
        selectPrompt(state, null)
        toast('预设已删除', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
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
      state.repoLoading = true
      renderBody(page, state)
      try {
        state.repoBrowse = await api.switchSkillsBrowseRepo({
          owner: repo.owner,
          repo: repo.repo,
          branch: repo.branch || 'main',
          subpath: repo.subpath || '',
        })
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.repoLoading = false
        renderBody(page, state)
      }
      return
    }
    if (e.target.closest('#btn-sk-repo-add')) {
      const owner = page.querySelector('#sk-repo-owner')?.value?.trim() || ''
      const repo = page.querySelector('#sk-repo-name')?.value?.trim() || ''
      const branch = page.querySelector('#sk-repo-branch')?.value?.trim() || 'main'
      const subpath = page.querySelector('#sk-repo-sub')?.value?.trim() || ''
      if (!owner || !repo) { toast('请填写 GitHub owner 与 repo', 'warning'); return }
      state.repoLoading = true
      renderBody(page, state)
      try {
        const nextRepos = [...state.skillRepos.filter(r => !(r.owner === owner && r.repo === repo)), { owner, repo, branch, subpath, name: `${owner}/${repo}` }]
        const saved = await api.switchSkillsSaveRepos(nextRepos)
        state.skillRepos = saved?.repos || nextRepos
        state.repoBrowse = await api.switchSkillsBrowseRepo({ owner, repo, branch, subpath })
        toast(`已添加并扫描 ${owner}/${repo}`, 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.repoLoading = false
        renderBody(page, state)
      }
      return
    }
    const instRepoBtn = e.target.closest('[data-install-repo-skill]')
    if (instRepoBtn) {
      try {
        const res = await api.switchSkillsInstallRepoSkill({
          owner: instRepoBtn.dataset.repoOwner,
          repo: instRepoBtn.dataset.repoName,
          branch: instRepoBtn.dataset.repoBranch || 'main',
          skillDir: instRepoBtn.dataset.installRepoSkill,
        })
        toast(`已安装 ${res?.skill?.slug || 'Skill'} 到中心仓（${res?.filesCount || 1} 个文件）`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-sk-submit')) {
      try {
        let payload
        if (state.skillInstallMode === 'local') {
          payload = { sourceType: 'local', sourcePath: page.querySelector('#sk-local-path')?.value?.trim() || '' }
        } else if (state.skillInstallMode === 'skillhub') {
          payload = { sourceType: 'skillhub', slug: page.querySelector('#sk-hub-slug')?.value?.trim() || '' }
        } else {
          payload = {
            sourceType: 'custom',
            slug: page.querySelector('#sk-slug')?.value?.trim() || '',
            name: page.querySelector('#sk-name')?.value?.trim() || '',
            description: page.querySelector('#sk-desc')?.value?.trim() || '',
            content: page.querySelector('#sk-content')?.value || '',
          }
        }
        await api.switchSkillsInstall(payload)
        state.showSkillInstall = false
        toast('Skill 已添加到中心仓，可勾选分发至各工具', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const adoptBtn = e.target.closest('[data-skill-adopt-path]')
    if (adoptBtn) {
      try {
        await api.switchSkillsScanImport({
          sourcePath: adoptBtn.dataset.skillAdoptPath,
          sourceAppId: adoptBtn.dataset.skillAdoptApp || '',
        })
        toast('已纳管进 Skills 中心仓', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const skToggleBtn = e.target.closest('[data-skill-toggle-slug]')
    if (skToggleBtn) {
      const slug = skToggleBtn.dataset.skillToggleSlug
      const appId = skToggleBtn.dataset.skillToggleApp
      const sk = state.skills.find(s => s.slug === slug)
      if (!sk) return
      const next = new Set(sk.enabledApps || [])
      if (next.has(appId)) next.delete(appId)
      else next.add(appId)
      try {
        const res = await api.switchSkillsToggle({ slug, enabledApps: Array.from(next) })
        if (res?.warnings?.length) toast(res.warnings[0], 'warning')
        else toast(`已更新 ${slug} 分发目标`, 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const skDelBtn = e.target.closest('[data-skill-del]')
    if (skDelBtn) {
      const slug = skDelBtn.dataset.skillDel
      if (!await showConfirm(`确定从中心仓移除 Skill「${slug}」并清理已分发的托管链接？`)) return
      try {
        await api.switchSkillsDelete(slug)
        toast('已从中心仓移除', 'success')
        await loadData(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    // --- 快照事件 ---
    if (e.target.closest('#btn-snap-refresh')) {
      loadData(page, state)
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
