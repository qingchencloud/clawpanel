/**
 * 流量观测、消费趋势分析、AI 排障与跨工具历史会话中心（#/activity）
 *
 * 2 大核心标签页：
 * 1. 流量观测与花费：4 格 KPI（支持 USD/CNY 自动换算）+ 纯 SVG 14 天趋势图 + 按工具/线路花费分布 + CSV/JSON 导出 + 实时请求表（一键 AI 排障）
 * 2. 跨工具历史会话：统一只读浏览 Claude Code / Codex / ChatGPT / Gemini CLI 真实会话、全文搜索、消息预览、一键复制 Resume 命令与安全清理
 */
import { api } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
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

function formatMoney(usd, currency = 'USD', cnyRate = 7.25) {
  const val = Number(usd || 0)
  if (currency === 'CNY') return `¥${(val * (Number(cnyRate) || 7.25)).toFixed(4)}`
  return `$${val.toFixed(4)}`
}

/** 零依赖轻量纯 SVG 柱状趋势图 */
function renderDailySvgChart(daily, currency, cnyRate) {
  if (!daily.length) {
    return '<div style="padding:18px;text-align:center;font-size:12.5px;color:var(--text-tertiary)">近 14 天暂无本地路由流量数据，使用「本地路由」模式发起请求后将自动绘制消费与请求趋势。</div>'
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
    const tip = `${d.day}: ${d.requests} 次请求 · ${formatMoney(d.costUsd, currency, cnyRate)}`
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

export async function render() {
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    tab: 'traffic',
    appId: '',
    statusFilter: '',
    apps: [],
    items: [],
    today: {},
    analytics: { days: 14, daily: [], byApp: [], byProvider: [], currency: 'USD', cnyRate: 7.25 },
    // 会话中心
    sessApp: '',
    sessQuery: '',
    sessions: [],
    selectedSession: null,
    selectedMessages: [],
    sessLoading: false,
  }

  page.innerHTML = `
    <div class="page-header sw-head-row">
      <div>
        <h1 class="page-title">${esc(t('sw.activityTitle'))}</h1>
        <p class="page-desc">${esc(t('sw.activityDesc'))}</p>
      </div>
      <div class="sw-tabs" role="tablist">
        <button type="button" class="sw-tab is-active" data-act-tab="traffic">流量与花费分析</button>
        <button type="button" class="sw-tab" data-act-tab="sessions">跨工具历史会话</button>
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
    const [res, analyticsRes, appsRes] = await Promise.all([
      api.switchTrafficQuery({
        appId: state.appId || null,
        statusFilter: state.statusFilter || null,
        limit: 100,
      }),
      api.switchTrafficAnalytics(14).catch(() => null),
      state.apps.length ? Promise.resolve({ apps: state.apps }) : api.switchAppsStatus().catch(() => ({ apps: [] })),
    ])
    if (!state.apps.length && Array.isArray(appsRes?.apps) && appsRes.apps.length) {
      state.apps = appsRes.apps.filter(a => a.capabilities?.provider !== false)
    }
    state.items = Array.isArray(res?.items) ? res.items : []
    state.today = res?.today || {}
    if (analyticsRes) state.analytics = analyticsRes
    renderBody(page, state)
  } catch (err) {
    const root = page.querySelector('#sw-act-root')
    if (root) root.innerHTML = `<div class="sw-empty">${esc(err?.message || String(err))}</div>`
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

  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <div class="sw-head-actions">
          <select class="sw-select" id="act-app" style="width:170px">
            <option value="">${esc(t('sw.filterAllApps'))}</option>
            ${state.apps.map(a => `<option value="${esc(a.id)}" ${state.appId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select>
          <select class="sw-select" id="act-status" style="width:130px">
            <option value="">${esc(t('sw.filterAllStatus'))}</option>
            <option value="ok" ${state.statusFilter === 'ok' ? 'selected' : ''}>${esc(t('sw.filterOk'))}</option>
            <option value="error" ${state.statusFilter === 'error' ? 'selected' : ''}>${esc(t('sw.filterError'))}</option>
            <option value="failover" ${state.statusFilter === 'failover' ? 'selected' : ''}>${esc(t('sw.filterFailover'))}</option>
          </select>
        </div>
        <div class="sw-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-export-csv">导出 CSV</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-refresh">${esc(t('common.refresh'))}</button>
        </div>
      </div>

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
          <div class="sw-kpi-label">${esc(t('sw.kpiCost'))} (${esc(cur)})</div>
          <div class="sw-kpi-value">${esc(formatMoney(td.estimatedCostUsd, cur, rate))}</div>
          <div class="sw-kpi-sub sw-mono">${totalTok.toLocaleString()} tokens</div>
        </div>
      </div>

      <div class="sw-panel">
        <div class="sw-panel-head">
          <span class="sw-panel-title">近 14 天请求与花费趋势</span>
          <span class="sw-pill sw-mono">${(an.byApp || []).length} 工具 · ${(an.byProvider || []).length} 渠道</span>
        </div>
        ${renderDailySvgChart(an.daily || [], cur, rate)}
        ${(an.byApp || []).length ? `
          <div class="sw-chip-row" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border-secondary)">
            ${an.byApp.map(a => `<span class="sw-pill sw-mono">${esc(a.appId)}: ${a.requests} 次 · ${esc(formatMoney(a.costUsd, cur, rate))}</span>`).join('')}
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
                      <td class="sw-mono">${(item.inputTokens || 0) + (item.outputTokens || 0)} · ${esc(formatMoney(item.estimatedCostUsd, cur, rate))}</td>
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
    </div>
  `
}

function renderSessionsTab(state) {
  return `
    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="sw-panel" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div class="sw-head-actions">
          <select class="sw-select" id="sess-app-filter" style="width:170px">
            <option value="">全部 CLI 会话</option>
            <option value="claude-code" ${state.sessApp === 'claude-code' ? 'selected' : ''}>Claude Code</option>
            <option value="codex" ${state.sessApp === 'codex' ? 'selected' : ''}>Codex / ChatGPT</option>
            <option value="gemini-cli" ${state.sessApp === 'gemini-cli' ? 'selected' : ''}>Gemini CLI</option>
          </select>
          <input class="sw-input" id="sess-search" style="width:240px" value="${esc(state.sessQuery)}" placeholder="搜索会话标题、项目或 ID…">
        </div>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-sess-refresh">${esc(t('common.refresh'))}</button>
      </div>

      ${state.sessLoading ? '<div class="stat-card loading-placeholder" style="height:120px"></div>' : (
        state.sessions.length ? `
          <div class="sw-prompt-layout">
            <div class="sw-panel" style="display:flex;flex-direction:column;gap:8px;padding:12px;max-height:560px;overflow:auto">
              <div class="sw-section-title">发现 ${state.sessions.length} 条本地会话</div>
              ${state.sessions.map((s, idx) => `
                <button type="button" class="sw-preset-item ${state.selectedSession?.filePath === s.filePath ? 'is-active' : ''}" data-sess-idx="${idx}" style="width:100%;min-width:0;flex-shrink:0;text-align:left">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0">
                    <span class="sw-pill">${esc(s.appName)}</span>
                    <span class="sw-mono" style="font-size:10.5px;color:var(--text-tertiary);flex-shrink:0">${esc(String(s.updatedAt || '').slice(0, 10))}</span>
                  </div>
                  <strong class="sw-clamp-2" style="font-size:12.5px;margin-top:2px;overflow-wrap:anywhere;word-break:break-word">${esc(s.title)}</strong>
                  <span class="sw-mono" style="font-size:11px;color:var(--text-tertiary);display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.project || s.id)} · ${s.messageCount} 条</span>
                </button>
              `).join('')}
            </div>

            <div class="sw-panel" style="display:flex;flex-direction:column;gap:12px;min-width:0">
              ${state.selectedSession ? `
                <div class="sw-panel-head" style="margin-bottom:0">
                  <div style="min-width:0;flex:1">
                    <strong style="font-size:14px;overflow-wrap:anywhere;word-break:break-word">${esc(state.selectedSession.title)}</strong>
                    <div class="sw-mono" style="font-size:11.5px;color:var(--text-tertiary);margin-top:3px;word-break:break-all">${esc(state.selectedSession.resumeCmd)}</div>
                  </div>
                  <div class="sw-head-actions">
                    <button type="button" class="btn btn-primary btn-sm" id="btn-sess-resume-term">在终端 Resume</button>
                    <button type="button" class="btn btn-secondary btn-sm" id="btn-sess-copy">复制 Resume 命令</button>
                    <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" id="btn-sess-delete">清理此会话</button>
                  </div>
                </div>
                <div style="display:flex;flex-direction:column;gap:8px;max-height:460px;overflow:auto;padding-top:8px;border-top:1px solid var(--border-secondary)">
                  ${state.selectedMessages.map(m => `
                    <div style="padding:10px 12px;border-radius:var(--radius-sm);background:var(--bg-primary);border:1px solid var(--border-secondary)">
                      <div class="sw-mono" style="font-size:11px;font-weight:600;color:${m.role === 'user' ? 'var(--accent)' : 'var(--success)'};margin-bottom:4px">${esc(m.role)}</div>
                      <div style="font-size:12.5px;white-space:pre-wrap;word-break:break-word;line-height:1.55">${esc(m.text)}</div>
                    </div>
                  `).join('') || '<div class="sw-empty">暂无可预览的文本消息</div>'}
                </div>
              ` : '<div class="sw-empty">点击左侧任意历史会话查看对话摘要与一键 Resume 命令。</div>'}
            </div>
          </div>
        ` : '<div class="sw-empty">未扫描到 Claude Code / Codex / Gemini CLI 的本地历史会话。</div>'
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
    if (e.target.closest('#btn-act-refresh')) { loadTraffic(page, state); return }
    if (e.target.closest('#btn-sess-refresh')) { loadSessions(page, state); return }

    if (e.target.closest('#btn-act-export-csv')) {
      const header = 'time,app,provider,model,inbound,upstream,status,ttfb_ms,total_ms,input_tokens,output_tokens,cost_usd'
      const rows = state.items.map(i => [
        i.createdAt, i.appId, i.providerName || i.providerId, i.modelId,
        i.inboundProto, i.upstreamProto, i.statusCode, i.ttfbMs, i.totalMs,
        i.inputTokens, i.outputTokens, i.estimatedCostUsd,
      ].map(v => JSON.stringify(v ?? '')).join(','))
      downloadText(`clawpanel-traffic-${new Date().toISOString().slice(0, 10)}.csv`, [header, ...rows].join('\n'), 'text/csv;charset=utf-8')
      toast('已导出 CSV 流量报表', 'success')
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
      return
    }

    const sessBtn = e.target.closest('[data-sess-idx]')
    if (sessBtn) {
      const s = state.sessions[Number(sessBtn.dataset.sessIdx)]
      if (!s) return
      state.selectedSession = s
      state.selectedMessages = []
      renderBody(page, state)
      try {
        const detail = await api.switchSessionsDetail(s.filePath)
        state.selectedMessages = Array.isArray(detail?.messages) ? detail.messages : []
        renderBody(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-sess-resume-term') && state.selectedSession) {
      try {
        const res = await api.switchOpenTerminal({
          command: state.selectedSession.resumeCmd,
          cwd: state.selectedSession.project || '',
        })
        toast(`已在终端 (${res?.terminal || '默认'}) 启动恢复会话`, 'success')
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-sess-copy') && state.selectedSession) {
      await navigator.clipboard?.writeText(state.selectedSession.resumeCmd).catch(() => {})
      toast(`已复制：${state.selectedSession.resumeCmd}`, 'success')
      return
    }

    if (e.target.closest('#btn-sess-delete') && state.selectedSession) {
      const ok = await showConfirm(`确定清理本地会话文件？\n${state.selectedSession.filePath}`)
      if (!ok) return
      try {
        await api.switchSessionsDelete(state.selectedSession.filePath)
        state.selectedSession = null
        state.selectedMessages = []
        toast('会话已安全清理', 'success')
        await loadSessions(page, state)
      } catch (err) {
        toast(err?.message || String(err), 'error')
      }
    }
  })
}
