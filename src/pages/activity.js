/**
 * 流量观测与一键 AI 排障页（#/activity）
 *
 * 实时展示经过本地路由的每次请求状态、首字延迟、Token、估算费用；
 * 失败请求支持一键把脱敏元数据与错误诊断提示注入晴辰 AI 助手。
 */
import { api } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { openAIDrawerWithError } from '../components/ai-drawer.js'
import { enhanceModelCallError } from '../lib/model-error-diagnosis.js'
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
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false })
  } catch {
    return String(iso).slice(11, 19)
  }
}

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    appId: '',
    statusFilter: '',
    apps: [],
    items: [],
    today: {},
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.activityTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.activityDesc'))}</p>
      </div>
      <div class="sw-head-actions">
        <select class="sw-select" id="act-app" style="width:170px">
          <option value="">${esc(t('sw.filterAllApps'))}</option>
        </select>
        <select class="sw-select" id="act-status" style="width:130px">
          <option value="">${esc(t('sw.filterAllStatus'))}</option>
          <option value="ok">${esc(t('sw.filterOk'))}</option>
          <option value="error">${esc(t('sw.filterError'))}</option>
          <option value="failover">${esc(t('sw.filterFailover'))}</option>
        </select>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-act-refresh">${esc(t('common.refresh'))}</button>
      </div>
    </div>
    <div id="sw-act-root">
      <div class="stat-card loading-placeholder" style="height:120px"></div>
    </div>
  `

  bindEvents(page, state)
  loadData(page, state)
  return page
}

async function loadData(page, state) {
  try {
    const [res, appsRes] = await Promise.all([
      api.switchTrafficQuery({
        appId: state.appId || null,
        statusFilter: state.statusFilter || null,
        limit: 100,
      }),
      state.apps.length ? Promise.resolve({ apps: state.apps }) : api.switchAppsStatus().catch(() => ({ apps: [] })),
    ])
    if (!state.apps.length && Array.isArray(appsRes?.apps) && appsRes.apps.length) {
      state.apps = appsRes.apps.filter(a => a.capabilities?.provider !== false)
      const sel = page.querySelector('#act-app')
      if (sel) {
        sel.innerHTML = `<option value="">${esc(t('sw.filterAllApps'))}</option>` +
          state.apps.map(a => `<option value="${esc(a.id)}" ${state.appId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')
      }
    }
    state.items = Array.isArray(res?.items) ? res.items : []
    state.today = res?.today || {}
    renderBody(page, state)
  } catch (err) {
    const root = page.querySelector('#sw-act-root')
    if (root) root.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
  }
}

function renderBody(page, state) {
  const root = page.querySelector('#sw-act-root')
  if (!root) return
  const td = state.today || {}
  const totalTok = (td.inputTokens || 0) + (td.outputTokens || 0)

  root.innerHTML = `
    <div class="sw-kpi-grid">
      <div class="sw-kpi-card">
        <div class="sw-kpi-label">${esc(t('sw.kpiRequests'))}</div>
        <div class="sw-kpi-value">${td.requests || 0}</div>
        <div class="sw-kpi-sub">Failover: ${td.failoverCount || 0}</div>
      </div>
      <div class="sw-kpi-card">
        <div class="sw-kpi-label">${esc(t('sw.kpiSuccessRate'))}</div>
        <div class="sw-kpi-value">${Number(td.successRate ?? 100).toFixed(1)}%</div>
        <div class="sw-kpi-sub">${td.successCount || 0} / ${td.requests || 0}</div>
      </div>
      <div class="sw-kpi-card">
        <div class="sw-kpi-label">${esc(t('sw.kpiAvgTtfb'))}</div>
        <div class="sw-kpi-value">${td.avgTtfbMs || 0} ms</div>
        <div class="sw-kpi-sub">首字节响应均值</div>
      </div>
      <div class="sw-kpi-card">
        <div class="sw-kpi-label">${esc(t('sw.kpiCost'))}</div>
        <div class="sw-kpi-value">$${Number(td.estimatedCostUsd || 0).toFixed(4)}</div>
        <div class="sw-kpi-sub sw-mono">${totalTok.toLocaleString()} tokens</div>
      </div>
    </div>

    <div style="margin-top:16px">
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
                return `
                  <tr>
                    <td class="sw-mono">${esc(shortTime(item.createdAt))}</td>
                    <td><span class="sw-pill">${esc(item.appId)}</span></td>
                    <td>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <span>${esc(item.providerName || item.providerId)}</span>
                        ${item.isFailover ? '<span class="sw-pill is-warn">Failover</span>' : ''}
                        ${item.isOfficialFallback ? '<span class="sw-pill is-router">官方兜底</span>' : ''}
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
                    <td class="sw-mono">${(item.inputTokens || 0) + (item.outputTokens || 0)} · $${Number(item.estimatedCostUsd || 0).toFixed(4)}</td>
                    <td>
                      ${failed ? `<button type="button" class="btn btn-secondary btn-sm" data-diagnose-idx="${idx}">${esc(t('sw.aiDiagnose'))}</button>` : '—'}
                    </td>
                  </tr>
                `
              }).join('')}
            </tbody>
          </table>
        </div>
      ` : `<div class="sw-empty">${esc(t('sw.noTraffic'))}</div>`}
    </div>
  `
}

function bindEvents(page, state) {
  page.addEventListener('change', e => {
    if (e.target.id === 'act-app') { state.appId = e.target.value; loadData(page, state) }
    if (e.target.id === 'act-status') { state.statusFilter = e.target.value; loadData(page, state) }
  })

  page.addEventListener('click', e => {
    if (e.target.closest('#btn-act-refresh')) {
      loadData(page, state)
      return
    }
    const diagBtn = e.target.closest('[data-diagnose-idx]')
    if (diagBtn) {
      const item = state.items[Number(diagBtn.dataset.diagnoseIdx)]
      if (!item) return
      const enhanced = enhanceModelCallError(item.errorSummary || item.errorCode || `HTTP ${item.statusCode}`)
      openAIDrawerWithError({
        scene: 'switch-router-traffic',
        title: `本地路由请求失败 · ${item.appId} (${item.statusCode || 'ERR'})`,
        hint: `工具=${item.appId} 渠道=${item.providerName || item.providerId} 模型=${item.modelId} 协议=${item.inboundProto}→${item.upstreamProto}`,
        error: enhanced,
      })
      navigate('/assistant')
    }
  })
}
