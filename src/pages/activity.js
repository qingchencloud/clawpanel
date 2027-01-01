/**
 * 流量观测、消费趋势分析、AI 排障与跨工具历史会话中心（#/activity）
 *
 * 2 大核心标签页：
 * 1. 流量观测与花费：4 格 KPI（含缓存 Token 统计与 USD/CNY 自动换算）+ 纯 SVG 14 天趋势图 + 点击任意请求查看完整详情弹窗 + 一键 AI 排障
 * 2. 跨工具历史会话：统一只读浏览 Claude Code / Codex / Gemini / OpenCode / Hermes / Pi / Qwen / Kimi 会话、真实 cwd 一键 Resume 与安全清理
 */
import { api, getActiveSwitchNode, setActiveSwitchNode } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { enhanceSwSelects } from '../components/sw-select.js'
import { openAIDrawerWithError } from '../components/ai-drawer.js'
import { enhanceModelCallError } from '../lib/model-error-diagnosis.js'
import { withButtonLoading, SW_SPINNER_SVG } from '../lib/sw-loading.js'
import { t } from '../lib/i18n.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function shortTime(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour12: false })
  } catch {
    return String(iso).slice(11, 19)
  }
}

function formatMoney(usd, currency = 'USD', cnyRate = 7.25) {
  const val = Number(usd || 0)
  if (currency === 'CNY') return `¥${(val * (Number(cnyRate) || 7.25)).toFixed(4)}`
  return `$${val.toFixed(4)}`
}

/** 零依赖轻量纯 SVG 柱状趋势图 */
function renderDailySvgChart(daily, currency, cnyRate) {
  if (!daily.length) {
    return `<div style="padding:18px;text-align:center;font-size:12.5px;color:var(--text-tertiary)">${esc(t('sw.actChartEmpty'))}</div>`
  }
  const maxReq = Math.max(1, ...daily.map(d => d.requests || 0))
  const w = 680
  const h = 136
  const padX = 24
  const padTop = 14
  const padBot = 26
  const plotW = w - padX * 2
  const plotH = h - padTop - padBot
  const step = plotW / Math.max(1, daily.length)
  const barW = Math.min(28, Math.max(8, step * 0.58))

  const bars = daily.map((d, i) => {
    const bh = Math.max(3, Math.round(((d.requests || 0) / maxReq) * plotH))
    const x = padX + i * step + (step - barW) / 2
    const y = padTop + plotH - bh
    const label = String(d.day || '').slice(5)
    const tip = `${d.day}: ${d.requests} · ${formatMoney(d.costUsd, currency, cnyRate)}`
    return `
      <g>
        <title>${esc(tip)}</title>
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh}" rx="3" fill="var(--accent)" opacity="0.88" />
        <text x="${(x + barW / 2).toFixed(1)}" y="${h - 8}" text-anchor="middle" font-size="10" fill="var(--text-tertiary)">${esc(label)}</text>
      </g>
    `
  }).join('')

  return `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:140px;display:block">
      <line x1="${padX}" y1="${padTop + plotH}" x2="${w - padX}" y2="${padTop + plotH}" stroke="var(--border-primary)" stroke-width="1" />
      ${bars}
    </svg>
  `
}

function downloadText(filename, content, mime) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function openTrafficDetailModal(item, providers, currency, cnyRate, onDiagnose) {
  const old = document.getElementById('sw-act-detail-overlay')
  if (old) old.remove()

  const failed = item.statusCode >= 400 || item.statusCode === 0
  const prov = providers.find(p => p.id === item.providerId)
  const mult = Number.isFinite(Number(item.costMultiplier))
    ? Number(item.costMultiplier)
    : (Number.isFinite(Number(prov?.costMultiplier)) ? Number(prov.costMultiplier) : 1.0)
  const protoText = item.inboundProto === item.upstreamProto
    ? item.inboundProto
    : `${item.inboundProto} → ${item.upstreamProto}`

  const overlay = document.createElement('div')
  overlay.id = 'sw-act-detail-overlay'
  overlay.className = 'modal-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.innerHTML = `
    <div class="modal" style="max-width:640px;width:min(640px,calc(100vw - 32px))" tabindex="-1">
      <div class="modal-title" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
        <span>${esc(t('sw.actDetailModalTitle'))}</span>
        <button type="button" class="btn btn-ghost btn-sm" id="act-detail-close" aria-label="${esc(t('common.close'))}">✕</button>
      </div>
      <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
        <div class="sw-detail-kv">
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldTime'))}</div>
            <div class="sw-detail-val sw-mono">${esc(String(item.createdAt || '—').replace('T', ' ').slice(0, 23))}</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldStatus'))}</div>
            <div class="sw-detail-val">
              <span class="sw-pill ${failed ? 'is-err' : 'is-ok'} sw-mono">${item.statusCode || 'ERR'}</span>
              ${item.isFailover ? `<span class="sw-pill is-warn" style="margin-left:4px">${esc(t('sw.badgeFailover'))}</span>` : ''}
              ${item.isOfficialFallback ? `<span class="sw-pill is-router" style="margin-left:4px">${esc(t('sw.providerOfficialName'))}</span>` : ''}
            </div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.colApp'))} / ${esc(t('sw.colProvider'))}</div>
            <div class="sw-detail-val">${esc(item.appId)} · ${esc(item.providerName || item.providerId)}</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.colModel'))}</div>
            <div class="sw-detail-val sw-mono">${esc(item.modelId || '—')}</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.colProto'))}</div>
            <div class="sw-detail-val sw-mono">${esc(protoText || '—')}</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldLatency'))}</div>
            <div class="sw-detail-val sw-mono">${item.ttfbMs || 0}ms / ${item.totalMs || 0}ms</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldTokens'))}</div>
            <div class="sw-detail-val sw-mono">${(item.inputTokens || 0).toLocaleString()} / ${(item.outputTokens || 0).toLocaleString()}</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldCache'))}</div>
            <div class="sw-detail-val sw-mono">${(item.cacheReadTokens || 0).toLocaleString()} / ${(item.cacheWriteTokens || 0).toLocaleString()}</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldMultiplier'))}</div>
            <div class="sw-detail-val sw-mono">${mult}x</div>
          </div>
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldCost'))} (${esc(currency)})</div>
            <div class="sw-detail-val sw-mono">${esc(formatMoney(item.estimatedCostUsd, currency, cnyRate))}</div>
          </div>
        </div>

        ${item.errorCode ? `
          <div class="sw-detail-cell">
            <div class="sw-detail-label">${esc(t('sw.actFieldErrorCode'))}</div>
            <div class="sw-detail-val sw-mono" style="color:var(--error)">${esc(item.errorCode)}</div>
          </div>
        ` : ''}

        <div class="sw-detail-cell">
          <div class="sw-detail-label">${esc(t('sw.actFieldErrorSummary'))}</div>
          <pre class="sw-diff-pre" style="margin-top:6px;max-height:180px;border-radius:6px;white-space:pre-wrap;word-break:break-word">${esc(item.errorSummary || t('sw.actNoError'))}</pre>
        </div>
      </div>
      <div class="modal-actions" style="margin-top:16px">
        <button type="button" class="btn btn-secondary btn-sm" id="act-detail-close-2">${esc(t('common.close'))}</button>
        ${failed ? `<button type="button" class="btn btn-primary btn-sm" id="act-detail-diagnose">${esc(t('sw.aiDiagnose'))}</button>` : ''}
      </div>
    </div>
  `

  const onKeyDown = e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }
  const close = () => {
    document.removeEventListener('keydown', onKeyDown)
    overlay.remove()
  }

  document.addEventListener('keydown', onKeyDown)
  document.body.appendChild(overlay)
  overlay.querySelector('#act-detail-close')?.addEventListener('click', close)
  overlay.querySelector('#act-detail-close-2')?.addEventListener('click', close)
  overlay.addEventListener('click', e => { if (e.target === overlay) close() })
  overlay.querySelector('#act-detail-diagnose')?.addEventListener('click', () => {
    close()
    onDiagnose(item)
  })
}

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    tab: 'traffic',
    appId: '',
    statusFilter: '',
    apps: [],
    providers: [],
    items: [],
    today: {},
    analytics: { days: 14, daily: [], byApp: [], byProvider: [], currency: 'USD', cnyRate: 7.25 },
    sessApp: '',
    sessQuery: '',
    sessions: [],
    selectedSession: null,
    selectedMessages: [],
    sessLoading: false,
    sessDetailLoading: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.activityTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.activityDesc'))}</p>
      </div>
      <div class="sw-tabs" role="tablist">
        <button type="button" class="sw-tab is-active" data-act-tab="traffic">${esc(t('sw.actTabTraffic'))}</button>
        <button type="button" class="sw-tab" data-act-tab="sessions">${esc(t('sw.actTabSessions'))}</button>
      </div>
    </div>
    <div id="sw-act-root">
      <div class="stat-card loading-placeholder" style="height:140px"></div>
    </div>
  `

  bindEvents(page, state)
  loadTraffic(page, state)
  return page
}

async function loadTraffic(page, state) {
  try {
    const [res, analyticsRes, appsRes, provRes] = await Promise.all([
      api.switchTrafficQuery({
        appId: state.appId || null,
        statusFilter: state.statusFilter || null,
        limit: 100,
      }),
      api.switchTrafficAnalytics(14).catch(() => null),
      state.apps.length ? Promise.resolve({ apps: state.apps }) : api.switchAppsStatus().catch(() => ({ apps: [] })),
      state.providers.length ? Promise.resolve({ providers: state.providers }) : api.switchProvidersList().catch(() => ({ providers: [] })),
    ])
    if (!state.apps.length && Array.isArray(appsRes?.apps) && appsRes.apps.length) {
      state.apps = appsRes.apps.filter(a => a.capabilities?.provider !== false)
    }
    if (!state.providers.length && Array.isArray(provRes?.providers)) {
      state.providers = provRes.providers
    }
    state.items = Array.isArray(res?.items) ? res.items : []
    state.today = res?.today || {}
    if (analyticsRes) state.analytics = analyticsRes
    renderBody(page, state)
  } catch (err) {
    const root = page.querySelector('#sw-act-root')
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

async function loadSessions(page, state) {
  state.sessLoading = true
  renderBody(page, state)
  try {
    const res = await api.switchSessionsList({
      appId: state.sessApp || null,
      query: state.sessQuery || null,
      limit: 80,
    })
    state.sessions = Array.isArray(res?.sessions) ? res.sessions : []
  } catch (err) {
    toast(err?.message || String(err), 'error')
  } finally {
    state.sessLoading = false
    renderBody(page, state)
  }
}

function renderTrafficTab(state) {
  const td = state.today || {}
  const an = state.analytics || {}
  const cur = an.currency || 'USD'
  const rate = an.cnyRate || 7.25
  const totalTok = (td.inputTokens || 0) + (td.outputTokens || 0)
  const cacheRead = td.cacheReadTokens || 0
  const cacheWrite = td.cacheWriteTokens || 0

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <div class="sw-head-actions">
          <select class="sw-select" id="act-app" style="width:170px">
            <option value="">${esc(t('sw.filterAllApps'))}</option>
            ${state.apps.map(a => `<option value="${esc(a.id)}" data-icon-app="${esc(a.id)}" ${state.appId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select>
          <select class="sw-select" id="act-status" style="width:130px">
            <option value="">${esc(t('sw.filterAllStatus'))}</option>
            <option value="ok" ${state.statusFilter === 'ok' ? 'selected' : ''}>${esc(t('sw.filterOk'))}</option>
            <option value="error" ${state.statusFilter === 'error' ? 'selected' : ''}>${esc(t('sw.filterError'))}</option>
            <option value="failover" ${state.statusFilter === 'failover' ? 'selected' : ''}>${esc(t('sw.filterFailover'))}</option>
          </select>
        </div>
        <div class="sw-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-export-csv">${esc(t('sw.actExportCsv'))}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-refresh">${esc(t('common.refresh'))}</button>
        </div>
      </div>

      <div class="sw-kpi-grid">
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(t('sw.kpiRequests'))}</div>
          <div class="sw-kpi-value">${td.requests || 0}</div>
          <div class="sw-kpi-sub">${esc(t('sw.actFailoverSub', { count: td.failoverCount || 0 }))}</div>
        </div>
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(t('sw.kpiSuccessRate'))}</div>
          <div class="sw-kpi-value">${Number(td.successRate ?? 100).toFixed(1)}%</div>
          <div class="sw-kpi-sub">${td.successCount || 0} / ${td.requests || 0}</div>
        </div>
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(t('sw.kpiAvgTtfb'))}</div>
          <div class="sw-kpi-value">${td.avgTtfbMs || 0} ms</div>
          <div class="sw-kpi-sub">${esc(t('sw.actAvgTtfbSub'))}</div>
        </div>
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(t('sw.kpiCost'))} (${esc(cur)})</div>
          <div class="sw-kpi-value">${esc(formatMoney(td.estimatedCostUsd, cur, rate))}</div>
          <div class="sw-kpi-sub sw-mono">${totalTok.toLocaleString()} tok${(cacheRead || cacheWrite) ? ` · ${esc(t('sw.actCacheSub', { read: cacheRead.toLocaleString(), write: cacheWrite.toLocaleString() }))}` : ''}</div>
        </div>
      </div>

      <div class="sw-panel">
        <div class="sw-panel-head">
          <span class="sw-panel-title">${esc(t('sw.actChartTitle'))}</span>
          <span class="sw-pill sw-mono">${esc(t('sw.actChartMeta', { apps: (an.byApp || []).length, providers: (an.byProvider || []).length }))}</span>
        </div>
        ${renderDailySvgChart(an.daily || [], cur, rate)}
        ${(an.byApp || []).length ? `
          <div class="sw-chip-row" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border-secondary)">
            ${an.byApp.map(a => `<span class="sw-pill sw-mono">${esc(a.appId)}: ${a.requests} · ${esc(formatMoney(a.costUsd, cur, rate))}</span>`).join('')}
          </div>
        ` : ''}
      </div>

      <div>
        ${state.items.length ? `
          <div class="sw-table-wrap">
            <table class="sw-table">
              <thead>
                <tr>
                  <th>${esc(t('sw.colTime'))}</th>
                  <th>${esc(t('sw.colApp'))}</th>
                  <th>${esc(t('sw.colProvider'))}</th>
                  <th>${esc(t('sw.colModel'))}</th>
                  <th>${esc(t('sw.colProto'))}</th>
                  <th>${esc(t('sw.colStatus'))}</th>
                  <th>${esc(t('sw.colLatency'))}</th>
                  <th>${esc(t('sw.colTokens'))}</th>
                  <th>${esc(t('sw.colAction'))}</th>
                </tr>
              </thead>
              <tbody>
                ${state.items.map((item, idx) => {
                  const failed = item.statusCode >= 400 || item.statusCode === 0
                  const itemTokens = (item.inputTokens || 0) + (item.outputTokens || 0)
                  const itemCache = (item.cacheReadTokens || 0) + (item.cacheWriteTokens || 0)
                  return `
                    <tr class="is-clickable" data-log-detail-idx="${idx}">
                      <td class="sw-mono">${esc(shortTime(item.createdAt))}</td>
                      <td><span class="sw-pill">${esc(item.appId)}</span></td>
                      <td>
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                          <span>${esc(item.providerName || item.providerId)}</span>
                          ${item.isFailover ? `<span class="sw-pill is-warn">${esc(t('sw.badgeFailover'))}</span>` : ''}
                          ${item.isOfficialFallback ? `<span class="sw-pill is-router">${esc(t('sw.providerOfficialName'))}</span>` : ''}
                        </div>
                      </td>
                      <td class="sw-mono">${esc(item.modelId || '—')}</td>
                      <td class="sw-mono" style="font-size:11px;color:var(--text-secondary)">
                        ${esc(item.inboundProto === item.upstreamProto ? item.inboundProto : `${item.inboundProto} → ${item.upstreamProto}`)}
                      </td>
                      <td>
                        <span class="sw-pill ${failed ? 'is-err' : 'is-ok'} sw-mono">${item.statusCode || 'ERR'}</span>
                      </td>
                      <td class="sw-mono">${item.ttfbMs}ms / ${item.totalMs}ms</td>
                      <td class="sw-mono" title="${itemCache ? `Cache R:${item.cacheReadTokens || 0} W:${item.cacheWriteTokens || 0}` : ''}">
                        ${itemTokens}${itemCache ? ` (+${itemCache}c)` : ''} · ${esc(formatMoney(item.estimatedCostUsd, cur, rate))}
                      </td>
                      <td>
                        <div style="display:flex;gap:4px;flex-wrap:wrap">
                          <button type="button" class="btn btn-ghost btn-sm" data-log-detail-idx="${idx}">${esc(t('sw.actDetailBtn'))}</button>
                          ${failed ? `<button type="button" class="btn btn-secondary btn-sm" data-diagnose-idx="${idx}">${esc(t('sw.aiDiagnose'))}</button>` : ''}
                        </div>
                      </td>
                    </tr>
                  `
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="sw-empty">${esc(t('sw.noTraffic'))}</div>`}
      </div>
    </div>
  `
}

function renderSessionsTab(state) {
  const isRemoteNode = getActiveSwitchNode().id !== 'local'
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div class="sw-head-actions">
          <select class="sw-select" id="sess-app-filter" style="width:170px">
            <option value="">${esc(t('sw.sessAllCli'))}</option>
            <option value="claude-code" data-icon-app="claude-code" ${state.sessApp === 'claude-code' ? 'selected' : ''}>Claude Code</option>
            <option value="codex" data-icon-app="codex" ${state.sessApp === 'codex' ? 'selected' : ''}>Codex / ChatGPT</option>
            <option value="gemini-cli" data-icon-app="gemini-cli" ${state.sessApp === 'gemini-cli' ? 'selected' : ''}>Gemini CLI</option>
            <option value="opencode" data-icon-app="opencode" ${state.sessApp === 'opencode' ? 'selected' : ''}>OpenCode</option>
            <option value="hermes" data-icon-app="hermes" ${state.sessApp === 'hermes' ? 'selected' : ''}>Hermes Agent</option>
            <option value="pi" data-icon-app="pi" ${state.sessApp === 'pi' ? 'selected' : ''}>Pi</option>
            <option value="qwen-code" data-icon-app="qwen-code" ${state.sessApp === 'qwen-code' ? 'selected' : ''}>Qwen Code</option>
            <option value="kimi-code" data-icon-app="kimi-code" ${state.sessApp === 'kimi-code' ? 'selected' : ''}>Kimi Code</option>
          </select>
          <input class="sw-input" id="sess-search" style="width:240px" value="${esc(state.sessQuery)}" placeholder="${esc(t('sw.sessSearchPh'))}">
        </div>
        <button type="button" class="btn btn-secondary btn-sm ${state.sessLoading ? 'is-loading' : ''}" id="btn-sess-refresh" ${state.sessLoading ? 'disabled' : ''}>
          ${state.sessLoading ? `${SW_SPINNER_SVG}<span>${esc(t('common.refresh'))}</span>` : esc(t('common.refresh'))}
        </button>
      </div>

      ${state.sessLoading ? '<div class="stat-card loading-placeholder" style="height:120px"></div>' : (
        state.sessions.length ? `
          <div class="sw-prompt-layout">
            <div class="sw-panel" style="display:flex;flex-direction:column;gap:8px;padding:12px;max-height:560px;overflow:auto">
              <div class="sw-section-title">${esc(t('sw.sessFoundCount', { count: state.sessions.length }))}</div>
              ${state.sessions.map((s, idx) => `
                <button type="button" class="sw-preset-item ${state.selectedSession?.filePath === s.filePath ? 'is-active' : ''}" data-sess-idx="${idx}" style="width:100%;min-width:0;flex-shrink:0;text-align:left">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0">
                    <span class="sw-pill">${esc(s.appName)}</span>
                    <span class="sw-mono" style="font-size:10.5px;color:var(--text-tertiary);flex-shrink:0">${esc(String(s.updatedAt || '').slice(0, 10))}</span>
                  </div>
                  <strong class="sw-clamp-2" style="font-size:12.5px;margin-top:2px;overflow-wrap:anywhere;word-break:break-word">${esc(s.title)}</strong>
                  <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary);display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.project || s.id)} · ${esc(t('sw.sessMsgCount', { count: s.messageCount }))}</span>
                </button>
              `).join('')}
            </div>

            <div class="sw-panel" style="display:flex;flex-direction:column;gap:12px;min-width:0">
              ${state.selectedSession ? `
                <div class="sw-session-head">
                  <div class="sw-session-title" title="${esc(state.selectedSession.title)}">${esc(state.selectedSession.title)}</div>
                  <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap;width:100%">
                    <div class="sw-session-meta" style="min-width:200px;flex:1">
                      ${state.selectedSession.cwd ? `<div class="sw-mono" title="${esc(state.selectedSession.cwd)}">${esc(state.selectedSession.cwd)}</div>` : ''}
                      <div class="sw-mono" title="${esc(state.selectedSession.resumeCmd)}">${esc(state.selectedSession.resumeCmd)}</div>
                    </div>
                    <div class="sw-session-actions">
                      <button type="button" class="btn btn-primary btn-sm" id="btn-sess-resume-term" ${isRemoteNode ? 'disabled' : ''} title="${esc(isRemoteNode ? t('sw.remoteTerminalUnsupported') : '')}">${esc(t('sw.sessResumeTerm'))}</button>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-sess-copy">${esc(t('sw.sessCopyCmd'))}</button>
                      <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" id="btn-sess-delete">${esc(t('sw.sessDeleteBtn'))}</button>
                    </div>
                  </div>
                </div>
                <div style="display:flex;flex-direction:column;gap:8px;max-height:460px;overflow:auto;padding-top:8px;border-top:1px solid var(--border-secondary)">
                  ${state.sessDetailLoading ? `
                    <div class="sw-empty" style="display:flex;align-items:center;justify-content:center;gap:8px">
                      ${SW_SPINNER_SVG}<span>${esc(t('common.loading'))}</span>
                    </div>
                  ` : (state.selectedMessages.map(m => `
                    <div style="padding:10px 12px;border-radius:var(--radius-sm);background:var(--bg-primary);border:1px solid var(--border-secondary)">
                      <div class="sw-mono" style="font-size:11px;font-weight:600;color:${m.role === 'user' ? 'var(--accent)' : 'var(--success)'};margin-bottom:4px">${esc(m.role)}</div>
                      <div style="font-size:12.5px;white-space:pre-wrap;word-break:break-word;line-height:1.55">${esc(m.text)}</div>
                    </div>
                  `).join('') || `<div class="sw-empty">${esc(t('sw.sessNoMessages'))}</div>`)}
                </div>
              ` : `<div class="sw-empty">${esc(t('sw.sessSelectHint'))}</div>`}
            </div>
          </div>
        ` : `<div class="sw-empty">${esc(t('sw.sessEmpty'))}</div>`
      )}
    </div>
  `
}

function renderBody(page, state) {
  page.querySelectorAll('[data-act-tab]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.actTab === state.tab)
  })
  const root = page.querySelector('#sw-act-root')
  if (!root) return
  root.innerHTML = state.tab === 'sessions' ? renderSessionsTab(state) : renderTrafficTab(state)
  enhanceSwSelects(page)
}

function triggerDiagnose(item) {
  const enhanced = enhanceModelCallError(item.errorSummary || item.errorCode || `HTTP ${item.statusCode}`)
  openAIDrawerWithError({
    scene: 'switch-router-traffic',
    title: t('sw.diagnoseFailTitle', { app: item.appId, status: item.statusCode || 'ERR' }),
    hint: `${item.appId} / ${item.providerName || item.providerId} / ${item.modelId} (${item.inboundProto}→${item.upstreamProto})`,
    error: enhanced,
  })
  navigate('/assistant')
}

function bindEvents(page, state) {
  page.addEventListener('change', e => {
    if (e.target.id === 'act-app') { state.appId = e.target.value; loadTraffic(page, state) }
    if (e.target.id === 'act-status') { state.statusFilter = e.target.value; loadTraffic(page, state) }
    if (e.target.id === 'sess-app-filter') { state.sessApp = e.target.value; loadSessions(page, state) }
  })

  page.addEventListener('keydown', e => {
    if (e.target.id === 'sess-search' && e.key === 'Enter') {
      state.sessQuery = e.target.value
      loadSessions(page, state)
    }
  })

  page.addEventListener('input', e => {
    if (e.target.id === 'sess-search') state.sessQuery = e.target.value
  })

  page.addEventListener('click', async e => {
    const backLocalBtn = e.target.closest('#btn-node-back-local')
    if (backLocalBtn) {
      await withButtonLoading(backLocalBtn, async () => {
        setActiveSwitchNode('local')
        toast(t('sw.switchedBackLocal'), 'success')
        await loadTraffic(page, state)
      })
      return
    }

    const tabBtn = e.target.closest('[data-act-tab]')
    if (tabBtn) {
      state.tab = tabBtn.dataset.actTab
      if (state.tab === 'sessions' && !state.sessions.length) {
        await loadSessions(page, state)
      } else {
        renderBody(page, state)
      }
      return
    }
    const actRefreshBtn = e.target.closest('#btn-act-refresh')
    if (actRefreshBtn) {
      await withButtonLoading(actRefreshBtn, () => loadTraffic(page, state))
      return
    }
    const sessRefreshBtn = e.target.closest('#btn-sess-refresh')
    if (sessRefreshBtn) {
      await withButtonLoading(sessRefreshBtn, () => loadSessions(page, state))
      return
    }

    const exportCsvBtn = e.target.closest('#btn-act-export-csv')
    if (exportCsvBtn) {
      await withButtonLoading(exportCsvBtn, async () => {
        const header = 'time,app,provider,model,inbound,upstream,status,ttfb_ms,total_ms,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd'
        const rows = state.items.map(i => [
          i.createdAt, i.appId, i.providerName || i.providerId, i.modelId,
          i.inboundProto, i.upstreamProto, i.statusCode, i.ttfbMs, i.totalMs,
          i.inputTokens, i.outputTokens, i.cacheReadTokens || 0, i.cacheWriteTokens || 0, i.estimatedCostUsd,
        ].map(v => JSON.stringify(v ?? '')).join(','))
        downloadText(`clawpanel-traffic-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...rows].join('\n'), 'text/csv;charset=utf-8')
        toast(t('sw.actCsvExported'), 'success')
      })
      return
    }

    const diagBtn = e.target.closest('[data-diagnose-idx]')
    if (diagBtn) {
      const item = state.items[Number(diagBtn.dataset.diagnoseIdx)]
      if (item) triggerDiagnose(item)
      return
    }

    const detailTarget = e.target.closest('[data-log-detail-idx]')
    if (detailTarget) {
      const item = state.items[Number(detailTarget.dataset.logDetailIdx)]
      if (item) {
        const an = state.analytics || {}
        openTrafficDetailModal(item, state.providers, an.currency || 'USD', an.cnyRate || 7.25, triggerDiagnose)
      }
      return
    }

    const sessBtn = e.target.closest('[data-sess-idx]')
    if (sessBtn) {
      const s = state.sessions[Number(sessBtn.dataset.sessIdx)]
      if (!s) return
      state.selectedSession = s
      state.selectedMessages = []
      state.sessDetailLoading = true
      renderBody(page, state)
      try {
        const detail = await api.switchSessionsDetail(s.filePath)
        if (state.selectedSession?.filePath === s.filePath) {
          state.selectedMessages = Array.isArray(detail?.messages) ? detail.messages : []
        }
      } catch (err) {
        toast(err?.message || String(err), 'error')
      } finally {
        state.sessDetailLoading = false
        renderBody(page, state)
      }
      return
    }

    const resumeBtn = e.target.closest('#btn-sess-resume-term')
    if (resumeBtn && state.selectedSession) {
      await withButtonLoading(resumeBtn, async () => {
        try {
          const res = await api.switchOpenTerminal({
            command: state.selectedSession.resumeCmd,
            cwd: state.selectedSession.cwd || '',
          })
          toast(t('sw.sessResumed', { terminal: res?.terminal || 'default' }), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }

    if (e.target.closest('#btn-sess-copy') && state.selectedSession) {
      await navigator.clipboard?.writeText(state.selectedSession.resumeCmd).catch(() => {})
      toast(t('sw.sessCopied', { cmd: state.selectedSession.resumeCmd }), 'success')
      return
    }

    const delSessBtn = e.target.closest('#btn-sess-delete')
    if (delSessBtn && state.selectedSession) {
      const ok = await showConfirm(t('sw.sessDeleteConfirm', { path: state.selectedSession.filePath }))
      if (!ok) return
      await withButtonLoading(delSessBtn, async () => {
        try {
          await api.switchSessionsDelete(state.selectedSession.filePath)
          state.selectedSession = null
          state.selectedMessages = []
          toast(t('sw.sessDeleted'), 'success')
          await loadSessions(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    }
  })
}
