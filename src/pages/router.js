/**
 * 线路与智能路由总控页（#/router）
 *
 * 合并原「模型渠道 + 官方通道 + 本地智能路由引擎 + Failover/四级映射」为单一高频工作区。
 */
import { api, isTauriRuntime } from '../lib/tauri-api.js'
import { getPlatformAccount } from '../lib/platform-account.js'
import { PROVIDER_PRESETS, API_TYPES } from '../lib/model-presets.js'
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

  const state = {
    router: null,
    providers: [],
    apps: [],
    probeMap: new Map(),
    probing: false,
    editing: null,
    selectedAppId: 'claude-code',
    rectifier: null,
    pricing: { rules: [], prefs: { currency: 'USD', cnyRate: 7.25 } },
    presetsDoc: { presets: [], balanceTemplates: [] },
    accountsData: { services: [], accounts: [], live: {} },
    speedResults: null,
    showAccountAdd: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.routerTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.routerDesc'))}</p>
      </div>
      <div class="sw-head-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-rt-deeplink">深链接导入</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-probe-all">${esc(t('sw.probeAll'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-add-provider">+ ${esc(t('sw.addProvider'))}</button>
      </div>
    </div>
    <div id="sw-router-body">
      <div class="stat-card loading-placeholder" style="height:120px"></div>
    </div>
  `

  bindEvents(page, state)
  loadAll(page, state)
  return page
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
  if (h.state === 'open') {
    return `<span class="sw-pill is-err">${esc(t('sw.healthOpen', { sec: h.cooldownRemainingSecs || 0 }))}</span>`
  }
  if (h.state === 'half_open') {
    return `<span class="sw-pill is-warn">${esc(t('sw.healthHalfOpen'))}</span>`
  }
  return `<span class="sw-pill is-ok">${esc(t('sw.healthClosed'))}</span>`
}

function renderEditor(draft, state) {
  const modelText = (draft.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean).join('\n')
  const presets = state.presetsDoc?.presets?.length ? state.presetsDoc.presets : PROVIDER_PRESETS.map(p => ({ id: p.key, name: p.label, baseUrl: p.baseUrl, protocol: p.api, category: 'official', models: [] }))
  const balTemplates = state.presetsDoc?.balanceTemplates || []
  const endpoints = Array.isArray(draft.providerConfig?.endpoints) ? draft.providerConfig.endpoints : []
  const endpointsText = endpoints.map(e => (typeof e === 'string' ? e : e.url)).filter(Boolean).join('\n')
  const balCfg = draft.providerConfig?.balanceConfig || {}

  return `
    <div class="sw-panel" id="sw-provider-editor">
      <div class="sw-panel-head">
        <span class="sw-panel-title">${esc(draft.id ? t('sw.editProvider') : t('sw.addProvider'))}</span>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-editor-cancel">${esc(t('common.cancel'))}</button>
      </div>
      <div class="sw-form-grid">
        <div>
          <label class="sw-field-label">厂商预设模板（${presets.length} 款一键填充）</label>
          <select class="sw-select" id="ed-preset">
            <option value="">${esc(t('modelChannels.presetCustom'))}</option>
            ${presets.map(p => `<option value="${esc(p.id)}" ${p.id === draft.presetKey ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="sw-field-label">${esc(t('modelChannels.name'))}</label>
          <input class="sw-input" id="ed-name" value="${esc(draft.name || '')}" placeholder="${esc(t('modelChannels.namePlaceholder'))}">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('modelChannels.baseUrl'))}</label>
          <input class="sw-input sw-mono" id="ed-url" value="${esc(draft.baseUrl || '')}" placeholder="https://api.openai.com/v1">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('modelChannels.apiType'))}</label>
          <select class="sw-select" id="ed-proto">
            ${API_TYPES.map(a => `<option value="${esc(a.value)}" ${a.value === (draft.protocol || 'openai-completions') ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="sw-field-label">${esc(t('modelChannels.apiKey'))}</label>
          <input class="sw-input sw-mono" type="password" id="ed-key" value="" placeholder="${esc(draft.apiKeySaved ? `${t('modelChannels.keySaved', { mask: draft.apiKeyMask })}（${t('modelChannels.apiKeyHint')}）` : 'sk-...')}">
        </div>
        <div>
          <label class="sw-field-label">${esc(t('modelChannels.defaultModel'))}</label>
          <input class="sw-input sw-mono" id="ed-default-model" value="${esc(draft.defaultModel || '')}" placeholder="${esc(t('modelChannels.defaultModelNone'))}">
        </div>
        <div class="wide">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <label class="sw-field-label" style="margin:0">${esc(t('modelChannels.models'))}</label>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-fetch">${esc(t('modelChannels.fetchModels'))}</button>
          </div>
          <textarea class="sw-textarea" id="ed-models" placeholder="gpt-4o&#10;claude-sonnet-4-5&#10;deepseek-chat">${esc(modelText)}</textarea>
        </div>
        <div class="wide">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <label class="sw-field-label" style="margin:0">多备用端点线路（每行一个 URL，支持一键并行测速优选）</label>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-ed-speedtest">并行测速并选用最快</button>
          </div>
          <textarea class="sw-textarea" id="ed-endpoints" style="min-height:64px" placeholder="https://mirror-1.example.com/v1&#10;https://mirror-2.example.com/v1">${esc(endpointsText)}</textarea>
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
        <div>
          <label class="sw-field-label">余额 / 额度查询模板</label>
          <select class="sw-select" id="ed-bal-tpl">
            <option value="">自动匹配 / OneAPI 标准</option>
            ${balTemplates.map(bt => `<option value="${esc(bt.id)}" ${bt.id === balCfg.templateId ? 'selected' : ''}>${esc(bt.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="sw-field-label">自定义余额接口 URL（可选，支持 {{origin}}）</label>
          <input class="sw-input sw-mono" id="ed-bal-url" value="${esc(balCfg.customUrl || '')}" placeholder="留空使用内置模板">
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button type="button" class="btn btn-secondary btn-sm" id="btn-editor-cancel-2">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-editor-save">${esc(t('modelChannels.save'))}</button>
      </div>
    </div>
  `
}

function renderBody(page, state) {
  const root = page.querySelector('#sw-router-body')
  if (!root) return
  const r = state.router || {}
  const running = Boolean(r.running)
  const selectedApp = state.apps.find(a => a.id === state.selectedAppId) || state.apps[0]
  const binding = selectedApp?.binding || {}
  const tiers = binding.tierModels || {}
  const account = isTauriRuntime() ? getPlatformAccount() : null

  root.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:16px">
      ${state.editing ? renderEditor(state.editing, state) : ''}

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="sw-status-dot ${running ? 'is-on' : ''}"></span>
            <span class="sw-panel-title">${esc(t('sw.routerEngineTitle'))}</span>
            <span class="sw-pill sw-mono">${esc(r.baseUrl || 'http://127.0.0.1:18799')}</span>
            <span class="sw-pill">Anthropic ↔ OpenAI ↔ Responses ↔ Gemini</span>
          </div>
          <div class="sw-head-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-rctrl="${running ? 'restart' : 'start'}">${esc(running ? t('sw.routerRestart') : t('sw.routerStart'))}</button>
            ${running ? `<button type="button" class="btn btn-ghost btn-sm" data-rctrl="stop">${esc(t('sw.routerStop'))}</button>` : ''}
          </div>
        </div>
        <div class="sw-form-grid" style="grid-template-columns:repeat(auto-fit,minmax(160px,1fr))">
          <div>
            <label class="sw-field-label">${esc(t('sw.routerPort'))}</label>
            <input class="sw-input sw-mono" type="number" id="rt-port" value="${esc(r.configuredPort || r.port || 18799)}" min="1024" max="65535">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.routerThreshold'))}</label>
            <input class="sw-input sw-mono" type="number" id="rt-threshold" value="${esc(r.failoverThreshold || 3)}" min="1" max="20">
          </div>
          <div>
            <label class="sw-field-label">${esc(t('sw.routerCooldown'))}</label>
            <input class="sw-input sw-mono" type="number" id="rt-cooldown" value="${esc(r.cooldownSecs || 30)}" min="5" max="600">
          </div>
          <div style="display:flex;align-items:flex-end">
            <button type="button" class="btn btn-primary btn-sm" id="btn-rt-save" style="width:100%">${esc(t('sw.routerSaveApply'))}</button>
          </div>
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;margin-top:12px;font-size:12.5px;color:var(--text-secondary);cursor:pointer">
          <input type="checkbox" id="rt-autostart" ${r.autoStart !== false ? 'checked' : ''}>
          ${esc(t('sw.routerAutoStart'))}
        </label>
      </div>

      ${isTauriRuntime() ? `
        <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div>
            <div class="sw-panel-title">${esc(t('platform.title'))} · ${esc(account?.phase === 'bound' ? (account.member?.email_masked || '已绑定') : t('platform.guest'))}</div>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${esc(t('sw.officialFallback'))}</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-open-account">${esc(t('platform.title'))} →</button>
        </div>
      ` : ''}

      <div class="sw-panel">
        <div class="sw-panel-head">
          <span class="sw-panel-title">${esc(t('sw.providersTitle'))} (${state.providers.length})</span>
          <a href="#/model-channels" style="font-size:12px;color:var(--accent);text-decoration:none">${esc(t('modelChannels.title'))} (旧视图) →</a>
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
                  <span class="sw-pill sw-mono">${esc(p.apiKeySaved ? p.apiKeyMask : t('modelChannels.keyMissing'))}</span>
                  <span class="sw-pill">${esc(t('modelChannels.modelCount', { count: (p.models || []).length }))}</span>
                  ${p.providerConfig?.balanceSnapshot?.summary ? `<span class="sw-pill is-ok sw-mono" title="最近查询：${esc(p.providerConfig.balanceSnapshot.checkedAt || '')}">余额 ${esc(p.providerConfig.balanceSnapshot.summary)}</span>` : ''}
                  ${Array.isArray(p.providerConfig?.endpoints) && p.providerConfig.endpoints.length ? `<span class="sw-pill">${p.providerConfig.endpoints.length + 1} 端点</span>` : ''}
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px;padding-top:8px;border-top:1px solid var(--border-secondary)">
                  <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary)">ID: ${esc(p.id)}</span>
                  <div style="display:flex;gap:6px">
                    <button type="button" class="btn btn-ghost btn-sm" data-bal-prov="${esc(p.id)}" title="查询该渠道实时余额 / 额度">查余额</button>
                    <button type="button" class="btn btn-secondary btn-sm" data-edit-prov="${esc(p.id)}">${esc(t('common.edit'))}</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-del-prov="${esc(p.id)}" style="color:var(--error)">${esc(t('common.delete'))}</button>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        ` : `<div class="sw-empty">${esc(t('sw.noProviderInRouter'))}</div>`}
      </div>

      ${selectedApp ? (() => {
        const routableApps = state.apps.filter(a => a.capabilities?.provider !== false)
        const curApp = routableApps.find(a => a.id === state.selectedAppId) || routableApps[0] || selectedApp
        const curBinding = curApp?.binding || {}
        const curTiers = curBinding.tierModels || {}
        const chainList = Array.isArray(curBinding.failoverChain) ? curBinding.failoverChain : []
        return `
        <div class="sw-panel">
          <div class="sw-panel-head">
            <span class="sw-panel-title">${esc(t('sw.failoverTitle'))}</span>
            <select class="sw-select" id="fo-app-select" style="width:200px">
              ${routableApps.map(a => `<option value="${esc(a.id)}" ${a.id === curApp.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
            </select>
          </div>
          <div class="sw-form-grid">
            <div>
              <label class="sw-field-label">${esc(t('sw.fieldProvider'))}</label>
              <select class="sw-select" id="fo-primary">
                <option value="">${esc(t('sw.selectProvider'))}</option>
                ${state.providers.map(p => `<option value="${esc(p.id)}" ${p.id === curBinding.activeProviderId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.failoverChainLabel'))}</label>
              <input type="hidden" id="fo-chain" value="${esc(chainList.join(','))}">
              <div class="sw-chip-row" style="min-height:32px;align-items:center">
                ${state.providers.map(p => {
                  const idx = chainList.indexOf(p.id)
                  const on = idx >= 0
                  return `<button type="button" class="sw-chip-toggle ${on ? 'is-on' : ''}" data-fo-chain-toggle="${esc(p.id)}">${on ? `#${idx + 1} ` : '+ '}${esc(p.name)}</button>`
                }).join('') || '<span style="font-size:12px;color:var(--text-tertiary)">暂无备选线路</span>'}
              </div>
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.tierHaiku'))}</label>
              <input class="sw-input sw-mono" id="fo-tier-haiku" value="${esc(curTiers.haiku || '')}" placeholder="可选，如 deepseek-chat">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.tierSonnet'))}</label>
              <input class="sw-input sw-mono" id="fo-tier-sonnet" value="${esc(curTiers.sonnet || '')}" placeholder="可选，如 claude-sonnet-4-5">
            </div>
            <div>
              <label class="sw-field-label">${esc(t('sw.tierOpus'))}</label>
              <input class="sw-input sw-mono" id="fo-tier-opus" value="${esc(curTiers.opus || '')}" placeholder="可选，如 deepseek-reasoner">
            </div>
            <div style="display:flex;flex-direction:column;justify-content:center;gap:6px">
              <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                <input type="checkbox" id="fo-enabled" ${curBinding.failoverEnabled !== false ? 'checked' : ''}>
                ${esc(t('sw.failoverEnable'))}
              </label>
              ${isTauriRuntime() ? `
                <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                  <input type="checkbox" id="fo-official" ${curBinding.officialFallback ? 'checked' : ''}>
                  ${esc(t('sw.officialFallback'))}
                </label>
              ` : ''}
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:14px">
            <button type="button" class="btn btn-primary btn-sm" id="btn-fo-save">${esc(t('sw.saveRouting'))}</button>
          </div>
        </div>
      `
      })() : ''}

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">协议整流器（Rectifier · 专治第三方中转站兼容异常）</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              自动修复 Thinking 签名块、合并 system 消息、拦截中转站「伪 HTTP 200 错误体」并触发 Failover。
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-rect-save">保存整流设置</button>
        </div>
        <div class="sw-form-grid">
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-enabled" ${state.rectifier?.enabled !== false ? 'checked' : ''}>
            启用协议整流中间件（总开关）
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-thinking" ${state.rectifier?.fixThinkingSignature !== false ? 'checked' : ''}>
            自动清洗缺失签名的 Thinking 块
          </label>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="rect-system" ${state.rectifier?.mergeSystemMessages !== false ? 'checked' : ''}>
            合并 messages 内 system 角色至顶层 system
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

      <div class="sw-panel">
        <div class="sw-panel-head">
          <div>
            <span class="sw-panel-title">计费币种与模型自定义单价（含 Prompt Cache 折扣）</span>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">
              已内置 Claude / GPT / Gemini / DeepSeek / Qwen / Kimi / MiniMax 单价；可在此切换 USD / CNY 展示或覆盖指定模型价格。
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
              捕获本机已登录的官方订阅凭证为独立槽位，支持多号一键切换（切换前自动生成 SHA-256 快照可回滚）。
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
              <input class="sw-input sw-mono" type="password" id="acc-token" placeholder="粘贴 Token 或 {\"OPENAI_API_KEY\":\"...\"}">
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
                    <span class="sw-pill sw-mono">${esc(acc.credentialMask || '已加密存储')}</span>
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

function bindEvents(page, state) {
  page.addEventListener('change', e => {
    if (e.target.id === 'ed-preset') {
      const presets = state.presetsDoc?.presets || []
      const preset = presets.find(p => p.id === e.target.value)
        || PROVIDER_PRESETS.find(p => p.key === e.target.value)
      if (preset) {
        const nameEl = page.querySelector('#ed-name')
        const urlEl = page.querySelector('#ed-url')
        const protoEl = page.querySelector('#ed-proto')
        const defEl = page.querySelector('#ed-default-model')
        const modelsEl = page.querySelector('#ed-models')
        const balTplEl = page.querySelector('#ed-bal-tpl')
        if (nameEl) nameEl.value = preset.name || preset.label || ''
        if (urlEl) urlEl.value = preset.baseUrl || ''
        if (protoEl) protoEl.value = preset.protocol || preset.api || 'openai-completions'
        if (defEl && preset.defaultModel) defEl.value = preset.defaultModel
        if (modelsEl && Array.isArray(preset.models) && preset.models.length) {
          modelsEl.value = preset.models.join('\n')
        }
        if (balTplEl && preset.balanceTemplateId) balTplEl.value = preset.balanceTemplateId
      }
      return
    }
    if (e.target.id === 'fo-app-select') {
      state.selectedAppId = e.target.value
      renderBody(page, state)
    }
  })

  page.addEventListener('click', async e => {
    if (e.target.closest('#btn-open-account')) { navigate('/account'); return }

    if (e.target.closest('#btn-rt-deeplink')) {
      const res = await showDeeplinkImportModal()
      if (res) await loadAll(page, state)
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
      return
    }

    const balBtn = e.target.closest('[data-bal-prov]')
    if (balBtn) {
      const pid = balBtn.dataset.balProv
      try {
        const res = await api.switchQueryProviderBalance({ providerId: pid })
        toast(`实时余额：${res?.summary || '查询完成'}`, 'success')
        await loadAll(page, state)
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

    if (e.target.closest('#btn-add-provider')) {
      state.editing = { id: '', name: '', presetKey: '', baseUrl: '', protocol: 'openai-completions', models: [], defaultModel: '' }
      renderBody(page, state)
      return
    }

    if (e.target.closest('#btn-editor-cancel') || e.target.closest('#btn-editor-cancel-2')) {
      state.editing = null
      renderBody(page, state)
      return
    }

    if (e.target.closest('#btn-ed-fetch')) {
      const baseUrl = page.querySelector('#ed-url')?.value.trim() || ''
      const apiKey = page.querySelector('#ed-key')?.value.trim() || '__KEEP__'
      const protocol = page.querySelector('#ed-proto')?.value || 'openai-completions'
      if (!baseUrl) { toast(t('modelChannels.fetchNeedInput'), 'warning'); return }
      try {
        const res = await api.switchFetchProviderModels({
          providerId: state.editing?.id || '',
          baseUrl,
          apiKey,
          protocol,
        })
        const ids = (res?.models || []).map(m => (typeof m === 'string' ? m : m.id)).filter(Boolean)
        if (!ids.length) { toast(t('modelChannels.fetchEmpty'), 'warning'); return }
        const area = page.querySelector('#ed-models')
        const existing = (area?.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const merged = Array.from(new Set([...existing, ...ids]))
        if (area) area.value = merged.join('\n')
        toast(`已拉取 ${ids.length} 个模型 (${res?.latencyMs || 0}ms)`, 'success')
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
          const urlEl = page.querySelector('#ed-url')
          if (urlEl) urlEl.value = res.fastestUrl
          toast(`测速完成，已选用最快端点：${res.fastestUrl}`, 'success')
        } else {
          toast('所有端点均不可达，请检查网络或出站代理', 'warning')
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
      const presetKey = page.querySelector('#ed-preset')?.value || ''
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
      if (!name) { toast(t('modelChannels.nameRequired'), 'warning'); return }
      if (!/^https?:\/\//i.test(baseUrl)) { toast(t('modelChannels.baseUrlRequired'), 'warning'); return }
      try {
        await api.switchProviderSave({
          id: state.editing?.id || '',
          name,
          presetKey,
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
        toast(t('modelChannels.saved'), 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    const editBtn = e.target.closest('[data-edit-prov]')
    if (editBtn) {
      const p = state.providers.find(x => x.id === editBtn.dataset.editProv)
      if (p) { state.editing = { ...p }; renderBody(page, state) }
      return
    }

    const delBtn = e.target.closest('[data-del-prov]')
    if (delBtn) {
      const p = state.providers.find(x => x.id === delBtn.dataset.delProv)
      if (!p) return
      const ok = await showConfirm(t('modelChannels.deleteConfirm', { name: p.name }))
      if (!ok) return
      try {
        await api.switchProviderDelete(p.id)
        toast(t('modelChannels.deleted'), 'success')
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
        toast(state.router?.running ? t('sw.routerRunning') : t('sw.routerStopped'), 'success')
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
        toast(t('sw.routingSaved'), 'success')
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
      const failoverEnabled = Boolean(page.querySelector('#fo-enabled')?.checked)
      const officialFallback = Boolean(page.querySelector('#fo-official')?.checked)
      try {
        await api.switchAppUpdateRouting({
          appId,
          activeProviderId,
          tierModels,
          failoverChain,
          failoverEnabled,
          officialFallback,
        })
        toast(t('sw.routingSaved'), 'success')
        await loadAll(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })
}
