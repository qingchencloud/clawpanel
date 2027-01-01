/**
 * 线路与智能路由总控页（#/router）v2 三分栏精炼版
 *
 * 定位清晰：
 * - 唯一官方内置接口：ClawPanel 官网通道（claw.qt.cool）；
 * - 零维护成本的第三方自由对接：不预置任何需维护的第三方商家，提供 5 种通用协议模板 + 智能粘贴识别（.env / URL+Key / JSON / ccswitch://）+ 一键拉取模型 + 多端点并行测速；
 * - 3 子标签页解耦信息密度：官方与第三方线路 | 路由引擎与整流器 | 计费与官方多账号。
 */
import { api, isTauriRuntime } from '../lib/tauri-api.js'
import { getPlatformAccount, formatCredits } from '../lib/platform-account.js'
import { API_TYPES } from '../lib/model-presets.js'
import { parseSmartProviderPaste } from '../lib/switch-smart-paste.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { showDeeplinkImportModal } from '../components/deeplink-import-modal.js'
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

  const autoOpenAdd = sessionStorage.getItem('clawpanel_router_open_add') === '1'
  if (autoOpenAdd) sessionStorage.removeItem('clawpanel_router_open_add')

  const state = {
    tab: 'providers', // providers | routing | billing
    router: null,
    providers: [],
    apps: [],
    probeMap: new Map(),
    probing: false,
    editing: autoOpenAdd ? emptyDraft() : null,
    selectedAppId: 'claude-code',
    rectifier: null,
    pricing: { rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } },
    presetsDoc: { officialChannel: null, presets: [], balanceTemplates: [] },
    accountsData: { services: [], accounts: [], live: {} },
    speedResults: null,
    showAccountAdd: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.routerTitle'))}</h1>
        <p class="page-desc">内置唯一官方通道，并支持无限制自由对接任意第三方接口、本地智能路由与多账号管理。</p>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-rt-deeplink">深链接导入</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-probe-all">${esc(t('sw.probeAll'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-add-provider">+ 对接第三方接口</button>
      </div>
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <div class="sw-tabs" role="tablist">
        <button type="button" class="sw-tab is-active" data-rt-tab="providers">官方与第三方线路</button>
        <button type="button" class="sw-tab" data-rt-tab="routing">路由引擎与整流器</button>
        <button type="button" class="sw-tab" data-rt-tab="billing">计费与官方多账号</button>
      </div>
      <span id="sw-rt-live-badge" class="sw-pill sw-mono"></span>
    </div>
    <div id="sw-router-body">
      <div class="stat-card loading-placeholder" style="height:120px"></div>
    </div>
  `

  bindEvents(page, state)
  loadAll(page, state)
  return page
}

function emptyDraft() {
  return {
    id: '',
    name: '',
    presetKey: 'openai-compatible',
    baseUrl: '',
    protocol: 'openai-completions',
    models: [],
    defaultModel: '',
    providerConfig: {},
  }
}

async function loadAll(page, state) {
  try {
    const [provRes, appsRes, rectRes, priceRes, presetsRes, accRes] = await Promise.all([
      api.switchProvidersList(),
      api.switchAppsStatus(),
      api.switchRectifierGet().catch(() => null),
      api.switchPricingList().catch(() => ({ rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } })),
      api.switchListProviderPresets().catch(() => ({ presets: [], balanceTemplates: [] })),
      api.switchAccountsList().catch(() => ({ services: [], accounts: [], live: {} })),
    ])
    state.providers = Array.isArray(provRes?.providers) ? provRes.providers : []
    state.apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
    state.router = appsRes?.router || null
    state.presetsDoc = presetsRes || { presets: [], balanceTemplates: [] }
    state.accountsData = accRes || { services: [], accounts: [], live: {} }
    state.rectifier = rectRes || {
      enabled: true,
      fixThinkingSignature: true,
      mergeSystemMessages: true,
      detectFake200Error: true,
      normalizeRoleAlternation: true,
      stripImages: false,
      streamIdleTimeoutSecs: 90,
    }
    state.pricing = priceRes || { rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } }
    renderBody(page, state)
  } catch (err) {
    const el = page.querySelector('#sw-router-body')
    if (el) el.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
  }
}

function renderHealthBadge(p, probe) {
  if (probe) {
    return probe.ok
      ? `<span class="sw-pill is-ok sw-mono">${probe.latencyMs}ms</span>`
      : `<span class="sw-pill is-err" title="${esc(probe.error)}">${esc(probe.error || 'ERR')}</span>`
  }
  const h = p.health || {}
  if (h.state === 'open') return `<span class="sw-pill is-err">熔断 ${h.cooldownRemainingSecs || 0}s</span>`
  if (h.state === 'half_open') return `<span class="sw-pill is-warn">试探恢复中</span>`
  return `<span class="sw-pill is-ok">就绪</span>`
}

function renderOfficialHero(state) {
  const account = isTauriRuntime() ? getPlatformAccount() : null
  const bound = account?.phase === 'bound'
  const balanceText = bound && account?.wallet?.available_micro_cny !== undefined
    ? `余额 ${formatCredits(account.wallet.available_micro_cny)}`
    : ''
  const modelCount = Array.isArray(account?.models) ? account.models.length : 0

  return `
    <div class="sw-official-hero">
      <div style="min-width:240px;flex:1">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:15px">ClawPanel 官方通道</strong>
          <span class="sw-pill is-router">唯一内置官方接口</span>
          ${bound ? `<span class="sw-pill is-ok">${esc(account.member?.email_masked || '已登录')}</span>` : ''}
          ${balanceText ? `<span class="sw-pill sw-mono">${esc(balanceText)}</span>` : ''}
          ${modelCount ? `<span class="sw-pill">${modelCount} 款官方模型</span>` : ''}
        </div>
        <div style="font-size:12.5px;color:var(--text-secondary);margin-top:5px;line-height:1.5">
          ${bound
            ? '官网账号已就绪：可在任意工具配置抽屉或「路由引擎与整流器」中开启官方通道作为失败兜底。'
            : '官网统一模型服务（claw.qt.cool），开箱即用免维护；也完全支持下方无限制自由对接任意第三方 API。'}
        </div>
      </div>
      <div class="sw-head-actions">
        ${isTauriRuntime()
          ? `<button type="button" class="btn btn-primary btn-sm" id="btn-open-account">${bound ? '管理官网账号 →' : '登录官网账号 →'}</button>`
          : `<a class="btn btn-primary btn-sm" href="https://claw.qt.cool" target="_blank" rel="noopener">访问 claw.qt.cool →</a>`}
      </div>
    </div>
  `
}

function renderEditor(draft, state) {
  const modelText = (draft.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean).join('\n')
  const protoTemplates = state.presetsDoc?.presets || []
  const balTemplates = state.presetsDoc?.balanceTemplates || []
  const endpoints = Array.isArray(draft.providerConfig?.endpoints) ? draft.providerConfig.endpoints : []
  const endpointsText = endpoints.map(e => (typeof e === 'string' ? e : e.url)).filter(Boolean).join('\n')
  const balCfg = draft.providerConfig?.balanceConfig || {}
  const activeTpl = protoTemplates.find(t => t.id === draft.presetKey) || protoTemplates[0]

  return `
    <div class="sw-panel" id="sw-provider-editor">
      <div class="sw-panel-head">
        <div>
          <span class="sw-panel-title">${esc(draft.id ? '编辑第三方接口' : '极速对接第三方接口（无限制）')}</span>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
            支持任意 OpenAI / Anthropic / Responses / Gemini / Ollama 端点，粘贴配置或选择协议即可 5 秒接入。
          </div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-editor-cancel">${esc(t('common.cancel'))}</button>
      </div>

      ${!draft.id ? `
        <div class="sw-smart-paste" style="margin-bottom:14px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
            <strong style="font-size:12px">⚡ 智能粘贴自动识别（可选）</strong>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-smart-parse" style="height:26px;font-size:11.5px">识别并自动填表</button>
          </div>
          <textarea class="sw-textarea" id="ed-smart-paste" style="min-height:54px;font-size:11.5px"
            placeholder="直接粘贴任意第三方配置：.env 环境变量、export 语句、JSON 片段、ccswitch:// 深链接，或直接贴入 URL + sk-... 密钥"></textarea>
        </div>
      ` : ''}

      ${protoTemplates.length ? `
        <div style="margin-bottom:14px">
          <label class="sw-field-label">1. 选择接口协议类型（零内置第三方商家，通用协议不限平台）</label>
          <div class="sw-proto-grid">
            ${protoTemplates.map(pt => `
              <button type="button" class="sw-proto-card ${draft.presetKey === pt.id ? 'is-selected' : ''}" data-ed-proto-tpl="${esc(pt.id)}">
                <strong style="font-size:12.5px">${esc(pt.name)}</strong>
                <span class="sw-mono" style="font-size:10.5px;color:var(--text-tertiary)">${esc(pt.protocol)}</span>
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <div class="sw-form-grid">
        <div>
          <label class="sw-field-label">线路名称</label>
          <input class="sw-input" id="ed-name" value="${esc(draft.name || '')}" placeholder="自定义名称，如：我的主力中转 / 公司网关">
        </div>
        <div>
          <label class="sw-field-label">协议类型</label>
          <select class="sw-select" id="ed-proto">
            ${API_TYPES.map(a => `<option value="${esc(a.value)}" ${a.value === (draft.protocol || 'openai-completions') ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="sw-field-label">接口地址 (Base URL)</label>
          <input class="sw-input sw-mono" id="ed-url" value="${esc(draft.baseUrl || '')}" placeholder="${esc(activeTpl?.placeholderUrl || 'https://your-api.example.com/v1')}">
        </div>
        <div>
          <label class="sw-field-label">API Key</label>
          <input class="sw-input sw-mono" type="password" id="ed-key" value="" placeholder="${esc(draft.apiKeySaved ? `已保存 (${draft.apiKeyMask})，留空保留原密钥` : 'sk-...（本地 Ollama 可留空）')}">
        </div>
        <div>
          <label class="sw-field-label">默认模型 ID</label>
          <input class="sw-input sw-mono" id="ed-default-model" value="${esc(draft.defaultModel || '')}" placeholder="拉取模型后自动填充或手动输入">
        </div>
        <div>
          <label class="sw-field-label">余额查询方式（可选）</label>
          <select class="sw-select" id="ed-bal-tpl">
            <option value="">不配置 / 使用通用 Billing 自动探测</option>
            ${balTemplates.map(bt => `<option value="${esc(bt.id)}" ${bt.id === balCfg.templateId ? 'selected' : ''}>${esc(bt.name)}</option>`).join('')}
          </select>
        </div>
        <div class="wide">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
            <label class="sw-field-label" style="margin:0">可用模型列表（每行一个 ID）</label>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-fetch">一键拉取上游 /models</button>
          </div>
          <textarea class="sw-textarea" id="ed-models" placeholder="点击右上角「一键拉取上游 /models」自动填充，或手动每行输入一个模型 ID">${esc(modelText)}</textarea>
        </div>
        <div class="wide">
          <details ${endpointsText || balCfg.customUrl || state.speedResults ? 'open' : ''}>
            <summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--text-secondary);user-select:none">
              高级选项：多备用端点并行测速优选 / 自定义余额接口
            </summary>
            <div class="sw-form-grid" style="margin-top:10px">
              <div class="wide">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                  <label class="sw-field-label" style="margin:0">备用端点 URL（每行一个，并发测速自动选最快）</label>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-speedtest">并行测速并选用最快</button>
                </div>
                <textarea class="sw-textarea" id="ed-endpoints" style="min-height:60px" placeholder="https://mirror-1.example.com/v1&#10;https://mirror-2.example.com/v1">${esc(endpointsText)}</textarea>
                ${state.speedResults ? `
                  <div class="sw-chip-row" style="margin-top:6px">
                    ${state.speedResults.map(r => `
                      <span class="sw-pill sw-mono ${r.ok ? 'is-ok' : (r.reachable ? 'is-warn' : 'is-err')}">
                        ${esc(r.url)} · ${r.reachable ? `${r.latencyMs}ms (HTTP ${r.status})` : esc(r.error || '不可达')}
                      </span>
                    `).join('')}
                  </div>
                ` : ''}
              </div>
              <div class="wide">
                <label class="sw-field-label">自定义余额接口 URL（可选，支持 {{origin}} 占位符）</label>
                <input class="sw-input sw-mono" id="ed-bal-url" value="${esc(balCfg.customUrl || '')}" placeholder="留空则按所选余额模板自动拼接">
              </div>
            </div>
          </details>
        </div>
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-editor-cancel-2">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-editor-save">保存第三方线路</button>
      </div>
    </div>
  `
}

function renderProvidersTab(state) {
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      ${state.editing ? renderEditor(state.editing, state) : ''}
      ${renderOfficialHero(state)}

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">我的第三方接口（${state.providers.length}）</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              你自由对接的第三方模型服务与自建网关，完全不限厂商，随时可编辑、测速或删除。
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-add-provider-inline">+ 新增第三方接口</button>
        </div>
        ${state.providers.length ? `
          <div class="sw-provider-grid">
            ${state.providers.map(p => `
              <div class="sw-provider-card">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                  <strong style="font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.name)}</strong>
                  ${renderHealthBadge(p, state.probeMap.get(p.id))}
                </div>
                <div class="sw-provider-url" title="${esc(p.baseUrl)}">${esc(p.baseUrl)}</div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <span class="sw-pill sw-mono">${esc(p.protocol)}</span>
                  <span class="sw-pill sw-mono">${esc(p.apiKeySaved ? p.apiKeyMask : '未填 Key')}</span>
                  <span class="sw-pill">${(p.models || []).length} 模型</span>
                  ${p.providerConfig?.balanceSnapshot?.summary ? `<span class="sw-pill is-ok sw-mono" title="最近查询：${esc(p.providerConfig.balanceSnapshot.checkedAt || '')}">余额 ${esc(p.providerConfig.balanceSnapshot.summary)}</span>` : ''}
                  ${Array.isArray(p.providerConfig?.endpoints) && p.providerConfig.endpoints.length ? `<span class="sw-pill">${p.providerConfig.endpoints.length + 1} 端点</span>` : ''}
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px;padding-top:8px;border-top:1px solid var(--border-secondary)">
                  <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary)">${esc(p.defaultModel || p.id)}</span>
                  <div style="display:flex;gap:6px">
                    <button type="button" class="btn btn-ghost btn-sm" data-bal-prov="${esc(p.id)}" title="查询该渠道余额">查余额</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-edit-prov="${esc(p.id)}">编辑</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-del-prov="${esc(p.id)}" style="color:var(--error)">删除</button>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        ` : `
          <div class="sw-empty">
            暂无自定义第三方接口。点击右上角「+ 对接第三方接口」，粘贴任意中转站 URL 与 API Key（或 .env / ccswitch:// 深链接）即可 5 秒接入。
          </div>
        `}
      </div>
    </div>
  `
}

function renderRoutingTab(state) {
  const r = state.router || {}
  const running = Boolean(r.running)
  const routableApps = state.apps.filter(a => a.capabilities?.provider !== false)
  const curApp = routableApps.find(a => a.id === state.selectedAppId) || routableApps[0]
  const curBinding = curApp?.binding || {}
  const curTiers = curBinding.tierModels || {}
  const chainList = Array.isArray(curBinding.failoverChain) ? curBinding.failoverChain : []

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel">
        <div class="sw-panel-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="sw-status-dot ${running ? 'is-on' : ''}"></span>
            <span class="sw-panel-title">本地智能路由代理引擎</span>
            <span class="sw-pill sw-mono">${esc(r.baseUrl || 'http://127.0.0.1:18799')}</span>
            <span class="sw-pill">Anthropic ↔ OpenAI ↔ Responses ↔ Gemini</span>
          </div>
          <div class="sw-head-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-rctrl="${running ? 'restart' : 'start'}">${running ? '重启路由' : '启动路由'}</button>
            ${running ? '<button type="button" class="btn btn-ghost btn-sm" data-rctrl="stop">停止</button>' : ''}
          </div>
        </div>
        <div class="sw-form-grid" style="grid-template-columns:repeat(auto-fit,minmax(160px,1fr))">
          <div>
            <label class="sw-field-label">监听端口 (127.0.0.1)</label>
            <input class="sw-input sw-mono" type="number" id="rt-port" value="${esc(r.configuredPort || r.port || 18799)}" min="1024" max="65535">
          </div>
          <div>
            <label class="sw-field-label">熔断触发阈值（连续失败次数）</label>
            <input class="sw-input sw-mono" type="number" id="rt-threshold" value="${esc(r.failoverThreshold || 3)}" min="1" max="20">
          </div>
          <div>
            <label class="sw-field-label">熔断冷却时间（秒）</label>
            <input class="sw-input sw-mono" type="number" id="rt-cooldown" value="${esc(r.cooldownSecs || 30)}" min="5" max="600">
          </div>
          <div style="display:flex;align-items:flex-end">
            <button type="button" class="btn btn-primary btn-sm" id="btn-rt-save" style="width:100%">保存并应用</button>
          </div>
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;margin-top:12px;font-size:12.5px;color:var(--text-secondary);cursor:pointer">
          <input type="checkbox" id="rt-autostart" ${r.autoStart !== false ? 'checked' : ''}>
          启动 ClawPanel 时自动拉起本地智能路由
        </label>
      </div>

      ${curApp ? `
        <div class="sw-panel">
          <div class="sw-panel-head">
            <span class="sw-panel-title">Failover 备用链与分档模型映射</span>
            <select class="sw-select" id="fo-app-select" style="width:210px">
              ${routableApps.map(a => `<option value="${esc(a.id)}" ${a.id === curApp.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
            </select>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">当前主线路</label>
              <select class="sw-select" id="fo-primary">
                <option value="">未绑定主线路</option>
                ${state.providers.map(p => `<option value="${esc(p.id)}" ${p.id === curBinding.activeProviderId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="sw-field-label">Failover 备用链路顺序（点击下方线路快速排入）</label>
              <input class="sw-input sw-mono" id="fo-chain" value="${esc(chainList.join(', '))}" placeholder="主线路限流/报错时依次自动切换">
              ${state.providers.length ? `
                <div class="sw-chip-row" style="margin-top:6px">
                  ${state.providers.map(p => {
                    const idx = chainList.indexOf(p.id)
                    return `
                      <button type="button" class="sw-chip-toggle ${idx >= 0 ? 'is-on' : ''}" data-fo-chain-toggle="${esc(p.id)}">
                        <span>${idx >= 0 ? `#${idx + 1} ` : '+ '}${esc(p.name)}</span>
                      </button>
                    `
                  }).join('')}
                </div>
              ` : ''}
            </div>
            <div>
              <label class="sw-field-label">Haiku 映射模型</label>
              <input class="sw-input sw-mono" id="fo-tier-haiku" value="${esc(curTiers.haiku || '')}" placeholder="例如 claude-haiku-4-5">
            </div>
            <div>
              <label class="sw-field-label">Sonnet 映射模型</label>
              <input class="sw-input sw-mono" id="fo-tier-sonnet" value="${esc(curTiers.sonnet || '')}" placeholder="例如 claude-sonnet-4-5">
            </div>
            <div>
              <label class="sw-field-label">Opus 映射模型</label>
              <input class="sw-input sw-mono" id="fo-tier-opus" value="${esc(curTiers.opus || '')}" placeholder="例如 claude-opus-4-1">
            </div>
            <div style="display:flex;flex-direction:column;justify-content:flex-end;gap:8px">
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                <input type="checkbox" id="fo-enabled" ${curBinding.failoverEnabled !== false ? 'checked' : ''}>
                首字节前遇 429/5xx/超时自动切换备用链
              </label>
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                <input type="checkbox" id="fo-official" ${curBinding.officialFallback ? 'checked' : ''}>
                所有第三方线路失败时自动回落至 ClawPanel 官方通道
              </label>
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:12px">
            <button type="button" class="btn btn-primary btn-sm" id="btn-fo-save">保存路由与映射策略</button>
          </div>
        </div>
      ` : ''}

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">协议整流器（Rectifier · 专治第三方中转站兼容异常）</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              自动修复 Thinking 签名错误、合并 System 块、降级不兼容图片块、拦截「伪 HTTP 200 错误体」触发 Failover。
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-rect-save">保存整流设置</button>
        </div>
        <div class="sw-form-grid" style="grid-template-columns:repeat(auto-fit,minmax(230px,1fr))">
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-enabled" ${state.rectifier?.enabled !== false ? 'checked' : ''}>
            <strong>启用协议整流器总开关</strong>
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-thinking" ${state.rectifier?.fixThinkingSignature !== false ? 'checked' : ''}>
            自动清洗缺失/损坏 signature 的 Thinking 块
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-system" ${state.rectifier?.mergeSystemMessages !== false ? 'checked' : ''}>
            自动合并 messages 中的 system 块至顶层
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-fake200" ${state.rectifier?.detectFake200Error !== false ? 'checked' : ''}>
            拦截伪 200 错误体并自动 Failover
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-role" ${state.rectifier?.normalizeRoleAlternation !== false ? 'checked' : ''}>
            合并连续同角色消息并清理空内容块
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-strip-images" ${state.rectifier?.stripImages ? 'checked' : ''}>
            图片块降级为 [Unsupported Image]（防纯文本中转报错）
          </label>
          <div>
            <label class="sw-field-label">流式空闲超时（秒）</label>
            <input class="sw-input sw-mono" type="number" id="rect-idle" value="${esc(state.rectifier?.streamIdleTimeoutSecs || 90)}" min="10" max="600">
          </div>
        </div>
      </div>
    </div>
  `
}

function renderBillingTab(state) {
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">计费币种与模型自定义单价（含 Prompt Cache 折扣）</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              按模型关键词覆盖每百万 Token 价格（输入 / 输出 / 缓存读 / 缓存写），并自由切换 USD / CNY 展示汇率。
            </div>
          </div>
          <div class="sw-head-actions">
            <select class="sw-select" id="pr-currency" style="width:110px">
              <option value="USD" ${(state.pricing?.prefs?.currency || 'USD') === 'USD' ? 'selected' : ''}>USD ($)</option>
              <option value="CNY" ${state.pricing?.prefs?.currency === 'CNY' ? 'selected' : ''}>CNY (¥)</option>
            </select>
            <input class="sw-input sw-mono" id="pr-cny-rate" type="number" step="0.05" style="width:90px" value="${esc(state.pricing?.prefs?.cnyRate || 7.25)}" title="USD -> CNY 汇率">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-pricing-prefs-save">保存币种</button>
          </div>
        </div>
        <div class="sw-form-grid" style="grid-template-columns:2fr repeat(4, 1fr) auto">
          <div>
            <label class="sw-field-label">模型匹配关键词</label>
            <input class="sw-input sw-mono" id="pr-pat" placeholder="如 deepseek-chat / claude-sonnet">
          </div>
          <div>
            <label class="sw-field-label">输入 $/1M</label>
            <input class="sw-input sw-mono" id="pr-in" type="number" step="0.01" value="1.0">
          </div>
          <div>
            <label class="sw-field-label">输出 $/1M</label>
            <input class="sw-input sw-mono" id="pr-out" type="number" step="0.01" value="3.0">
          </div>
          <div>
            <label class="sw-field-label">缓存读 $/1M</label>
            <input class="sw-input sw-mono" id="pr-cr" type="number" step="0.01" value="0.1">
          </div>
          <div>
            <label class="sw-field-label">缓存写 $/1M</label>
            <input class="sw-input sw-mono" id="pr-cw" type="number" step="0.01" value="1.0">
          </div>
          <div style="display:flex;align-items:flex-end">
            <button type="button" class="btn btn-primary btn-sm" id="btn-pricing-add">添加覆盖</button>
          </div>
        </div>
        ${(state.pricing?.rules || []).length ? `
          <div class="sw-chip-row" style="margin-top:10px">
            ${state.pricing.rules.map(rule => `
              <span class="sw-pill sw-mono">
                ${esc(rule.modelPattern)}: $${rule.inputPerMtok}/$${rule.outputPerMtok} (cache $${rule.cacheReadPerMtok})
                <button type="button" style="border:none;background:none;color:var(--error);cursor:pointer;padding:0 2px" data-pricing-del="${esc(rule.modelPattern)}">✕</button>
              </span>
            `).join('')}
          </div>
        ` : ''}
      </div>

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">官方多账号中心（Claude / ChatGPT Codex / Gemini / Copilot / xAI）</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              捕获本机 CLI 官方登录凭证为独立槽位，支持多号一键切换（切换前自动生成 SHA-256 快照可随时回滚）。
            </div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-acc-toggle-add">${state.showAccountAdd ? '收起添加' : '+ 手动添加槽位'}</button>
        </div>
        <div class="sw-chip-row" style="margin-bottom:10px">
          ${(state.accountsData?.services || []).map(svc => {
            const live = state.accountsData?.live?.[svc.id] || {}
            return `
              <span class="sw-pill ${live.exists ? 'is-ok' : ''}" style="display:inline-flex;align-items:center;gap:6px">
                <span>${esc(svc.name)}</span>
                ${live.exists ? `<button type="button" class="btn btn-ghost btn-sm" style="height:20px;padding:0 6px;font-size:11px" data-acc-capture="${esc(svc.id)}">捕获当前登录</button>` : '<span style="opacity:0.6">未登录</span>'}
              </span>
            `
          }).join('')}
        </div>
        ${state.showAccountAdd ? `
          <div class="sw-form-grid" style="margin-bottom:10px">
            <div>
              <label class="sw-field-label">服务类型</label>
              <select class="sw-select" id="acc-service">
                ${(state.accountsData?.services || []).map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="sw-field-label">槽位备注名称</label>
              <input class="sw-input" id="acc-label" placeholder="如：个人 Claude Max / 公司 Codex">
            </div>
            <div class="wide">
              <label class="sw-field-label">API Token 或完整凭证 JSON（本地落盘，绝不回传明文）</label>
              <input class="sw-input sw-mono" type="password" id="acc-token" placeholder="粘贴 Token 或 {&quot;OPENAI_API_KEY&quot;:&quot;...&quot;}">
            </div>
            <div class="wide" style="display:flex;justify-content:flex-end">
              <button type="button" class="btn btn-primary btn-sm" id="btn-acc-save">保存官方账号槽位</button>
            </div>
          </div>
        ` : ''}
        ${(state.accountsData?.accounts || []).length ? `
          <div class="sw-catalog-list">
            ${state.accountsData.accounts.map(acc => `
              <div class="sw-catalog-row">
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:13px">${esc(acc.label)}</strong>
                    <span class="sw-pill">${esc(acc.service)}</span>
                    ${acc.isActive ? '<span class="sw-pill is-ok">当前激活</span>' : ''}
                    <span class="sw-pill sw-mono">${esc(acc.credentialMask || '已存储')}</span>
                  </div>
                  ${acc.handle ? `<div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px">${esc(acc.handle)}</div>` : ''}
                </div>
                <div style="display:flex;gap:6px">
                  <button type="button" class="btn ${acc.isActive ? 'btn-secondary' : 'btn-primary'} btn-sm" data-acc-activate="${esc(acc.id)}">${acc.isActive ? '重新写入' : '切换生效'}</button>
                  <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-acc-del="${esc(acc.id)}">删除</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : '<div style="font-size:12px;color:var(--text-tertiary)">暂无已保存的官方多账号槽位；点击上方「捕获当前登录」或「手动添加槽位」即可建立多号切换库。</div>'}
      </div>
    </div>
  `
}

function renderBody(page, state) {
  page.querySelectorAll('[data-rt-tab]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.rtTab === state.tab)
  })
  const badge = page.querySelector('#sw-rt-live-badge')
  if (badge && state.router) {
    badge.className = `sw-pill sw-mono ${state.router.running ? 'is-ok' : ''}`
    badge.textContent = state.router.running
      ? `● ${state.router.baseUrl}`
      : `○ 路由已停 (${state.router.port || 18799})`
  }
  const root = page.querySelector('#sw-router-body')
  if (!root) return
  if (state.tab === 'routing') root.innerHTML = renderRoutingTab(state)
  else if (state.tab === 'billing') root.innerHTML = renderBillingTab(state)
  else root.innerHTML = renderProvidersTab(state)
}

function bindEvents(page, state) {
  page.addEventListener('change', e => {
    if (e.target.id === 'fo-app-select') {
      state.selectedAppId = e.target.value
      renderBody(page, state)
    }
  })

  page.addEventListener('click', async e => {
    const tabBtn = e.target.closest('[data-rt-tab]')
    if (tabBtn) {
      state.tab = tabBtn.dataset.rtTab
      renderBody(page, state)
      return
    }

    if (e.target.closest('#btn-open-account')) { navigate('/account'); return }

    if (e.target.closest('#btn-rt-deeplink')) {
      const res = await showDeeplinkImportModal()
      if (res) await loadAll(page, state)
      return
    }

    if (e.target.closest('#btn-add-provider') || e.target.closest('#btn-add-provider-inline')) {
      state.tab = 'providers'
      state.editing = emptyDraft()
      state.speedResults = null
      renderBody(page, state)
      return
    }

    if (e.target.closest('#btn-editor-cancel') || e.target.closest('#btn-editor-cancel-2')) {
      state.editing = null
      state.speedResults = null
      renderBody(page, state)
      return
    }

    const protoTplBtn = e.target.closest('[data-ed-proto-tpl]')
    if (protoTplBtn && state.editing) {
      const tpl = (state.presetsDoc?.presets || []).find(t => t.id === protoTplBtn.dataset.edProtoTpl)
      if (tpl) {
        state.editing.presetKey = tpl.id
        state.editing.protocol = tpl.protocol
        if (tpl.baseUrl && !page.querySelector('#ed-url')?.value.trim()) {
          state.editing.baseUrl = tpl.baseUrl
        } else {
          state.editing.baseUrl = page.querySelector('#ed-url')?.value.trim() || tpl.baseUrl || ''
        }
        state.editing.name = page.querySelector('#ed-name')?.value.trim() || (tpl.id === 'local-ollama' ? '本地 Ollama' : '')
        state.editing.defaultModel = page.querySelector('#ed-default-model')?.value.trim() || ''
        renderBody(page, state)
      }
      return
    }

    if (e.target.closest('#btn-ed-smart-parse')) {
      const raw = page.querySelector('#ed-smart-paste')?.value || ''
      const parsed = parseSmartProviderPaste(raw)
      if (!parsed) {
        toast('未识别到有效的接口地址或 API Key，请检查粘贴内容', 'warning')
        return
      }
      if (state.editing) {
        if (parsed.name && !state.editing.name) state.editing.name = parsed.name
        if (parsed.baseUrl) state.editing.baseUrl = parsed.baseUrl
        if (parsed.protocol) {
          state.editing.protocol = parsed.protocol
          const matchedTpl = (state.presetsDoc?.presets || []).find(t => t.protocol === parsed.protocol)
          if (matchedTpl) state.editing.presetKey = matchedTpl.id
        }
        if (parsed.model) state.editing.defaultModel = parsed.model
      }
      renderBody(page, state)
      const pasteEl = page.querySelector('#ed-smart-paste')
      if (pasteEl) pasteEl.value = raw
      const keyEl = page.querySelector('#ed-key')
      if (keyEl && parsed.apiKey) keyEl.value = parsed.apiKey
      toast(`已自动识别并填表（协议：${parsed.protocol}），可点「一键拉取上游 /models」`, 'success')
      return
    }

    if (e.target.closest('#btn-ed-fetch')) {
      const baseUrl = page.querySelector('#ed-url')?.value.trim() || ''
      const apiKey = page.querySelector('#ed-key')?.value.trim() || '__KEEP__'
      const protocol = page.querySelector('#ed-proto')?.value || 'openai-completions'
      if (!baseUrl) { toast('请先填写接口地址 (Base URL)', 'warning'); return }
      try {
        const res = await api.switchFetchProviderModels({
          providerId: state.editing?.id || '',
          baseUrl,
          apiKey,
          protocol,
        })
        const ids = (res?.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean)
        if (!ids.length) { toast('上游未返回模型列表，可手动填写模型 ID', 'warning'); return }
        const area = page.querySelector('#ed-models')
        const existing = (area?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const merged = Array.from(new Set([...existing, ...ids]))
        if (area) area.value = merged.join('\n')
        const defEl = page.querySelector('#ed-default-model')
        if (defEl && !defEl.value.trim()) defEl.value = ids[0]
        toast(`已拉取 ${ids.length} 个上游模型 (${res?.latencyMs || 0}ms)`, 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-ed-speedtest')) {
      const mainUrl = page.querySelector('#ed-url')?.value.trim() || ''
      const extra = (page.querySelector('#ed-endpoints')?.value || '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
      const allUrls = Array.from(new Set([mainUrl, ...extra].filter(Boolean)))
      if (!allUrls.length) { toast('请至少填写一个端点 URL', 'warning'); return }
      try {
        const res = await api.switchTestProviderEndpoints({
          providerId: state.editing?.id || '',
          baseUrl: mainUrl,
          apiKey: page.querySelector('#ed-key')?.value.trim() || '__KEEP__',
          protocol: page.querySelector('#ed-proto')?.value || 'openai-completions',
          endpoints: allUrls,
        })
        state.speedResults = res?.results || []
        if (res?.fastestUrl) {
          state.editing.baseUrl = res.fastestUrl
          toast(`测速完成，已选用最快端点：${res.fastestUrl}`, 'success')
        } else {
          toast('所有端点均不可达，请检查网络或全局出站代理', 'warning')
        }
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-editor-save')) {
      const name = page.querySelector('#ed-name')?.value.trim() || ''
      const baseUrl = page.querySelector('#ed-url')?.value.trim() || ''
      const protocol = page.querySelector('#ed-proto')?.value || 'openai-completions'
      const apiKey = page.querySelector('#ed-key')?.value.trim() || '__KEEP__'
      const defaultModel = page.querySelector('#ed-default-model')?.value.trim() || ''
      const models = (page.querySelector('#ed-models')?.value || '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(id => ({ id }))
      const endpoints = (page.querySelector('#ed-endpoints')?.value || '')
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .map((url, idx) => ({ url, label: `备用线路 ${idx + 1}` }))
      const balTpl = page.querySelector('#ed-bal-tpl')?.value || ''
      const balUrl = page.querySelector('#ed-bal-url')?.value?.trim() || ''
      const providerConfig = {
        ...(state.editing?.providerConfig || {}),
        endpoints,
        balanceConfig: {
          ...(state.editing?.providerConfig?.balanceConfig || {}),
          templateId: balTpl,
          customUrl: balUrl,
        },
      }
      if (!name) { toast('请填写线路名称', 'warning'); return }
      if (!/^https?:\/\//i.test(baseUrl)) { toast('接口地址必须以 http:// 或 https:// 开头', 'warning'); return }
      try {
        await api.switchProviderSave({
          id: state.editing?.id || '',
          name,
          presetKey: state.editing?.presetKey || 'custom',
          baseUrl,
          protocol,
          apiKey,
          models,
          defaultModel,
          providerConfig,
          enabled: true,
        })
        state.editing = null
        state.speedResults = null
        toast('第三方线路已保存', 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    const editBtn = e.target.closest('[data-edit-prov]')
    if (editBtn) {
      const p = state.providers.find(x => x.id === editBtn.dataset.editProv)
      if (p) { state.tab = 'providers'; state.editing = { ...p }; state.speedResults = null; renderBody(page, state) }
      return
    }

    const delBtn = e.target.closest('[data-del-prov]')
    if (delBtn) {
      const p = state.providers.find(x => x.id === delBtn.dataset.delProv)
      if (!p) return
      if (!await showConfirm(`确定删除第三方线路「${p.name}」？`)) return
      try {
        await api.switchProviderDelete(p.id)
        toast('线路已删除', 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    const balBtn = e.target.closest('[data-bal-prov]')
    if (balBtn) {
      try {
        const res = await api.switchQueryProviderBalance({ providerId: balBtn.dataset.balProv })
        toast(`实时余额：${res?.summary || '查询完成'}`, 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-probe-all') && !state.probing) {
      state.probing = true
      try {
        const res = await api.switchProvidersProbe()
        for (const r of res?.results || []) state.probeMap.set(r.id, r)
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.probing = false
      }
      return
    }

    const rctrl = e.target.closest('[data-rctrl]')
    if (rctrl) {
      try {
        state.router = await api.switchRouterControl({ action: rctrl.dataset.rctrl })
        toast(state.router?.running ? '本地路由已启动' : '本地路由已停止', 'success')
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-rt-save')) {
      try {
        const port = parseInt(page.querySelector('#rt-port')?.value, 10)
        const failoverThreshold = parseInt(page.querySelector('#rt-threshold')?.value, 10)
        const cooldownSecs = parseInt(page.querySelector('#rt-cooldown')?.value, 10)
        const autoStart = Boolean(page.querySelector('#rt-autostart')?.checked)
        const action = state.router?.running ? 'restart' : 'status'
        state.router = await api.switchRouterControl({ action, port, failoverThreshold, cooldownSecs, autoStart })
        toast('本地路由配置已生效', 'success')
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    const chainBtn = e.target.closest('[data-fo-chain-toggle]')
    if (chainBtn) {
      const pid = chainBtn.dataset.foChainToggle
      const appObj = state.apps.find(a => a.id === state.selectedAppId)
      if (appObj) {
        if (!appObj.binding) appObj.binding = { appId: appObj.id, failoverChain: [] }
        const cur = Array.isArray(appObj.binding.failoverChain) ? [...appObj.binding.failoverChain] : []
        const idx = cur.indexOf(pid)
        if (idx >= 0) cur.splice(idx, 1)
        else cur.push(pid)
        appObj.binding.failoverChain = cur
        renderBody(page, state)
      }
      return
    }

    if (e.target.closest('#btn-fo-save')) {
      const appId = state.selectedAppId
      const activeProviderId = page.querySelector('#fo-primary')?.value || ''
      const failoverChain = (page.querySelector('#fo-chain')?.value || '')
        .split(/[,\s]+/)
        .map(s => s.trim())
        .filter(Boolean)
      const tierModels = {}
      const h = page.querySelector('#fo-tier-haiku')?.value.trim()
      const s = page.querySelector('#fo-tier-sonnet')?.value.trim()
      const o = page.querySelector('#fo-tier-opus')?.value.trim()
      if (h) tierModels.haiku = h
      if (s) tierModels.sonnet = s
      if (o) tierModels.opus = o
      try {
        await api.switchAppUpdateRouting({
          appId,
          activeProviderId,
          tierModels,
          failoverChain,
          failoverEnabled: Boolean(page.querySelector('#fo-enabled')?.checked),
          officialFallback: Boolean(page.querySelector('#fo-official')?.checked),
        })
        toast('路由与分档映射已保存', 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-rect-save')) {
      try {
        state.rectifier = await api.switchRectifierSave({
          enabled: Boolean(page.querySelector('#rect-enabled')?.checked),
          fixThinkingSignature: Boolean(page.querySelector('#rect-thinking')?.checked),
          mergeSystemMessages: Boolean(page.querySelector('#rect-system')?.checked),
          detectFake200Error: Boolean(page.querySelector('#rect-fake200')?.checked),
          normalizeRoleAlternation: Boolean(page.querySelector('#rect-role')?.checked),
          stripImages: Boolean(page.querySelector('#rect-strip-images')?.checked),
          streamIdleTimeoutSecs: parseInt(page.querySelector('#rect-idle')?.value, 10) || 90,
        })
        toast('协议整流器设置已生效', 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-pricing-prefs-save')) {
      try {
        state.pricing = await api.switchPricingSave({
          currency: page.querySelector('#pr-currency')?.value || 'USD',
          cnyRate: parseFloat(page.querySelector('#pr-cny-rate')?.value) || 7.25,
        })
        toast('计费币种与汇率已更新', 'success')
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-pricing-add')) {
      const modelPattern = page.querySelector('#pr-pat')?.value?.trim() || ''
      if (!modelPattern) { toast('请输入模型匹配关键词', 'warning'); return }
      try {
        state.pricing = await api.switchPricingSave({
          modelPattern,
          inputPerMtok: parseFloat(page.querySelector('#pr-in')?.value) || 0,
          outputPerMtok: parseFloat(page.querySelector('#pr-out')?.value) || 0,
          cacheReadPerMtok: parseFloat(page.querySelector('#pr-cr')?.value) || 0,
          cacheWritePerMtok: parseFloat(page.querySelector('#pr-cw')?.value) || 0,
        })
        toast(`已保存 ${modelPattern} 单价覆盖`, 'success')
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    const delPriceBtn = e.target.closest('[data-pricing-del]')
    if (delPriceBtn) {
      try {
        await api.switchPricingDelete(delPriceBtn.dataset.pricingDel)
        state.pricing = await api.switchPricingList()
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-acc-toggle-add')) {
      state.showAccountAdd = !state.showAccountAdd
      renderBody(page, state)
      return
    }
    const accCapBtn = e.target.closest('[data-acc-capture]')
    if (accCapBtn) {
      const service = accCapBtn.dataset.accCapture
      try {
        const res = await api.switchAccountsCapture({ service })
        toast(`已捕获 ${service} 登录凭证为槽位「${res?.account?.label || service}」`, 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    if (e.target.closest('#btn-acc-save')) {
      const service = page.querySelector('#acc-service')?.value || 'claude'
      const label = page.querySelector('#acc-label')?.value?.trim() || ''
      const raw = page.querySelector('#acc-token')?.value?.trim() || ''
      if (!label || !raw) { toast('请填写槽位名称与凭证', 'warning'); return }
      try {
        const payload = raw.startsWith('{')
          ? { service, label, credentialJson: raw }
          : { service, label, token: raw }
        await api.switchAccountsSave(payload)
        state.showAccountAdd = false
        toast('官方账号槽位已保存', 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const accActBtn = e.target.closest('[data-acc-activate]')
    if (accActBtn) {
      try {
        const res = await api.switchAccountsActivate(accActBtn.dataset.accActivate)
        toast(`已切换生效（旧凭证已快照 ${res?.snapshotId || ''}）`, 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }
    const accDelBtn = e.target.closest('[data-acc-del]')
    if (accDelBtn) {
      if (!await showConfirm('确定删除该官方账号槽位？不会删除本机当前登录文件。')) return
      try {
        await api.switchAccountsDelete(accDelBtn.dataset.accDel)
        toast('已删除槽位', 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })
}
