/**
 * 流量观测、消费趋势分析、AI 排障与跨工具历史会话中心（#/activity）
 *
 * 2 大核心标签页：
 * 1. 流量与消费看板（Usage Observatory）：
 *    - 时间窗切换（今日 / 近 7 天 / 近 30 天 / 全部）+ 应用/状态筛选 + USD/CNY 即时切换 + 内置模型单价表弹窗
 *    - 5 格 KPI（总请求、Token 吞吐、缓存命中率、平均延迟、估算费用）
 *    - 双模式交互纯 SVG 趋势图（请求与费用 vs Token 吞吐，悬停实时读数条）
 *    - 3 列深度拆解（按工具分布 / 按模型排行 / 按线路分布）
 *    - 即时客户端检索流水表 + 零流量智能引导卡
 * 2. 全局会话浏览与恢复（Pro Full-Height Session Explorer）：
 *    - 真实官方图标应用过滤条（仅展示有会话的应用）+ 项目目录筛选 + 排序切换 + 实时/服务端双模搜索
 *    - 全视口高度双栏布局 + 首条会话自动预选
 *    - Sticky 会话操作头（终端恢复 / 复制命令 / 导出 Markdown / 删除）+ 安全 Markdown 渲染消息流与逐条复制
 */
import { api, getActiveSwitchNode, setActiveSwitchNode } from '../lib/tauri-api.js'
import { navigate } from '../router.js'
import { toast } from '../components/toast.js'
import { showConfirm } from '../components/modal.js'
import { enhanceSwSelects } from '../components/sw-select.js'
import { openAIDrawerWithError } from '../components/ai-drawer.js'
import { enhanceModelCallError } from '../lib/model-error-diagnosis.js'
import { withButtonLoading, SW_SPINNER_SVG } from '../lib/sw-loading.js'
import { renderAppIcon, getAppBrandMeta } from '../lib/switch-app-icons.js'
import { renderMarkdown } from '../lib/markdown.js'
import { t } from '../lib/i18n.js'

const FALLBACK_SESSION_APPS = [
  { appId: 'claude-code', appName: 'Claude Code' },
  { appId: 'codex', appName: 'Codex / ChatGPT' },
  { appId: 'gemini-cli', appName: 'Gemini CLI' },
  { appId: 'openclaw', appName: 'OpenClaw' },
  { appId: 'opencode', appName: 'OpenCode' },
  { appId: 'hermes', appName: 'Hermes Agent' },
  { appId: 'pi', appName: 'Pi' },
  { appId: 'qwen-code', appName: 'Qwen Code' },
  { appId: 'kimi-code', appName: 'Kimi Code' },
]

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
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

/** 防御 CSV 公式注入并对引号按 RFC 4180 转义 */
function escapeCsvCell(val) {
  let s = String(val ?? '')
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`
  }
  return `"${s.replace(/"/g, '""')}"`
}

function resetNodeScopedState(state) {
  state.allApps = []
  state.apps = []
  state.providers = []
  state.items = []
  state.sessions = []
  state.allSessionAppCounts = []
  state.allSessionsTotal = 0
  state.selectedSession = null
  state.selectedMessages = []
  state.selectedTurns = []
  state.sessInQuery = ''
  state.sessMatchIdx = 0
  state.sessActiveTurn = 1
}

let _activeDetailClose = null
let _activePricingClose = null
let disposeSwitchUpdatedSub = null

export function cleanup() {
  _activeDetailClose?.()
  _activeDetailClose = null
  _activePricingClose?.()
  _activePricingClose = null
  disposeSwitchUpdatedSub?.()
  disposeSwitchUpdatedSub = null
}

async function copyText(text) {
  const value = String(text || '')
  if (!value) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {}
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

function shortTime(iso) {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour12: false })
  } catch {
    return String(iso).slice(11, 19)
  }
}

function formatRelativeTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso).slice(0, 10)
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const diffDays = Math.round((startOfToday - startOfDate) / 86400_000)
  const hhmm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  if (diffDays === 0) return `${t('sw.sessToday')} ${hhmm}`
  if (diffDays === 1) return `${t('sw.sessYesterday')} ${hhmm}`
  if (diffDays > 1 && diffDays <= 14) return t('sw.sessDaysAgo', { days: diffDays })
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function formatCompactTokens(num) {
  const n = Number(num || 0)
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`
  return Math.round(n).toLocaleString()
}

function formatMoney(usd, currency = 'USD', cnyRate = 7.25) {
  const raw = Number(usd || 0)
  const val = currency === 'CNY' ? raw * (Number(cnyRate) || 7.25) : raw
  const sym = currency === 'CNY' ? '¥' : '$'
  if (!Number.isFinite(val) || val === 0) return `${sym}0.00`
  if (val >= 100) return `${sym}${val.toFixed(2)}`
  if (val >= 1) return `${sym}${val.toFixed(3)}`
  return `${sym}${val.toFixed(4)}`
}

/**
 * 安全 Markdown 渲染：统一交由加固后的 renderMarkdown() 处理（支持任意语言围栏与单行围栏、
 * 全量标签转义，并在历史会话阅读器中禁用外链图片自动请求，转为安全外链文本）。
 */
function renderSafeMarkdown(text) {
  if (!text) return ''
  return renderMarkdown(String(text), { allowRemoteImages: false })
}

function resolveAppName(appId, apps = []) {
  const id = String(appId || '')
  const found = apps.find(a => a.id === id)
  if (found?.name) return found.name
  const meta = getAppBrandMeta(id)
  if (meta?.name) return meta.name
  return id || '—'
}

function rangeLabel(days) {
  const d = Number(days)
  if (d <= 1) return t('sw.actRangeToday')
  if (d <= 7) return t('sw.actRange7d')
  if (d <= 30) return t('sw.actRange30d')
  return t('sw.actRangeAll')
}

function computeSummary(state) {
  const an = state.analytics || {}
  const td = state.today || {}
  const daily = Array.isArray(an.daily) ? an.daily : []
  const s = an.summary && typeof an.summary === 'object' ? an.summary : null

  const dailyReqs = daily.reduce((acc, d) => acc + Number(d.requests || 0), 0)
  const dailyErrs = daily.reduce((acc, d) => acc + Number(d.errorCount ?? d.errors ?? 0), 0)
  const dailyIn = daily.reduce((acc, d) => acc + Number(d.inputTokens || 0), 0)
  const dailyOut = daily.reduce((acc, d) => acc + Number(d.outputTokens || 0), 0)
  const dailyCacheR = daily.reduce((acc, d) => acc + Number(d.cacheReadTokens || 0), 0)
  const dailyCacheW = daily.reduce((acc, d) => acc + Number(d.cacheWriteTokens || 0), 0)
  const dailyCost = daily.reduce((acc, d) => acc + Number(d.costUsd || 0), 0)

  const useToday = !s && !daily.length && state.days <= 1
  const requests = s?.requests ?? (useToday ? Number(td.requests || 0) : dailyReqs)
  const errorCount = s?.errorCount ?? (useToday ? Math.max(0, Number(td.requests || 0) - Number(td.successCount || 0)) : dailyErrs)
  const successCount = s?.successCount ?? Math.max(0, requests - errorCount)
  const successRate = s?.successRate ?? (requests > 0 ? (successCount / requests) * 100 : 100)
  const failoverCount = s?.failoverCount ?? Number(td.failoverCount || 0)
  const avgTtfbMs = s?.avgTtfbMs ?? Number(td.avgTtfbMs || 0)

  const itemsWithTotal = (state.items || []).filter(i => Number(i.totalMs) > 0)
  const fallbackAvgTotal = itemsWithTotal.length
    ? Math.round(itemsWithTotal.reduce((acc, i) => acc + Number(i.totalMs || 0), 0) / itemsWithTotal.length)
    : 0
  const avgTotalMs = s?.avgTotalMs ?? fallbackAvgTotal

  const inputTokens = s?.inputTokens ?? (useToday ? Number(td.inputTokens || 0) : dailyIn)
  const outputTokens = s?.outputTokens ?? (useToday ? Number(td.outputTokens || 0) : dailyOut)
  const cacheReadTokens = s?.cacheReadTokens ?? (useToday ? Number(td.cacheReadTokens || 0) : dailyCacheR)
  const cacheWriteTokens = s?.cacheWriteTokens ?? (useToday ? Number(td.cacheWriteTokens || 0) : dailyCacheW)
  const reasoningTokens = Number(s?.reasoningTokens || 0)
  const activeDays = Number(s?.activeDays ?? daily.filter(d => Number(d.requests || d.turns || 0) > 0).length)
  const cacheDenom = inputTokens + cacheReadTokens
  const cacheHitRate = s?.cacheHitRate ?? (cacheDenom > 0 ? (cacheReadTokens / cacheDenom) * 100 : 0)
  const estimatedCostUsd = s?.estimatedCostUsd ?? (useToday ? Number(td.estimatedCostUsd || 0) : dailyCost)

  return {
    requests,
    successCount,
    errorCount,
    successRate: Number(successRate || 0),
    failoverCount,
    avgTtfbMs: Math.round(Number(avgTtfbMs || 0)),
    avgTotalMs: Math.round(Number(avgTotalMs || 0)),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    activeDays,
    cacheHitRate: Number(cacheHitRate || 0),
    estimatedCostUsd: Number(estimatedCostUsd || 0),
  }
}

function getByModelRows(state) {
  const fromAn = Array.isArray(state.analytics?.byModel) ? state.analytics.byModel : []
  if (fromAn.length) return fromAn
  // Graceful client-side fallback from recent request logs if backend hasn't populated byModel yet
  const map = new Map()
  for (const item of state.items || []) {
    const id = item.modelId || '—'
    const cur = map.get(id) || {
      modelId: id,
      requests: 0,
      successCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    }
    cur.requests += 1
    if (item.statusCode >= 200 && item.statusCode < 400) cur.successCount += 1
    cur.inputTokens += Number(item.inputTokens || 0)
    cur.outputTokens += Number(item.outputTokens || 0)
    cur.cacheReadTokens += Number(item.cacheReadTokens || 0)
    cur.cacheWriteTokens += Number(item.cacheWriteTokens || 0)
    cur.costUsd += Number(item.estimatedCostUsd || 0)
    map.set(id, cur)
  }
  return Array.from(map.values()).sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests).slice(0, 8)
}

function formatReadoutHtml(dayEntry, currency, cnyRate) {
  if (!dayEntry) {
    return `<span class="sw-chart-readout-hint">${esc(t('sw.actChartHoverHint'))}</span>`
  }
  const errs = Number(dayEntry.errorCount ?? dayEntry.errors ?? 0)
  const inTok = Number(dayEntry.inputTokens || 0)
  const outTok = Number(dayEntry.outputTokens || 0)
  const cacheTok = Number(dayEntry.cacheReadTokens || 0)
  return `
    <span class="sw-chart-readout-day sw-mono">${esc(dayEntry.day)}</span>
    <span class="sw-chart-readout-sep">·</span>
    <span class="sw-mono"><strong>${Number(dayEntry.requests || 0).toLocaleString()}</strong> req</span>
    ${errs > 0 ? `<span class="sw-pill is-err sw-mono">${errs} err</span>` : ''}
    <span class="sw-chart-readout-sep">·</span>
    <span class="sw-mono">${esc(t('sw.actChartLegendInput'))} ${esc(formatCompactTokens(inTok))} / ${esc(t('sw.actChartLegendOutput'))} ${esc(formatCompactTokens(outTok))}${cacheTok ? ` / ${esc(t('sw.actChartLegendCache'))} ${esc(formatCompactTokens(cacheTok))}` : ''}</span>
    <span class="sw-chart-readout-sep">·</span>
    <span class="sw-chart-readout-cost sw-mono">${esc(formatMoney(dayEntry.costUsd, currency, cnyRate))}</span>
  `
}

/** 双模式纯 SVG 交互趋势图（请求与费用 vs Token 吞吐） */
function renderObservatoryChart(daily, mode, currency, cnyRate) {
  if (!daily.length) {
    return `<div class="sw-empty sw-empty-compact" style="margin:6px 0">${esc(t('sw.actChartEmpty'))}</div>`
  }
  const w = 780
  const h = 196
  const padLeft = 46
  const padRight = 18
  const padTop = 18
  const padBot = 28
  const plotW = w - padLeft - padRight
  const plotH = h - padTop - padBot
  const count = daily.length
  const step = plotW / Math.max(1, count)
  const barW = Math.min(30, Math.max(6, step * 0.56))
  const labelEvery = count <= 12 ? 1 : Math.ceil(count / 10)

  const gridLines = [0, 0.5, 1].map(ratio => {
    const y = padTop + plotH - ratio * plotH
    return `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${w - padRight}" y2="${y.toFixed(1)}" stroke="var(--border-secondary)" stroke-dasharray="${ratio === 0 ? '' : '3 3'}" stroke-width="1" />`
  }).join('')

  let yLabels = ''
  let seriesSvg = ''

  if (mode === 'tokens') {
    const totals = daily.map(d => Number(d.inputTokens || 0) + Number(d.outputTokens || 0) + Number(d.cacheReadTokens || 0))
    const maxTok = Math.max(1, ...totals)
    yLabels = [0, 0.5, 1].map(ratio => {
      const y = padTop + plotH - ratio * plotH
      return `<text x="${padLeft - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--text-tertiary)" class="sw-mono">${esc(formatCompactTokens(maxTok * ratio))}</text>`
    }).join('')

    seriesSvg = daily.map((d, i) => {
      const x = padLeft + i * step + (step - barW) / 2
      const inVal = Number(d.inputTokens || 0)
      const outVal = Number(d.outputTokens || 0)
      const cacheVal = Number(d.cacheReadTokens || 0)
      const hIn = (inVal / maxTok) * plotH
      const hOut = (outVal / maxTok) * plotH
      const hCache = (cacheVal / maxTok) * plotH
      const yIn = padTop + plotH - hIn
      const yOut = yIn - hOut
      const yCache = yOut - hCache
      return `
        <g class="sw-chart-col" data-chart-col="${i}">
          ${hIn > 0.5 ? `<rect x="${x.toFixed(1)}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hIn).toFixed(1)}" rx="2" fill="var(--accent)" opacity="0.88" />` : ''}
          ${hOut > 0.5 ? `<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hOut).toFixed(1)}" rx="2" fill="var(--success)" opacity="0.88" />` : ''}
          ${hCache > 0.5 ? `<rect x="${x.toFixed(1)}" y="${yCache.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hCache).toFixed(1)}" rx="2" fill="var(--warning)" opacity="0.85" />` : ''}
        </g>
      `
    }).join('')
  } else {
    const maxReq = Math.max(1, ...daily.map(d => Number(d.requests || 0)))
    const maxCost = Math.max(0.0001, ...daily.map(d => Number(d.costUsd || 0)))
    yLabels = [0, 0.5, 1].map(ratio => {
      const y = padTop + plotH - ratio * plotH
      return `<text x="${padLeft - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--text-tertiary)" class="sw-mono">${Math.round(maxReq * ratio)}</text>`
    }).join('')

    const barsSvg = daily.map((d, i) => {
      const reqs = Number(d.requests || 0)
      const errs = Number(d.errorCount ?? d.errors ?? 0)
      const bh = reqs > 0 ? Math.max(3, (reqs / maxReq) * plotH) : 0
      const x = padLeft + i * step + (step - barW) / 2
      const y = padTop + plotH - bh
      const errH = errs > 0 && reqs > 0 ? Math.min(bh, Math.max(3, (errs / reqs) * bh)) : 0
      return `
        <g class="sw-chart-col" data-chart-col="${i}">
          ${bh > 0 ? `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="3.5" fill="var(--accent)" opacity="0.78" />` : ''}
          ${errH > 0 ? `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${errH.toFixed(1)}" rx="2" fill="var(--error)" opacity="0.92" />` : ''}
        </g>
      `
    }).join('')

    const points = daily.map((d, i) => {
      const cx = padLeft + i * step + step / 2
      const cy = padTop + plotH - (Number(d.costUsd || 0) / maxCost) * (plotH * 0.88)
      return { cx, cy, cost: Number(d.costUsd || 0) }
    })
    const linePath = points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.cx.toFixed(1)} ${p.cy.toFixed(1)}`).join(' ')
    const areaPath = points.length > 1
      ? `${linePath} L ${points[points.length - 1].cx.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${points[0].cx.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
      : ''
    const dots = points.map((p, idx) =>
      `<circle cx="${p.cx.toFixed(1)}" cy="${p.cy.toFixed(1)}" r="3" fill="var(--sw-surface)" stroke="var(--warning)" stroke-width="2" data-chart-dot="${idx}" />`
    ).join('')

    seriesSvg = `
      ${areaPath ? `<path d="${areaPath}" fill="url(#swObsCostGrad)" opacity="0.28" pointer-events="none" />` : ''}
      ${barsSvg}
      ${points.length > 1 ? `<path d="${linePath}" fill="none" stroke="var(--warning)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" pointer-events="none" />` : ''}
      ${dots}
    `
  }

  const xLabels = daily.map((d, i) => {
    if (i % labelEvery !== 0 && i !== count - 1) return ''
    const cx = padLeft + i * step + step / 2
    return `<text x="${cx.toFixed(1)}" y="${h - 8}" text-anchor="middle" font-size="10" fill="var(--text-tertiary)" class="sw-mono">${esc(String(d.day || '').slice(5))}</text>`
  }).join('')

  const hitZones = daily.map((d, i) => {
    const x = padLeft + i * step
    return `<rect class="sw-chart-hit" x="${x.toFixed(1)}" y="${padTop}" width="${step.toFixed(1)}" height="${plotH}" fill="transparent" data-chart-idx="${i}" tabindex="0" aria-label="${esc(d.day)}" />`
  }).join('')

  return `
    <svg viewBox="0 0 ${w} ${h}" class="sw-obs-svg" role="img" aria-label="${esc(t('sw.actChartTitleObs'))}">
      <defs>
        <linearGradient id="swObsCostGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--warning)" stop-opacity="0.7" />
          <stop offset="100%" stop-color="var(--warning)" stop-opacity="0" />
        </linearGradient>
      </defs>
      ${gridLines}
      ${yLabels}
      ${seriesSvg}
      ${xLabels}
      ${hitZones}
    </svg>
  `
}

/** 纯 SVG 365 天活跃热力图（53 周 × 7 天） */
function renderYearHeatmapSvg(heatmap = [], currency = 'USD', cnyRate = 7.25) {
  const byDay = new Map()
  let maxTok = 0
  let maxTurns = 0
  for (const row of Array.isArray(heatmap) ? heatmap : []) {
    if (!row?.day) continue
    const tot = Number(row.totalTokens || 0)
    const turns = Number(row.turns ?? row.requests ?? 0)
    if (tot > maxTok) maxTok = tot
    if (turns > maxTurns) maxTurns = turns
    byDay.set(String(row.day), {
      day: String(row.day),
      turns,
      totalTokens: tot,
      costUsd: Number(row.costUsd || 0),
    })
  }

  const now = new Date()
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const startRaw = new Date(todayUtc.getTime() - 364 * 86400_000)
  // 对齐到周日作为每周第一行
  const padDays = startRaw.getUTCDay()
  const gridStart = new Date(startRaw.getTime() - padDays * 86400_000)
  const totalSlots = padDays + 365
  const cols = Math.ceil(totalSlots / 7)

  const cell = 11
  const gap = 3
  const step = cell + gap
  const leftPad = 24
  const topPad = 18
  const w = leftPad + cols * step + 6
  const h = topPad + 7 * step + 4

  const months = []
  let prevMonth = -1
  const cells = []
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  for (let i = 0; i < totalSlots; i++) {
    const col = Math.floor(i / 7)
    const row = i % 7
    const curDate = new Date(gridStart.getTime() + i * 86400_000)
    if (i < padDays) continue
    const dayStr = curDate.toISOString().slice(0, 10)
    if (row === 0 || i === padDays) {
      const m = curDate.getUTCMonth()
      if (m !== prevMonth) {
        prevMonth = m
        months.push(`<text x="${leftPad + col * step}" y="12" font-size="9.5" fill="var(--text-tertiary)">${MONTHS[m]}</text>`)
      }
    }
    const item = byDay.get(dayStr)
    const metric = item ? (maxTok > 0 ? item.totalTokens : item.turns) : 0
    const denom = maxTok > 0 ? maxTok : Math.max(1, maxTurns)
    let lvl = 0
    if (metric > 0) {
      const ratio = metric / denom
      if (ratio <= 0.2) lvl = 1
      else if (ratio <= 0.45) lvl = 2
      else if (ratio <= 0.72) lvl = 3
      else lvl = 4
    }
    const x = leftPad + col * step
    const y = topPad + row * step
    const label = item
      ? `${dayStr}: ${item.turns} / ${formatCompactTokens(item.totalTokens)} · ${formatMoney(item.costUsd, currency, cnyRate)}`
      : `${dayStr}: 0`
    cells.push(
      `<rect class="sw-hm-cell is-l${lvl}" x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.2" data-hm-day="${esc(dayStr)}" data-hm-turns="${item ? item.turns : 0}" data-hm-tokens="${item ? item.totalTokens : 0}" data-hm-cost="${item ? item.costUsd : 0}" tabindex="0" aria-label="${esc(label)}"><title>${esc(label)}</title></rect>`
    )
  }

  const weekdayLabels = [
    { row: 1, text: 'Mon' },
    { row: 3, text: 'Wed' },
    { row: 5, text: 'Fri' },
  ].map(wDay =>
    `<text x="${leftPad - 4}" y="${topPad + wDay.row * step + 8.5}" text-anchor="end" font-size="9" fill="var(--text-tertiary)">${wDay.text}</text>`
  ).join('')

  return `
    <svg viewBox="0 0 ${w} ${h}" class="sw-hm-svg" role="img" aria-label="${esc(t('sw.actHeatmapTitle'))}">
      ${months.join('')}
      ${weekdayLabels}
      ${cells.join('')}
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
  _activeDetailClose?.()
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

  let closed = false
  const onKeyDown = e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      close()
    }
  }
  const close = () => {
    if (closed) return
    closed = true
    if (_activeDetailClose === close) _activeDetailClose = null
    document.removeEventListener('keydown', onKeyDown)
    overlay.remove()
  }
  _activeDetailClose = close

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

/** 内置模型单价表与汇率设置弹窗 */
async function openPricingModal(page, state) {
  _activePricingClose?.()
  const old = document.getElementById('sw-pricing-modal-overlay')
  if (old) old.remove()

  const modalState = {
    loading: true,
    rules: [],
    currency: state.currency || 'USD',
    cnyRate: state.cnyRate || 7.25,
    changed: false,
  }

  const overlay = document.createElement('div')
  overlay.id = 'sw-pricing-modal-overlay'
  overlay.className = 'modal-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')

  const renderModal = () => {
    overlay.innerHTML = `
      <div class="modal sw-pricing-modal" tabindex="-1">
        <div class="modal-title" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <div>
            <div>${esc(t('sw.pricingModalTitle'))}</div>
            <div style="font-size:12px;font-weight:400;color:var(--text-secondary);margin-top:2px">${esc(t('sw.pricingDesc'))}</div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-pricing-close" aria-label="${esc(t('common.close'))}">✕</button>
        </div>

        <div class="sw-pricing-currency-bar">
          <div>
            <label class="sw-field-label" for="pm-currency">${esc(t('sw.pricingCurrencyLabel'))}</label>
            <div class="sw-tabs" role="radiogroup">
              <button type="button" class="sw-tab ${modalState.currency === 'USD' ? 'is-active' : ''}" data-pm-cur="USD">USD $</button>
              <button type="button" class="sw-tab ${modalState.currency === 'CNY' ? 'is-active' : ''}" data-pm-cur="CNY">CNY ¥</button>
            </div>
          </div>
          <div style="flex:1;min-width:150px">
            <label class="sw-field-label" for="pm-cny-rate">${esc(t('sw.pricingCnyRateLabel'))}</label>
            <input class="sw-input sw-mono" id="pm-cny-rate" type="number" step="0.01" min="0.1" value="${esc(modalState.cnyRate)}">
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-pm-save-cur" style="align-self:flex-end;height:34px">
            ${esc(t('sw.pricingSaveCurrency'))}
          </button>
        </div>

        <div class="sw-pricing-form-box">
          <div class="sw-grid-pricing">
            <div>
              <label class="sw-field-label" for="pm-pattern">${esc(t('sw.pricingPatternLabel'))}</label>
              <input class="sw-input sw-mono" id="pm-pattern" placeholder="${esc(t('sw.pricingPatternPh'))}">
            </div>
            <div>
              <label class="sw-field-label" for="pm-in">${esc(t('sw.pricingInputLabel'))}</label>
              <input class="sw-input sw-mono" id="pm-in" type="number" step="0.01" min="0" value="3">
            </div>
            <div>
              <label class="sw-field-label" for="pm-out">${esc(t('sw.pricingOutputLabel'))}</label>
              <input class="sw-input sw-mono" id="pm-out" type="number" step="0.01" min="0" value="15">
            </div>
            <div>
              <label class="sw-field-label" for="pm-cr">${esc(t('sw.pricingCacheReadLabel'))}</label>
              <input class="sw-input sw-mono" id="pm-cr" type="number" step="0.01" min="0" value="0.3">
            </div>
            <div>
              <label class="sw-field-label" for="pm-cw">${esc(t('sw.pricingCacheWriteLabel'))}</label>
              <input class="sw-input sw-mono" id="pm-cw" type="number" step="0.01" min="0" value="3.75">
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-pm-add" style="align-self:flex-end;height:34px">
              ${esc(t('sw.pricingAddBtn'))}
            </button>
          </div>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:4px">
          <span class="sw-section-title">${esc(t('sw.pricingRulesCount', { count: modalState.rules.length }))}</span>
        </div>

        <div class="sw-pricing-rules-wrap">
          ${modalState.loading ? `
            <div class="sw-empty sw-empty-compact" style="display:flex;align-items:center;justify-content:center;gap:8px">${SW_SPINNER_SVG}<span>${esc(t('common.loading'))}</span></div>
          ` : (modalState.rules.length ? `
            <table class="sw-table">
              <thead>
                <tr>
                  <th>${esc(t('sw.pricingPatternLabel'))}</th>
                  <th>${esc(t('sw.pricingInputLabel'))}</th>
                  <th>${esc(t('sw.pricingOutputLabel'))}</th>
                  <th>${esc(t('sw.pricingCacheReadLabel'))}</th>
                  <th>${esc(t('sw.pricingCacheWriteLabel'))}</th>
                  <th>${esc(t('sw.colAction'))}</th>
                </tr>
              </thead>
              <tbody>
                ${modalState.rules.map((r, idx) => `
                  <tr class="is-clickable" data-pm-fill-idx="${idx}">
                    <td class="sw-mono" style="font-weight:600">${esc(r.modelPattern)}</td>
                    <td class="sw-mono">$${Number(r.inputPerMtok || 0).toFixed(2)}</td>
                    <td class="sw-mono">$${Number(r.outputPerMtok || 0).toFixed(2)}</td>
                    <td class="sw-mono">$${Number(r.cacheReadPerMtok || 0).toFixed(2)}</td>
                    <td class="sw-mono">$${Number(r.cacheWritePerMtok || 0).toFixed(2)}</td>
                    <td>
                      <button type="button" class="btn btn-ghost btn-sm" style="color:var(--error)" data-pm-del="${esc(r.modelPattern)}">${esc(t('common.delete'))}</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          ` : `<div class="sw-empty sw-empty-compact">${esc(t('sw.pricingRuleEmpty'))}</div>`)}
        </div>
      </div>
    `
  }

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (_activePricingClose === close) _activePricingClose = null
    document.removeEventListener('keydown', onKeyDown)
    overlay.remove()
    if (modalState.changed && page.isConnected) {
      loadTraffic(page, state)
    }
  }
  _activePricingClose = close
  const onKeyDown = e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      close()
    }
  }

  document.addEventListener('keydown', onKeyDown)
  document.body.appendChild(overlay)
  renderModal()

  overlay.addEventListener('click', async e => {
    if (e.target === overlay || e.target.closest('#btn-pricing-close')) {
      close()
      return
    }
    const curBtn = e.target.closest('[data-pm-cur]')
    if (curBtn) {
      modalState.currency = curBtn.dataset.pmCur === 'CNY' ? 'CNY' : 'USD'
      renderModal()
      return
    }
    const saveCurBtn = e.target.closest('#btn-pm-save-cur')
    if (saveCurBtn) {
      const rateVal = Number(overlay.querySelector('#pm-cny-rate')?.value)
      if (!Number.isFinite(rateVal) || rateVal <= 0) {
        toast(t('sw.pricingCurrencyInvalid'), 'warning')
        return
      }
      await withButtonLoading(saveCurBtn, async () => {
        try {
          const res = await api.switchPricingSave({ currency: modalState.currency, cnyRate: rateVal })
          modalState.rules = Array.isArray(res?.rules) ? res.rules : (Array.isArray(res?.items) ? res.items : modalState.rules)
          modalState.cnyRate = rateVal
          modalState.changed = true
          state.currency = modalState.currency
          state.cnyRate = rateVal
          if (state.analytics) {
            state.analytics.currency = modalState.currency
            state.analytics.cnyRate = rateVal
          }
          toast(t('sw.pricingCurrencySaved'), 'success')
          renderBody(page, state)
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const addBtn = e.target.closest('#btn-pm-add')
    if (addBtn) {
      const pattern = (overlay.querySelector('#pm-pattern')?.value || '').trim()
      if (!pattern) {
        toast(t('sw.pricingPatternRequired'), 'warning')
        overlay.querySelector('#pm-pattern')?.focus()
        return
      }
      const payload = {
        modelPattern: pattern,
        inputPerMtok: Math.max(0, Number(overlay.querySelector('#pm-in')?.value) || 0),
        outputPerMtok: Math.max(0, Number(overlay.querySelector('#pm-out')?.value) || 0),
        cacheReadPerMtok: Math.max(0, Number(overlay.querySelector('#pm-cr')?.value) || 0),
        cacheWritePerMtok: Math.max(0, Number(overlay.querySelector('#pm-cw')?.value) || 0),
      }
      await withButtonLoading(addBtn, async () => {
        try {
          const res = await api.switchPricingSave(payload)
          modalState.rules = Array.isArray(res?.rules) ? res.rules : (Array.isArray(res?.items) ? res.items : modalState.rules)
          modalState.changed = true
          toast(t('sw.pricingSaved', { pattern }), 'success')
          renderModal()
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
      return
    }
    const delBtn = e.target.closest('[data-pm-del]')
    if (delBtn) {
      const pattern = delBtn.dataset.pmDel
      await withButtonLoading(delBtn, async () => {
        try {
          await api.switchPricingDelete(pattern)
          modalState.rules = modalState.rules.filter(r => r.modelPattern !== pattern)
          modalState.changed = true
          toast(t('sw.pricingRuleDeleted', { pattern }), 'success')
          renderModal()
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      }, { compact: true })
      return
    }
    const fillRow = e.target.closest('[data-pm-fill-idx]')
    if (fillRow) {
      const r = modalState.rules[Number(fillRow.dataset.pmFillIdx)]
      if (!r) return
      const setVal = (sel, val) => { const el = overlay.querySelector(sel); if (el) el.value = String(val ?? '') }
      setVal('#pm-pattern', r.modelPattern)
      setVal('#pm-in', r.inputPerMtok)
      setVal('#pm-out', r.outputPerMtok)
      setVal('#pm-cr', r.cacheReadPerMtok)
      setVal('#pm-cw', r.cacheWritePerMtok)
    }
  })

  try {
    const res = await api.switchPricingList()
    modalState.rules = Array.isArray(res?.rules) ? res.rules : (Array.isArray(res?.items) ? res.items : [])
    modalState.currency = res?.prefs?.currency || res?.currency || state.currency || 'USD'
    modalState.cnyRate = Number(res?.prefs?.cnyRate || res?.cnyRate || state.cnyRate || 7.25)
  } catch (err) {
    toast(err?.message || String(err), 'error')
  } finally {
    modalState.loading = false
    if (overlay.isConnected) renderModal()
  }
}

export async function render() {
  cleanup()
  const page = document.createElement('div')
  page.className = 'page sw-page'

  const state = {
    tab: 'traffic',
    lastNodeId: getActiveSwitchNode().id,
    trafficSeq: 0,
    analyticsSeq: 0,
    sessSeq: 0,
    days: 7,
    source: 'auto',
    scanLoading: false,
    chartMode: 'requests',
    currency: 'USD',
    cnyRate: 7.25,
    currencyTouched: false,
    analyticsLoading: false,
    appId: '',
    statusFilter: '',
    logQuery: '',
    apps: [],
    allApps: [],
    providers: [],
    items: [],
    today: {},
    analytics: {
      days: 7,
      resolvedSource: 'sessions',
      daily: [],
      heatmap: [],
      byApp: [],
      byProvider: [],
      byModel: [],
      byProject: [],
      rollupMeta: { sessionFiles: 0, sessionTurns: 0, routerRequests: 0 },
      currency: 'USD',
      cnyRate: 7.25,
    },
    sessApp: '',
    sessProject: '',
    sessSort: 'recent',
    sessQuery: '',
    sessions: [],
    allSessionAppCounts: [],
    allSessionsTotal: 0,
    selectedSession: null,
    selectedMessages: [],
    selectedTurns: [],
    sessViewMode: 'turns',
    sessInQuery: '',
    sessMatchIdx: 0,
    sessActiveTurn: 1,
    sessLoading: false,
    sessDetailLoading: false,
    sessDetailSeq: 0,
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

  const onSwitchUpdated = () => {
    if (!page.isConnected) return
    const curNodeId = getActiveSwitchNode().id
    if (curNodeId !== state.lastNodeId) {
      resetNodeScopedState(state)
      state.lastNodeId = curNodeId
    }
    if (state.tab === 'sessions') loadSessions(page, state)
    else loadTraffic(page, state)
  }
  window.addEventListener('clawpanel:switch-updated', onSwitchUpdated)
  disposeSwitchUpdatedSub = () => window.removeEventListener('clawpanel:switch-updated', onSwitchUpdated)
  bindEvents(page, state)
  loadTraffic(page, state)
  return page
}

async function loadTraffic(page, state) {
  const activeNode = getActiveSwitchNode()
  if (activeNode.id !== state.lastNodeId) {
    resetNodeScopedState(state)
    state.lastNodeId = activeNode.id
  }
  const reqSeq = ++state.trafficSeq
  try {
    const [res, analyticsRes, appsRes, provRes] = await Promise.all([
      api.switchTrafficQuery({
        appId: state.appId || null,
        statusFilter: state.statusFilter || null,
        limit: 120,
      }),
      api.switchUsageRollupQuery({ source: state.source, days: state.days, appId: state.appId }).catch(() => null),
      state.allApps.length ? Promise.resolve({ apps: state.allApps }) : api.switchAppsStatus().catch(() => ({ apps: [] })),
      state.providers.length ? Promise.resolve({ providers: state.providers }) : api.switchProvidersList().catch(() => ({ providers: [] })),
    ])
    if (reqSeq !== state.trafficSeq || !page.isConnected) return
    if (!state.allApps.length && Array.isArray(appsRes?.apps) && appsRes.apps.length) {
      state.allApps = appsRes.apps
      state.apps = appsRes.apps.filter(a => a.capabilities?.provider !== false)
    }
    if (!state.providers.length && Array.isArray(provRes?.providers)) {
      state.providers = provRes.providers
    }
    state.items = Array.isArray(res?.items) ? res.items : []
    state.today = res?.today || {}
    if (analyticsRes) {
      state.analytics = analyticsRes
      if (!state.currencyTouched && analyticsRes.currency) state.currency = analyticsRes.currency
      if (analyticsRes.cnyRate) state.cnyRate = Number(analyticsRes.cnyRate) || 7.25
    }
    renderBody(page, state)
  } catch (err) {
    if (reqSeq !== state.trafficSeq || !page.isConnected) return
    const root = page.querySelector('#sw-act-root')
    const curNode = getActiveSwitchNode()
    if (root) {
      root.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          ${renderRemoteNodeBar(curNode)}
          <div class="sw-empty">
            <div>${esc(curNode.id !== 'local'
              ? t('sw.remoteNodeLoadFailed', { error: err?.message || String(err) })
              : (err?.message || String(err)))}</div>
            ${curNode.id !== 'local' ? `<div style="margin-top:12px"><button type="button" class="btn btn-primary btn-sm" id="btn-node-back-local">${esc(t('sw.backToLocal'))}</button></div>` : ''}
          </div>
        </div>
      `
    }
  }
}

async function loadAnalyticsRange(page, state, days) {
  const reqSeq = ++state.analyticsSeq
  state.days = days
  state.analyticsLoading = true
  renderBody(page, state)
  try {
    const analyticsRes = await api.switchUsageRollupQuery({ source: state.source, days, appId: state.appId })
    if (reqSeq !== state.analyticsSeq || !page.isConnected) return
    if (analyticsRes && state.days === days) {
      state.analytics = analyticsRes
      if (!state.currencyTouched && analyticsRes.currency) state.currency = analyticsRes.currency
      if (analyticsRes.cnyRate) state.cnyRate = Number(analyticsRes.cnyRate) || 7.25
    }
  } catch (err) {
    if (reqSeq !== state.analyticsSeq || !page.isConnected) return
    toast(err?.message || String(err), 'error')
  } finally {
    if (reqSeq === state.analyticsSeq && page.isConnected && state.days === days) {
      state.analyticsLoading = false
      renderBody(page, state)
    }
  }
}

function getFilteredSessions(state) {
  const q = (state.sessQuery || '').trim().toLowerCase()
  let list = state.sessions.slice()
  if (state.sessApp) {
    list = list.filter(s => s.appId === state.sessApp)
  }
  if (state.sessProject) {
    list = list.filter(s => (s.project || '') === state.sessProject)
  }
  if (q) {
    list = list.filter(s =>
      `${s.title || ''} ${s.project || ''} ${s.cwd || ''} ${s.appName || ''} ${s.resumeCmd || ''} ${s.id || ''}`
        .toLowerCase()
        .includes(q)
    )
  }
  if (state.sessSort === 'messages') {
    list.sort((a, b) => (Number(b.messageCount || 0) - Number(a.messageCount || 0)) || ((b.updatedMs || 0) - (a.updatedMs || 0)))
  } else {
    list.sort((a, b) => {
      const am = Number(a.updatedMs) || Date.parse(a.updatedAt || '') || 0
      const bm = Number(b.updatedMs) || Date.parse(b.updatedAt || '') || 0
      return bm - am
    })
  }
  return list
}

async function selectSessionAndLoad(page, state, session) {
  if (!session) {
    state.selectedSession = null
    state.selectedMessages = []
    state.selectedTurns = []
    state.sessInQuery = ''
    state.sessMatchIdx = 0
    state.sessActiveTurn = 1
    state.sessDetailLoading = false
    renderBody(page, state)
    return
  }
  const reqSeq = ++state.sessDetailSeq
  state.selectedSession = session
  state.selectedMessages = []
  state.selectedTurns = []
  state.sessMatchIdx = 0
  state.sessActiveTurn = 1
  state.sessDetailLoading = true
  renderBody(page, state)
  try {
    const detail = await api.switchSessionsDetail(session.filePath)
    if (!page.isConnected) return
    if (reqSeq === state.sessDetailSeq && state.selectedSession?.filePath === session.filePath) {
      state.selectedMessages = Array.isArray(detail?.messages) ? detail.messages : []
      state.selectedTurns = Array.isArray(detail?.turns) ? detail.turns : []
    }
  } catch (err) {
    if (reqSeq === state.sessDetailSeq && page.isConnected) {
      toast(err?.message || String(err), 'error')
    }
  } finally {
    if (reqSeq === state.sessDetailSeq && page.isConnected) {
      state.sessDetailLoading = false
      renderBody(page, state)
    }
  }
}

async function loadSessions(page, state) {
  const activeNode = getActiveSwitchNode()
  if (activeNode.id !== state.lastNodeId) {
    resetNodeScopedState(state)
    state.lastNodeId = activeNode.id
  }
  const reqSeq = ++state.sessSeq
  const capturedApp = state.sessApp
  const capturedQuery = state.sessQuery
  state.sessLoading = true
  renderBody(page, state)
  try {
    const res = await api.switchSessionsList({
      appId: capturedApp || null,
      query: capturedQuery || null,
      limit: 120,
    })
    if (reqSeq !== state.sessSeq || !page.isConnected) return
    const list = Array.isArray(res?.sessions) ? res.sessions : []
    state.sessions = list

    // 仅当发起请求时无过滤条件才刷新全量工具计数，避免快速筛选时互相污染
    if (!capturedApp && !capturedQuery) {
      const counts = new Map()
      for (const s of list) {
        const cur = counts.get(s.appId) || { appId: s.appId, appName: s.appName || resolveAppName(s.appId, state.allApps), count: 0 }
        cur.count += 1
        counts.set(s.appId, cur)
      }
      state.allSessionAppCounts = Array.from(counts.values()).sort((a, b) => b.count - a.count)
      state.allSessionsTotal = list.length
    }
  } catch (err) {
    if (reqSeq !== state.sessSeq || !page.isConnected) return
    toast(err?.message || String(err), 'error')
  } finally {
    if (reqSeq !== state.sessSeq || !page.isConnected) return
    state.sessLoading = false
    const visible = getFilteredSessions(state)
    const stillVisible = state.selectedSession && visible.some(s => s.filePath === state.selectedSession.filePath)
    if (!stillVisible && visible.length) {
      await selectSessionAndLoad(page, state, visible[0])
    } else {
      if (!visible.length) {
        state.selectedSession = null
        state.selectedMessages = []
      }
      renderBody(page, state)
    }
  }
}

function getFilteredTrafficItems(items, apps, logQuery) {
  const q = (logQuery || '').trim().toLowerCase()
  if (!q) return items
  return items.filter(i =>
    `${i.appId || ''} ${resolveAppName(i.appId, apps)} ${i.providerName || ''} ${i.providerId || ''} ${i.modelId || ''} ${i.errorCode || ''} ${i.errorSummary || ''}`
      .toLowerCase()
      .includes(q)
  )
}

function renderTrafficRowsHtml(items, apps, cur, rate, logQuery) {
  const filtered = getFilteredTrafficItems(items, apps, logQuery)

  if (!filtered.length) {
    return `
      <tr>
        <td colspan="9" style="text-align:center;padding:24px;color:var(--text-tertiary)">
          ${esc(t('sw.actLogFilteredEmpty', { query: logQuery }))}
        </td>
      </tr>
    `
  }

  return filtered.map(item => {
    const idx = items.indexOf(item)
    const failed = item.statusCode >= 400 || item.statusCode === 0
    const itemTokens = (item.inputTokens || 0) + (item.outputTokens || 0)
    const itemCache = (item.cacheReadTokens || 0) + (item.cacheWriteTokens || 0)
    const appName = resolveAppName(item.appId, apps)
    return `
      <tr class="is-clickable" data-log-detail-idx="${idx}">
        <td class="sw-mono">${esc(shortTime(item.createdAt))}</td>
        <td>
          <div class="sw-obs-app-cell">
            ${renderAppIcon(item.appId, '', 18)}
            <span>${esc(appName)}</span>
          </div>
        </td>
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
        <td class="sw-mono">${item.ttfbMs || 0}ms / ${item.totalMs || 0}ms</td>
        <td class="sw-mono" title="${itemCache ? `Cache R:${item.cacheReadTokens || 0} W:${item.cacheWriteTokens || 0}` : ''}">
          ${esc(formatCompactTokens(itemTokens))}${itemCache ? ` (+${esc(formatCompactTokens(itemCache))}c)` : ''} · ${esc(formatMoney(item.estimatedCostUsd, cur, rate))}
        </td>
        <td>
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            <button type="button" class="btn btn-ghost btn-sm" data-log-detail-idx="${idx}">${esc(t('sw.actDetailBtn'))}</button>
            ${failed ? `<button type="button" class="btn btn-secondary btn-sm" data-diagnose-idx="${idx}">${esc(t('sw.aiDiagnose'))}</button>` : ''}
          </div>
        </td>
      </tr>
    `
  }).join('')
}

function formatHeatmapReadout(dayStr, turns, tokens, costUsd, cur, rate) {
  if (!dayStr) return esc(t('sw.actHeatmapHoverHint'))
  return esc(t('sw.actHeatmapCellReadout', {
    day: dayStr,
    turns: Number(turns || 0).toLocaleString(),
    tokens: formatCompactTokens(tokens),
    cost: formatMoney(costUsd, cur, rate),
  }))
}

function renderTurnCardHtml(turn, idx) {
  const u = turn.usage || {}
  const turnTokens = Number(u.inputTokens || 0) + Number(u.outputTokens || 0) + Number(u.cacheReadTokens || 0) + Number(u.reasoningTokens || 0)
  const thinking = Array.isArray(turn.thinking) ? turn.thinking.filter(Boolean) : []
  const tools = Array.isArray(turn.toolCalls) ? turn.toolCalls : []
  const touched = Array.isArray(turn.touchedFiles) ? turn.touchedFiles.filter(Boolean) : []
  const failCount = Number(turn.failedCount || 0)
  return `
    <article class="sw-turn-card" id="sw-turn-${turn.index}">
      <header class="sw-turn-head">
        <div class="sw-turn-head-left">
          <span class="sw-msg-role is-user">${esc(t('sw.sessTurnLabel', { index: turn.index }))}</span>
          ${turn.timestamp ? `<span class="sw-msg-ts sw-mono">${esc(shortTime(turn.timestamp))}</span>` : ''}
          ${turnTokens > 0 ? `<span class="sw-pill sw-mono">${esc(formatCompactTokens(turnTokens))} tok</span>` : ''}
          ${failCount > 0 ? `<span class="sw-pill is-err sw-mono">${esc(t('sw.sessTurnFailBadge', { count: failCount }))}</span>` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-copy-turn-idx="${idx}">${esc(t('sw.sessCopyTurn'))}</button>
      </header>
      ${turn.userText ? `
        <div class="sw-turn-user">
          <div class="sw-msg-markdown">${renderSafeMarkdown(turn.userText)}</div>
        </div>
      ` : ''}
      ${thinking.length ? `
        <details class="sw-turn-details">
          <summary>
            <span>${esc(t('sw.sessTurnThinking', { count: thinking.length }))}</span>
            <span class="sw-mono" style="font-size:11px;opacity:0.75">${esc(formatCompactTokens(thinking.join('\n').length))} chars</span>
          </summary>
          <div class="sw-turn-details-body">
            <pre class="sw-turn-thinking-pre">${esc(thinking.join('\n\n---\n\n'))}</pre>
          </div>
        </details>
      ` : ''}
      ${tools.length ? `
        <details class="sw-turn-details" ${failCount > 0 ? 'open' : ''}>
          <summary>
            <span>${esc(t('sw.sessTurnTools', { count: tools.length }))}</span>
            ${failCount > 0 ? `<span class="sw-pill is-err sw-mono">${esc(t('sw.sessTurnFailBadge', { count: failCount }))}</span>` : ''}
          </summary>
          <div class="sw-turn-details-body">
            ${tools.map(tc => `
              <div class="sw-turn-tool-row ${tc.ok === false ? 'is-fail' : ''}">
                <div class="sw-turn-tool-top">
                  <span class="sw-pill ${tc.ok === false ? 'is-err' : 'is-ok'} sw-mono">${tc.ok === false ? '✗' : '✓'}</span>
                  <span class="sw-mono" style="font-weight:650">${esc(tc.name || 'tool')}</span>
                  ${tc.target ? `<span class="sw-turn-tool-target sw-mono" title="${esc(tc.target)}">${esc(tc.target)}</span>` : ''}
                </div>
                ${tc.summary ? `<div class="sw-turn-tool-sum sw-mono">${esc(tc.summary)}</div>` : ''}
              </div>
            `).join('')}
          </div>
        </details>
      ` : ''}
      ${touched.length ? `
        <div class="sw-turn-touched">
          <span>${esc(t('sw.sessTurnTouched'))}</span>
          ${touched.map(f => `<button type="button" class="sw-turn-file-chip sw-mono" data-copy-file="${esc(f)}" title="${esc(f)}">${esc(f)}</button>`).join('')}
        </div>
      ` : ''}
      ${turn.assistantText ? `<div class="sw-msg-markdown">${renderSafeMarkdown(turn.assistantText)}</div>` : ''}
    </article>
  `
}

/** 纯 DOM TreeWalker 安全高亮会内关键词，避免破坏 Markdown HTML 结构 */
function applySessionSearchHighlight(page, state, scrollToActive = false) {
  const container = page.querySelector('#sess-reader-stream')
  const countEl = page.querySelector('#sess-find-count')
  if (!container) return

  // 先清除旧高亮并还原文本节点
  const oldMarks = container.querySelectorAll('mark.sw-find-mark')
  oldMarks.forEach(m => {
    const parent = m.parentNode
    if (!parent) return
    parent.replaceChild(document.createTextNode(m.textContent || ''), m)
    parent.normalize()
  })

  const rawQ = (state.sessInQuery || '').trim()
  if (!rawQ) {
    if (countEl) countEl.textContent = '0 / 0'
    return
  }

  const needle = rawQ.toLowerCase()
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const nodes = []
  let curNode
  while ((curNode = walker.nextNode())) {
    if (!curNode.nodeValue || curNode.nodeValue.toLowerCase().indexOf(needle) < 0) continue
    if (curNode.parentElement?.closest('button, summary .sw-pill')) continue
    nodes.push(curNode)
  }

  const createdMarks = []
  for (const textNode of nodes) {
    const val = textNode.nodeValue
    const low = val.toLowerCase()
    const frag = document.createDocumentFragment()
    let cursor = 0
    let matchCount = 0
    while (matchCount < 50) {
      const idx = low.indexOf(needle, cursor)
      if (idx < 0) break
      if (idx > cursor) frag.appendChild(document.createTextNode(val.slice(cursor, idx)))
      const mark = document.createElement('mark')
      mark.className = 'sw-find-mark'
      mark.textContent = val.slice(idx, idx + needle.length)
      frag.appendChild(mark)
      createdMarks.push(mark)
      cursor = idx + needle.length
      matchCount++
    }
    if (cursor < val.length) frag.appendChild(document.createTextNode(val.slice(cursor)))
    textNode.parentNode?.replaceChild(frag, textNode)
  }

  const total = createdMarks.length
  if (!total) {
    state.sessMatchIdx = 0
    if (countEl) countEl.textContent = '0 / 0'
    return
  }

  if (state.sessMatchIdx < 0) state.sessMatchIdx = total - 1
  if (state.sessMatchIdx >= total) state.sessMatchIdx = 0
  const active = createdMarks[state.sessMatchIdx]
  if (active) {
    active.classList.add('is-current')
    let p = active.parentElement
    while (p && p !== container) {
      if (p.tagName === 'DETAILS') p.open = true
      p = p.parentElement
    }
    if (scrollToActive) {
      active.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }
  if (countEl) countEl.textContent = `${state.sessMatchIdx + 1} / ${total}`
}

function renderTrafficTab(state) {
  const an = state.analytics || {}
  const resolvedSource = an.resolvedSource === 'router'
    ? 'router'
    : (an.resolvedSource === 'sessions'
        ? 'sessions'
        : (state.source === 'router' ? 'router' : 'sessions'))
  const cur = state.currency || an.currency || 'USD'
  const rate = state.cnyRate || an.cnyRate || 7.25
  const sum = computeSummary(state)
  const totalTokens = sum.inputTokens + sum.outputTokens
  const daily = Array.isArray(an.daily) ? an.daily : []
  const heatmap = Array.isArray(an.heatmap) ? an.heatmap : []
  const byApp = Array.isArray(an.byApp) ? an.byApp : []
  const byProvider = Array.isArray(an.byProvider) ? an.byProvider : []
  const byProject = Array.isArray(an.byProject) ? an.byProject : []
  const byModel = getByModelRows(state)
  const meta = an.rollupMeta || { sessionFiles: 0, sessionTurns: 0, routerRequests: 0 }

  const maxAppReqs = Math.max(1, ...byApp.map(a => Number(a.requests ?? a.turns ?? 0)))
  const maxModelTok = Math.max(1, ...byModel.map(m => Number(m.inputTokens || 0) + Number(m.outputTokens || 0) || Number(m.requests || 0)))
  const maxProvReqs = Math.max(1, ...byProvider.map(p => Number(p.requests || 0)))
  const maxProjCost = Math.max(0.0001, ...byProject.map(p => Number(p.costUsd || 0)))
  const maxProjTok = Math.max(1, ...byProject.map(p => Number(p.tokens || 0)))

  const directInstalledApps = state.apps.filter(a => Boolean(a.installed) && a.liveMode !== 'router' && a.liveMode !== 'aggregate')

  const ranges = [
    { days: 1, label: t('sw.actRangeToday') },
    { days: 7, label: t('sw.actRange7d') },
    { days: 30, label: t('sw.actRange30d') },
    { days: 3650, label: t('sw.actRangeAll') },
  ]

  return `
    <div class="sw-obs-wrap">
      <!-- 数据口径切换与离线扫描控制栏（两个来源独立展示，不叠加重复） -->
      <div class="sw-obs-source-bar">
        <div class="sw-obs-source-left">
          <div class="sw-tabs" role="tablist">
            <button type="button" class="sw-tab ${resolvedSource === 'sessions' ? 'is-active' : ''}" data-act-source="sessions">
              ${esc(t('sw.actSourceSessions'))}
            </button>
            <button type="button" class="sw-tab ${resolvedSource === 'router' ? 'is-active' : ''}" data-act-source="router">
              ${esc(t('sw.actSourceRouter'))}
            </button>
          </div>
          <span class="sw-obs-source-notice sw-mono">
            ${esc(t('sw.actSourceNotice', {
              files: Number(meta.sessionFiles || 0),
              turns: Number(meta.sessionTurns || 0),
              reqs: Number(meta.routerRequests || 0),
            }))}
          </span>
        </div>
        <button type="button" class="btn btn-secondary btn-sm ${state.scanLoading ? 'is-loading' : ''}" id="btn-act-scan-usage" ${state.scanLoading ? 'disabled' : ''}>
          ${state.scanLoading ? `${SW_SPINNER_SVG} ` : ''}${esc(t('sw.actScanUsageBtn'))}
        </button>
      </div>

      <!-- 顶部控制条：时间窗 + 筛选 + 货币切换 / 单价表 / 导出 / 刷新 -->
      <div class="sw-obs-toolbar">
        <div class="sw-obs-toolbar-left">
          <div class="sw-tabs sw-range-tabs" role="tablist">
            ${ranges.map(r => `
              <button type="button" class="sw-tab ${state.days === r.days ? 'is-active' : ''}" data-act-days="${r.days}" ${state.analyticsLoading ? 'disabled' : ''}>
                ${state.analyticsLoading && state.days === r.days ? `${SW_SPINNER_SVG} ` : ''}${esc(r.label)}
              </button>
            `).join('')}
          </div>
          <select class="sw-select" id="act-app" style="width:155px">
            <option value="">${esc(t('sw.filterAllApps'))}</option>
            ${state.apps.map(a => `<option value="${esc(a.id)}" data-icon-app="${esc(a.id)}" ${state.appId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
          </select>
          <select class="sw-select" id="act-status" style="width:124px">
            <option value="">${esc(t('sw.filterAllStatus'))}</option>
            <option value="ok" ${state.statusFilter === 'ok' ? 'selected' : ''}>${esc(t('sw.filterOk'))}</option>
            <option value="error" ${state.statusFilter === 'error' ? 'selected' : ''}>${esc(t('sw.filterError'))}</option>
            <option value="failover" ${state.statusFilter === 'failover' ? 'selected' : ''}>${esc(t('sw.filterFailover'))}</option>
          </select>
        </div>
        <div class="sw-obs-toolbar-right">
          <button type="button" class="sw-currency-pill" id="btn-act-currency" title="${esc(t('sw.pricingCurrencyLabel'))}">
            <span class="${cur === 'USD' ? 'is-active' : ''}">USD $</span>
            <span class="sw-currency-sep">/</span>
            <span class="${cur === 'CNY' ? 'is-active' : ''}">CNY ¥</span>
          </button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-pricing">${esc(t('sw.actPricingBtn'))}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-export-csv">${esc(t('sw.actExportCsv'))}</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-act-refresh">${esc(t('common.refresh'))}</button>
        </div>
      </div>

      <!-- 5 格核心 KPI 条 -->
      <div class="sw-kpi-grid-5">
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(resolvedSource === 'sessions' ? t('sw.kpiTotalTurns') : t('sw.kpiTotalRequests'))}</div>
          <div class="sw-kpi-value sw-mono">${sum.requests.toLocaleString()}</div>
          <div class="sw-kpi-sub">${esc(resolvedSource === 'sessions'
            ? t('sw.kpiTurnsSub', { days: sum.activeDays, files: Number(meta.sessionFiles || 0) })
            : t('sw.kpiReqSub', { rate: sum.successRate.toFixed(1), failovers: sum.failoverCount }))}</div>
        </div>
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(t('sw.kpiTotalTokens'))}</div>
          <div class="sw-kpi-value sw-mono">${esc(formatCompactTokens(totalTokens))}</div>
          <div class="sw-kpi-sub sw-mono">${esc(t('sw.kpiTokenIoSub', { input: formatCompactTokens(sum.inputTokens), output: formatCompactTokens(sum.outputTokens) }))}</div>
        </div>
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(t('sw.kpiCacheHitRate'))}</div>
          <div class="sw-kpi-value sw-mono">${sum.cacheHitRate.toFixed(1)}%</div>
          <div class="sw-kpi-sub sw-mono">${esc(t('sw.kpiCacheSub', { read: formatCompactTokens(sum.cacheReadTokens), write: formatCompactTokens(sum.cacheWriteTokens) }))}</div>
        </div>
        <div class="sw-kpi-card">
          <div class="sw-kpi-label">${esc(resolvedSource === 'sessions' ? t('sw.kpiActiveDays') : t('sw.kpiAvgLatency'))}</div>
          <div class="sw-kpi-value sw-mono">${resolvedSource === 'sessions' ? `${sum.activeDays}d` : `${sum.avgTtfbMs} ms`}</div>
          <div class="sw-kpi-sub sw-mono">${esc(resolvedSource === 'sessions'
            ? t('sw.kpiReasoningSub', { reasoning: formatCompactTokens(sum.reasoningTokens) })
            : t('sw.kpiTotalLatencySub', { total: sum.avgTotalMs }))}</div>
        </div>
        <div class="sw-kpi-card sw-kpi-card-accent">
          <div class="sw-kpi-label">${esc(t('sw.kpiEstCost'))} (${esc(cur)})</div>
          <div class="sw-kpi-value sw-mono">${esc(formatMoney(sum.estimatedCostUsd, cur, rate))}</div>
          <div class="sw-kpi-sub">${esc(t('sw.kpiWindowSub', { window: rangeLabel(state.days) }))}</div>
        </div>
      </div>

      <!-- 双模式交互趋势图面板 -->
      <div class="sw-panel sw-obs-chart-panel">
        <div class="sw-panel-head" style="margin-bottom:10px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="sw-panel-title">${esc(t('sw.actChartTitleObs'))}</span>
            <span class="sw-pill sw-mono">${esc(t('sw.actChartMeta', { apps: byApp.length, providers: resolvedSource === 'sessions' ? byProject.length : byProvider.length }))}</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <div class="sw-chart-legend">
              ${state.chartMode === 'tokens' ? `
                <span><i style="background:var(--accent)"></i>${esc(t('sw.actChartLegendInput'))}</span>
                <span><i style="background:var(--success)"></i>${esc(t('sw.actChartLegendOutput'))}</span>
                <span><i style="background:var(--warning)"></i>${esc(t('sw.actChartLegendCache'))}</span>
              ` : `
                <span><i style="background:var(--accent)"></i>${esc(resolvedSource === 'sessions' ? t('sw.kpiTotalTurns') : t('sw.kpiTotalRequests'))}</span>
                <span><i style="background:var(--warning)"></i>${esc(t('sw.actChartLegendCost'))}</span>
                ${resolvedSource === 'router' ? `<span><i style="background:var(--error)"></i>${esc(t('sw.actChartLegendErrors'))}</span>` : ''}
              `}
            </div>
            <div class="sw-tabs" role="tablist">
              <button type="button" class="sw-tab ${state.chartMode === 'requests' ? 'is-active' : ''}" data-chart-mode="requests">${esc(t('sw.actChartModeReq'))}</button>
              <button type="button" class="sw-tab ${state.chartMode === 'tokens' ? 'is-active' : ''}" data-chart-mode="tokens">${esc(t('sw.actChartModeTok'))}</button>
            </div>
          </div>
        </div>

        <div class="sw-chart-readout" id="obs-chart-readout">
          ${formatReadoutHtml(daily.length ? daily[daily.length - 1] : null, cur, rate)}
        </div>

        <div class="sw-obs-chart-box ${state.analyticsLoading ? 'is-loading-dim' : ''}">
          ${renderObservatoryChart(daily, state.chartMode, cur, rate)}
        </div>
      </div>

      <!-- 365 天活跃热力图（纯 SVG） -->
      <div class="sw-panel sw-hm-panel">
        <div class="sw-hm-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="sw-panel-title">${esc(t('sw.actHeatmapTitle'))}</span>
            <span class="sw-pill sw-mono">${heatmap.length}d</span>
          </div>
          <div class="sw-hm-legend">
            <span>${esc(t('sw.actHeatmapLess'))}</span>
            <i class="sw-hm-legend-swatch is-l0"></i>
            <i class="sw-hm-legend-swatch is-l1"></i>
            <i class="sw-hm-legend-swatch is-l2"></i>
            <i class="sw-hm-legend-swatch is-l3"></i>
            <i class="sw-hm-legend-swatch is-l4"></i>
            <span>${esc(t('sw.actHeatmapMore'))}</span>
          </div>
        </div>
        <div class="sw-chart-readout sw-mono" id="obs-hm-readout">
          ${esc(t('sw.actHeatmapHoverHint'))}
        </div>
        <div class="sw-hm-scroll">
          ${renderYearHeatmapSvg(heatmap, cur, rate)}
        </div>
      </div>

      <!-- 3 列拆解卡片（按工具 / 按模型 / 按项目或按线路） -->
      <div class="sw-breakdown-grid">
        <div class="sw-panel sw-breakdown-card">
          <div class="sw-breakdown-head">
            <span class="sw-panel-title">${esc(t('sw.actBreakApp'))}</span>
            <span class="sw-pill sw-mono">${byApp.length}</span>
          </div>
          ${byApp.length ? `
            <div class="sw-breakdown-list">
              ${byApp.slice(0, 6).map(a => {
                const reqVal = Number(a.requests ?? a.turns ?? 0)
                const pct = Math.max(4, Math.round((reqVal / maxAppReqs) * 100))
                return `
                  <div class="sw-breakdown-row">
                    <div class="sw-breakdown-row-top">
                      <div class="sw-breakdown-label">
                        ${renderAppIcon(a.appId, '', 18)}
                        <span class="sw-breakdown-name">${esc(resolveAppName(a.appId, state.allApps))}</span>
                      </div>
                      <div class="sw-breakdown-val sw-mono">
                        <span>${reqVal.toLocaleString()}</span>
                        <span class="sw-breakdown-cost">${esc(formatMoney(a.costUsd, cur, rate))}</span>
                      </div>
                    </div>
                    <div class="sw-breakdown-track"><div class="sw-breakdown-bar" style="width:${pct}%"></div></div>
                  </div>
                `
              }).join('')}
            </div>
          ` : `<div class="sw-empty sw-empty-compact">${esc(t('sw.actBreakEmpty'))}</div>`}
        </div>

        <div class="sw-panel sw-breakdown-card">
          <div class="sw-breakdown-head">
            <span class="sw-panel-title">${esc(t('sw.actBreakModel'))}</span>
            <span class="sw-pill sw-mono">${byModel.length}</span>
          </div>
          ${byModel.length ? `
            <div class="sw-breakdown-list">
              ${byModel.slice(0, 6).map(m => {
                const mTok = Number(m.inputTokens || 0) + Number(m.outputTokens || 0)
                const basis = mTok > 0 ? mTok : Number(m.requests || 0)
                const pct = Math.max(4, Math.round((basis / maxModelTok) * 100))
                return `
                  <div class="sw-breakdown-row">
                    <div class="sw-breakdown-row-top">
                      <div class="sw-breakdown-label">
                        <span class="sw-breakdown-name sw-mono" title="${esc(m.modelId)}">${esc(m.modelId || '—')}</span>
                      </div>
                      <div class="sw-breakdown-val sw-mono">
                        <span>${mTok ? esc(formatCompactTokens(mTok)) : `${m.requests}r`}</span>
                        <span class="sw-breakdown-cost">${esc(formatMoney(m.costUsd, cur, rate))}</span>
                      </div>
                    </div>
                    <div class="sw-breakdown-track"><div class="sw-breakdown-bar is-model" style="width:${pct}%"></div></div>
                  </div>
                `
              }).join('')}
            </div>
          ` : `<div class="sw-empty sw-empty-compact">${esc(t('sw.actBreakEmpty'))}</div>`}
        </div>

        ${resolvedSource === 'sessions' ? `
          <div class="sw-panel sw-breakdown-card">
            <div class="sw-breakdown-head">
              <span class="sw-panel-title">${esc(t('sw.actBreakProject'))}</span>
              <span class="sw-pill sw-mono">${byProject.length}</span>
            </div>
            ${byProject.length ? `
              <div class="sw-breakdown-list">
                ${byProject.slice(0, 6).map(p => {
                  const pct = Number(p.costUsd || 0) > 0
                    ? Math.max(4, Math.round((Number(p.costUsd || 0) / maxProjCost) * 100))
                    : Math.max(4, Math.round((Number(p.tokens || 0) / maxProjTok) * 100))
                  return `
                    <div class="sw-breakdown-row">
                      <div class="sw-breakdown-row-top">
                        <div class="sw-breakdown-label">
                          <span class="sw-breakdown-name sw-mono" title="${esc(p.project)}">${esc(p.project || '—')}</span>
                        </div>
                        <div class="sw-breakdown-val sw-mono">
                          <span>${p.tokens ? esc(formatCompactTokens(p.tokens)) : `${p.turns}t`}</span>
                          <span class="sw-breakdown-cost">${esc(formatMoney(p.costUsd, cur, rate))}</span>
                        </div>
                      </div>
                      <div class="sw-breakdown-track"><div class="sw-breakdown-bar is-project" style="width:${pct}%"></div></div>
                    </div>
                  `
                }).join('')}
              </div>
            ` : `<div class="sw-empty sw-empty-compact">${esc(t('sw.actBreakEmpty'))}</div>`}
          </div>
        ` : `
          <div class="sw-panel sw-breakdown-card">
            <div class="sw-breakdown-head">
              <span class="sw-panel-title">${esc(t('sw.actBreakProvider'))}</span>
              <span class="sw-pill sw-mono">${byProvider.length}</span>
            </div>
            ${byProvider.length ? `
              <div class="sw-breakdown-list">
                ${byProvider.slice(0, 6).map(p => {
                  const reqs = Number(p.requests || 0)
                  const pct = Math.max(4, Math.round((reqs / maxProvReqs) * 100))
                  const hasSuccess = p.successCount !== undefined && reqs > 0
                  const ratePct = hasSuccess ? Math.round((Number(p.successCount) / reqs) * 1000) / 10 : null
                  const ttfb = Number(p.avgTtfbMs || 0)
                  return `
                    <div class="sw-breakdown-row">
                      <div class="sw-breakdown-row-top">
                        <div class="sw-breakdown-label">
                          <span class="sw-breakdown-name" title="${esc(p.providerName || p.providerId)}">${esc(p.providerName || p.providerId || '—')}</span>
                          ${ratePct !== null ? `<span class="sw-pill ${ratePct >= 95 ? 'is-ok' : (ratePct >= 80 ? 'is-warn' : 'is-err')} sw-mono" style="padding:0 5px;font-size:10px">${ratePct}%</span>` : ''}
                        </div>
                        <div class="sw-breakdown-val sw-mono">
                          <span>${ttfb ? `${Math.round(ttfb)}ms` : `${reqs}r`}</span>
                          <span class="sw-breakdown-cost">${esc(formatMoney(p.costUsd, cur, rate))}</span>
                        </div>
                      </div>
                      <div class="sw-breakdown-track"><div class="sw-breakdown-bar is-provider" style="width:${pct}%"></div></div>
                    </div>
                  `
                }).join('')}
              </div>
            ` : `<div class="sw-empty sw-empty-compact">${esc(t('sw.actBreakEmpty'))}</div>`}
          </div>
        `}
      </div>

      <!-- 请求流水表 或 智能零流量引导卡 -->
      ${state.items.length ? `
        <div class="sw-panel" style="padding:0;overflow:hidden">
          <div class="sw-obs-log-head">
            <div style="display:flex;align-items:center;gap:8px">
              <span class="sw-panel-title">${esc(t('sw.actLogTitle'))}</span>
              <span class="sw-pill sw-mono">${state.items.length}</span>
            </div>
            <div class="sw-search-wrap" style="width:280px">
              <span class="sw-search-icon" aria-hidden="true">
                <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="9" r="6"/><path d="M13.5 13.5L17 17" stroke-linecap="round"/></svg>
              </span>
              <input class="sw-input" id="act-log-search" value="${esc(state.logQuery)}" placeholder="${esc(t('sw.actLogSearchPh'))}">
            </div>
          </div>
          <div style="overflow-x:auto">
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
              <tbody id="act-log-tbody">
                ${renderTrafficRowsHtml(state.items, state.allApps, cur, rate, state.logQuery)}
              </tbody>
            </table>
          </div>
        </div>
      ` : `
        <div class="sw-panel sw-obs-onboarding">
          <div class="sw-obs-onboarding-main">
            <div class="sw-obs-onboarding-badge">
              <span class="sw-status-dot is-on"></span>
              <span>Usage Observatory</span>
            </div>
            <h3 class="sw-obs-onboarding-title">${esc(t('sw.actOnboardTitle'))}</h3>
            <p class="sw-obs-onboarding-desc">${esc(t('sw.actOnboardDesc'))}</p>
            ${directInstalledApps.length ? `
              <div class="sw-obs-onboarding-apps">
                <span class="sw-obs-onboarding-apps-label">${esc(t('sw.actOnboardDirectApps'))}</span>
                <div class="sw-chip-row">
                  ${directInstalledApps.slice(0, 8).map(a => `
                    <span class="sw-obs-direct-chip">
                      ${renderAppIcon(a.id, a.glyph, 16)}
                      <span>${esc(a.name)}</span>
                      <span class="sw-pill" style="padding:0 5px;font-size:10px">${esc(a.liveMode === 'direct' ? t('sw.badgeDirect') : t('sw.badgeUnmanaged'))}</span>
                    </span>
                  `).join('')}
                </div>
              </div>
            ` : ''}
          </div>
          <div class="sw-obs-onboarding-actions" style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-secondary" id="btn-act-scan-now">${esc(t('sw.actScanNowCta'))}</button>
            <button type="button" class="btn btn-primary" id="btn-act-goto-apps">${esc(t('sw.actOnboardCta'))}</button>
          </div>
        </div>
      `}
    </div>
  `
}

function renderSessionCardsHtml(visibleSessions, selectedSession) {
  if (!visibleSessions.length) {
    return `<div class="sw-empty sw-empty-compact" style="margin:8px">${esc(t('sw.sessEmpty'))}</div>`
  }
  return visibleSessions.map(s => {
    const isSel = selectedSession?.filePath === s.filePath
    return `
      <button type="button" class="sw-sess-card ${isSel ? 'is-active' : ''}" data-sess-path="${esc(s.filePath)}">
        <div class="sw-sess-card-top">
          <span class="sw-sess-card-app">
            ${renderAppIcon(s.appId, '', 16)}
            <span>${esc(s.appName || s.appId)}</span>
          </span>
          <span class="sw-sess-card-time sw-mono">${esc(formatRelativeTime(s.updatedAt))}</span>
        </div>
        <div class="sw-sess-card-title sw-clamp-2">${esc(s.title)}</div>
        <div class="sw-sess-card-foot">
          <span class="sw-sess-proj-tag sw-mono" title="${esc(s.cwd || s.project || s.id)}">${esc(s.project || s.id)}</span>
          <span class="sw-pill sw-mono">${esc(t('sw.sessMsgCount', { count: s.messageCount || 0 }))}</span>
        </div>
      </button>
    `
  }).join('')
}

function renderSessionsTab(state) {
  const isRemoteNode = getActiveSwitchNode().id !== 'local'
  const visibleSessions = getFilteredSessions(state)

  // 提取唯一项目目录列表
  const projects = Array.from(new Set(state.sessions.map(s => s.project).filter(Boolean))).sort((a, b) => a.localeCompare(b))

  // 应用胶囊：优先只展示实际有会话的应用；若尚无会话则回退展示主流 CLI
  const pillApps = state.allSessionAppCounts.length
    ? state.allSessionAppCounts
    : (state.sessions.length
        ? Array.from(state.sessions.reduce((m, s) => {
            const cur = m.get(s.appId) || { appId: s.appId, appName: s.appName || s.appId, count: 0 }
            cur.count += 1
            m.set(s.appId, cur)
            return m
          }, new Map()).values()).sort((a, b) => b.count - a.count)
        : FALLBACK_SESSION_APPS.map(a => ({ ...a, count: 0 })))

  const totalCount = state.allSessionsTotal || state.sessions.length
  const sel = state.selectedSession

  return `
    <div class="sw-sess-wrap">
      <!-- 顶部工具栏：官方图标应用胶囊 + 项目筛选 + 排序 + 实时搜索 -->
      <div class="sw-panel sw-sess-toolbar">
        <div class="sw-sess-app-pills" role="tablist">
          <button type="button" class="sw-sess-app-pill ${!state.sessApp ? 'is-active' : ''}" data-sess-app="">
            <span>${esc(t('sw.sessAllApps'))}</span>
            <span class="sw-sess-pill-count sw-mono">${totalCount}</span>
          </button>
          ${pillApps.map(a => `
            <button type="button" class="sw-sess-app-pill ${state.sessApp === a.appId ? 'is-active' : ''}" data-sess-app="${esc(a.appId)}">
              ${renderAppIcon(a.appId, '', 16)}
              <span>${esc(a.appName)}</span>
              ${a.count > 0 ? `<span class="sw-sess-pill-count sw-mono">${a.count}</span>` : ''}
            </button>
          `).join('')}
        </div>

        <div class="sw-sess-filter-row">
          <div class="sw-sess-filter-left">
            <select class="sw-select" id="sess-project-filter" style="width:190px">
              <option value="">${esc(t('sw.sessAllProjects'))}</option>
              ${projects.map(p => `<option value="${esc(p)}" ${state.sessProject === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
            </select>
            <div class="sw-tabs" role="tablist">
              <button type="button" class="sw-tab ${state.sessSort === 'recent' ? 'is-active' : ''}" data-sess-sort="recent">${esc(t('sw.sessSortRecent'))}</button>
              <button type="button" class="sw-tab ${state.sessSort === 'messages' ? 'is-active' : ''}" data-sess-sort="messages">${esc(t('sw.sessSortMessages'))}</button>
            </div>
          </div>
          <div class="sw-sess-filter-right">
            <div class="sw-search-wrap" style="width:260px">
              <span class="sw-search-icon" aria-hidden="true">
                <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="9" r="6"/><path d="M13.5 13.5L17 17" stroke-linecap="round"/></svg>
              </span>
              <input class="sw-input" id="sess-search" value="${esc(state.sessQuery)}" placeholder="${esc(t('sw.sessSearchPh'))}" title="${esc(tr('sw.sessionsSearchEnterHint', '实时过滤当前列表 · 按 Enter 检索服务端全文'))}">
            </div>
            <span style="font-size:11px;color:var(--text-tertiary);white-space:nowrap">${esc(tr('sw.sessionsSearchEnterHint', '过滤当前页 · Enter 检索服务端全文'))}</span>
            <button type="button" class="btn btn-secondary btn-sm ${state.sessLoading ? 'is-loading' : ''}" id="btn-sess-refresh" ${state.sessLoading ? 'disabled' : ''}>
              ${state.sessLoading ? `${SW_SPINNER_SVG}<span>${esc(t('common.refresh'))}</span>` : esc(t('common.refresh'))}
            </button>
          </div>
        </div>
      </div>

      ${state.sessLoading && !state.sessions.length ? '<div class="stat-card loading-placeholder" style="height:360px"></div>' : (
        state.sessions.length ? `
          <div class="sw-sessions-shell">
            <!-- 左侧会话列表栏 -->
            <div class="sw-panel sw-sessions-list-pane">
              <div class="sw-sessions-list-head">
                <span class="sw-section-title" id="sess-list-count">${esc(t('sw.sessListCount', { count: visibleSessions.length }))}</span>
                ${state.sessApp ? `<span class="sw-pill">${esc(resolveAppName(state.sessApp, state.allApps))}</span>` : ''}
              </div>
              <div class="sw-sessions-list" id="sess-list-scroll">
                ${renderSessionCardsHtml(visibleSessions, sel)}
              </div>
            </div>

            <!-- 右侧全高度 Markdown 阅读器 -->
            <div class="sw-panel sw-sessions-reader-pane">
              ${sel ? `
                <div class="sw-sess-reader-head">
                  <div class="sw-sess-reader-title-row">
                    <div class="sw-sess-reader-title" title="${esc(sel.title)}">${esc(sel.title)}</div>
                    <span class="sw-sess-app-badge">
                      ${renderAppIcon(sel.appId, '', 16)}
                      <span>${esc(sel.appName || sel.appId)}</span>
                    </span>
                  </div>
                  <div class="sw-sess-reader-meta-row">
                    <div class="sw-sess-snippets">
                      ${sel.cwd ? `
                        <button type="button" class="sw-sess-snippet sw-mono" data-copy-cwd="${esc(sel.cwd)}" title="${esc(sel.cwd)}">
                          <span class="sw-sess-snippet-k">CWD</span>
                          <span class="sw-sess-snippet-v">${esc(sel.cwd)}</span>
                        </button>
                      ` : ''}
                      <button type="button" class="sw-sess-snippet sw-mono" data-copy-cmd="${esc(sel.resumeCmd)}" title="${esc(sel.resumeCmd)}">
                        <span class="sw-sess-snippet-k">CMD</span>
                        <span class="sw-sess-snippet-v">${esc(sel.resumeCmd)}</span>
                      </button>
                    </div>
                    <div class="sw-session-actions">
                      <button type="button" class="btn btn-primary btn-sm" id="btn-sess-resume-term" ${isRemoteNode ? 'disabled' : ''} title="${esc(isRemoteNode ? t('sw.remoteTerminalUnsupported') : '')}">
                        ${esc(t('sw.sessResumeTerm'))}
                      </button>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-sess-copy">${esc(t('sw.sessCopyCmd'))}</button>
                      <button type="button" class="btn btn-secondary btn-sm" id="btn-sess-export-md">${esc(t('sw.sessExportMd'))}</button>
                      <button type="button" class="btn sw-btn-danger-ghost btn-sm" id="btn-sess-delete">${esc(t('sw.sessDeleteBtn'))}</button>
                    </div>
                  </div>
                  <div class="sw-sess-reader-controls">
                    <div class="sw-tabs" role="tablist">
                      <button type="button" class="sw-tab ${(state.sessViewMode === 'turns' && state.selectedTurns.length) ? 'is-active' : ''}" data-sess-view="turns" ${!state.selectedTurns.length ? 'disabled' : ''}>
                        ${esc(t('sw.sessViewTurns'))} <span class="sw-mono">${state.selectedTurns.length}</span>
                      </button>
                      <button type="button" class="sw-tab ${(state.sessViewMode === 'raw' || !state.selectedTurns.length) ? 'is-active' : ''}" data-sess-view="raw">
                        ${esc(t('sw.sessViewRaw'))} <span class="sw-mono">${state.selectedMessages.length}</span>
                      </button>
                    </div>
                    <div class="sw-sess-find-bar">
                      <div class="sw-search-wrap" style="width:190px">
                        <span class="sw-search-icon" aria-hidden="true">
                          <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="9" r="6"/><path d="M13.5 13.5L17 17" stroke-linecap="round"/></svg>
                        </span>
                        <input class="sw-input" id="sess-in-search" value="${esc(state.sessInQuery)}" placeholder="${esc(t('sw.sessFindPlaceholder'))}" style="height:28px;font-size:12px">
                      </div>
                      <span class="sw-sess-find-count sw-mono" id="sess-find-count">0 / 0</span>
                      <button type="button" class="btn btn-ghost btn-sm" id="btn-sess-find-prev" title="↑">↑</button>
                      <button type="button" class="btn btn-ghost btn-sm" id="btn-sess-find-next" title="↓">↓</button>
                      ${state.sessInQuery ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-sess-find-clear">✕</button>` : ''}
                    </div>
                  </div>
                </div>

                ${state.sessDetailLoading ? `
                  <div class="sw-sess-stream">
                    <div class="sw-empty sw-empty-compact" style="display:flex;align-items:center;justify-content:center;gap:8px;margin:auto">
                      ${SW_SPINNER_SVG}<span>${esc(t('common.loading'))}</span>
                    </div>
                  </div>
                ` : ((state.sessViewMode === 'turns' && state.selectedTurns.length) ? `
                  <div class="sw-sess-turns-layout">
                    <div class="sw-sess-stream" id="sess-reader-stream">
                      ${state.selectedTurns.map((turn, idx) => renderTurnCardHtml(turn, idx)).join('')}
                    </div>
                    <aside class="sw-sess-toc" aria-label="${esc(t('sw.sessTurnTocTitle', { count: state.selectedTurns.length }))}">
                      <div class="sw-sess-toc-head">${esc(t('sw.sessTurnTocTitle', { count: state.selectedTurns.length }))}</div>
                      <div class="sw-sess-toc-list">
                        ${state.selectedTurns.map(turn => `
                          <button type="button" class="sw-sess-toc-item ${state.sessActiveTurn === turn.index ? 'is-active' : ''}" data-jump-turn="${turn.index}" title="${esc(turn.userPreview)}">
                            <span class="sw-sess-toc-idx sw-mono">#${turn.index}</span>
                            <span class="sw-sess-toc-txt">${esc(turn.userPreview || `Turn #${turn.index}`)}</span>
                            ${Number(turn.failedCount || 0) > 0 ? '<span class="sw-sess-toc-err"></span>' : ''}
                          </button>
                        `).join('')}
                      </div>
                    </aside>
                  </div>
                ` : `
                  <div class="sw-sess-stream" id="sess-reader-stream">
                    ${state.selectedMessages.length ? state.selectedMessages.map((m, idx) => {
                      const isUser = m.role === 'user'
                      return `
                        <article class="sw-msg-card ${isUser ? 'is-user' : 'is-assistant'}">
                          <header class="sw-msg-head">
                            <div class="sw-msg-head-left">
                              <span class="sw-msg-role ${isUser ? 'is-user' : 'is-assistant'}">${esc(isUser ? t('sw.sessRoleUser') : t('sw.sessRoleAssistant'))}</span>
                              <span class="sw-msg-idx sw-mono">#${idx + 1}</span>
                              ${m.timestamp ? `<span class="sw-msg-ts sw-mono">${esc(shortTime(m.timestamp))}</span>` : ''}
                            </div>
                            <button type="button" class="btn btn-ghost btn-sm sw-msg-copy-btn" data-copy-msg-idx="${idx}">${esc(t('sw.sessCopyMsg'))}</button>
                          </header>
                          <div class="sw-msg-markdown">${renderSafeMarkdown(m.text)}</div>
                        </article>
                      `
                    }).join('') : `<div class="sw-empty sw-empty-compact">${esc(t('sw.sessNoMessages'))}</div>`}
                  </div>
                `)}
              ` : `<div class="sw-empty" style="margin:auto">${esc(t('sw.sessSelectHint'))}</div>`}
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
  const remoteBar = renderRemoteNodeBar(getActiveSwitchNode())
  const tabHtml = state.tab === 'sessions' ? renderSessionsTab(state) : renderTrafficTab(state)
  root.innerHTML = remoteBar
    ? `<div style="display:flex;flex-direction:column;gap:14px">${remoteBar}${tabHtml}</div>`
    : tabHtml
  enhanceSwSelects(page)
  if (state.tab === 'sessions') {
    applySessionSearchHighlight(page, state, false)
  }
}

function triggerDiagnose(item) {
  const enhanced = enhanceModelCallError(item.errorSummary || item.errorCode || `HTTP ${item.statusCode}`)
  openAIDrawerWithError({
    scene: 'switch-router-traffic',
    title: t('sw.diagnoseFailTitle', { app: item.appId, status: item.statusCode || 'ERR' }),
    hint: `${item.appId} / ${item.providerName || item.providerId} / ${item.modelId} (${item.inboundProto}→${item.upstreamProto})`,
    error: enhanced,
  })
  // 在工具台页面不强跳离开当前观测上下文；若右下角 FAB 被隐藏则给出清晰提示
  const fabEl = document.querySelector('.ai-fab')
  if (fabEl && fabEl.style.display === 'none') {
    toast(t('assistant.contextSavedToast', { assistant: t('sidebar.assistant') }), 'info')
  }
}

function bindEvents(page, state) {
  // SVG 柱状悬停与热力图悬停 / 键盘聚焦实时更新顶部读数条（零整页重绘）
  const updateChartReadout = target => {
    const hmCell = target?.closest?.('[data-hm-day]')
    if (hmCell) {
      const hmReadout = page.querySelector('#obs-hm-readout')
      if (hmReadout) {
        hmReadout.innerHTML = formatHeatmapReadout(
          hmCell.getAttribute('data-hm-day'),
          hmCell.getAttribute('data-hm-turns'),
          hmCell.getAttribute('data-hm-tokens'),
          hmCell.getAttribute('data-hm-cost'),
          state.currency || 'USD',
          state.cnyRate || 7.25
        )
      }
      return
    }
    const hit = target?.closest?.('[data-chart-idx]')
    if (!hit) return
    const idx = Number(hit.dataset.chartIdx)
    const daily = Array.isArray(state.analytics?.daily) ? state.analytics.daily : []
    const entry = daily[idx]
    const readout = page.querySelector('#obs-chart-readout')
    if (readout && entry) {
      readout.innerHTML = formatReadoutHtml(entry, state.currency || 'USD', state.cnyRate || 7.25)
    }
    page.querySelectorAll('.sw-chart-col.is-hover').forEach(el => el.classList.remove('is-hover'))
    page.querySelector(`[data-chart-col="${idx}"]`)?.classList.add('is-hover')
  }
  page.addEventListener('mouseover', e => updateChartReadout(e.target))
  page.addEventListener('focusin', e => updateChartReadout(e.target))

  page.addEventListener('change', async e => {
    if (e.target.id === 'act-app') { state.appId = e.target.value; loadTraffic(page, state); return }
    if (e.target.id === 'act-status') { state.statusFilter = e.target.value; loadTraffic(page, state); return }
    if (e.target.id === 'sess-project-filter') {
      state.sessProject = e.target.value
      const visible = getFilteredSessions(state)
      const keep = state.selectedSession && visible.some(s => s.filePath === state.selectedSession.filePath)
      if (!keep && visible.length) await selectSessionAndLoad(page, state, visible[0])
      else renderBody(page, state)
    }
  })

  page.addEventListener('keydown', e => {
    if (e.target.id === 'sess-search' && e.key === 'Enter') {
      state.sessQuery = e.target.value
      loadSessions(page, state)
      return
    }
    if (e.target.id === 'sess-in-search' && e.key === 'Enter') {
      e.preventDefault()
      state.sessMatchIdx += e.shiftKey ? -1 : 1
      applySessionSearchHighlight(page, state, true)
    }
  })

  page.addEventListener('input', e => {
    if (e.target.id === 'act-log-search') {
      state.logQuery = e.target.value
      const tbody = page.querySelector('#act-log-tbody')
      if (tbody) {
        tbody.innerHTML = renderTrafficRowsHtml(
          state.items,
          state.allApps,
          state.currency || 'USD',
          state.cnyRate || 7.25,
          state.logQuery
        )
      }
      return
    }
    if (e.target.id === 'sess-in-search') {
      state.sessInQuery = e.target.value
      state.sessMatchIdx = 0
      applySessionSearchHighlight(page, state, true)
      return
    }
    if (e.target.id === 'sess-search') {
      state.sessQuery = e.target.value
      const visible = getFilteredSessions(state)
      const listEl = page.querySelector('#sess-list-scroll')
      const countEl = page.querySelector('#sess-list-count')
      if (listEl) listEl.innerHTML = renderSessionCardsHtml(visible, state.selectedSession)
      if (countEl) countEl.textContent = t('sw.sessListCount', { count: visible.length })
    }
  })

  page.addEventListener('click', async e => {
    const backLocalBtn = e.target.closest('#btn-node-back-local')
    if (backLocalBtn) {
      await withButtonLoading(backLocalBtn, async () => {
        setActiveSwitchNode('local')
        resetNodeScopedState(state)
        state.lastNodeId = 'local'
        toast(t('sw.switchedBackLocal'), 'success')
        if (state.tab === 'sessions') await loadSessions(page, state)
        else await loadTraffic(page, state)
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

    const sourceBtn = e.target.closest('[data-act-source]')
    if (sourceBtn) {
      state.source = sourceBtn.dataset.actSource === 'router' ? 'router' : 'sessions'
      await loadAnalyticsRange(page, state, state.days)
      return
    }

    const scanUsageBtn = e.target.closest('#btn-act-scan-usage, #btn-act-scan-now')
    if (scanUsageBtn) {
      if (state.scanLoading) return
      state.scanLoading = true
      renderBody(page, state)
      try {
        const res = await api.switchUsageRollupRefresh({ force: false })
        if (!page.isConnected) return
        toast(t('sw.actScanDoneToast', {
          updated: Number(res?.updatedFiles || 0),
          skipped: Number(res?.skippedFiles || 0),
          ms: Number(res?.durationMs || 0),
        }), 'success')
        state.source = 'sessions'
        await loadTraffic(page, state)
      } catch (err) {
        if (page.isConnected) toast(err?.message || String(err), 'error')
      } finally {
        state.scanLoading = false
        if (page.isConnected) renderBody(page, state)
      }
      return
    }

    const daysBtn = e.target.closest('[data-act-days]')
    if (daysBtn) {
      const days = Number(daysBtn.dataset.actDays) || 7
      if (days !== state.days) await loadAnalyticsRange(page, state, days)
      return
    }

    const chartModeBtn = e.target.closest('[data-chart-mode]')
    if (chartModeBtn) {
      state.chartMode = chartModeBtn.dataset.chartMode === 'tokens' ? 'tokens' : 'requests'
      renderBody(page, state)
      return
    }

    const curToggleBtn = e.target.closest('#btn-act-currency')
    if (curToggleBtn) {
      const nextCur = state.currency === 'CNY' ? 'USD' : 'CNY'
      state.currency = nextCur
      state.currencyTouched = true
      if (state.analytics) state.analytics.currency = nextCur
      renderBody(page, state)
      toast(t('sw.pricingCurrencyToggled', { currency: nextCur }), 'success')
      api.switchPricingSave({ currency: nextCur, cnyRate: state.cnyRate || 7.25 }).catch(() => {})
      return
    }

    if (e.target.closest('#btn-act-pricing')) {
      openPricingModal(page, state)
      return
    }

    if (e.target.closest('#btn-act-goto-apps')) {
      navigate('/apps')
      return
    }

    const actRefreshBtn = e.target.closest('#btn-act-refresh')
    if (actRefreshBtn) {
      await withButtonLoading(actRefreshBtn, () => loadTraffic(page, state))
      return
    }

    const exportCsvBtn = e.target.closest('#btn-act-export-csv')
    if (exportCsvBtn) {
      await withButtonLoading(exportCsvBtn, async () => {
        const exportRows = getFilteredTrafficItems(state.items, state.allApps, state.logQuery)
        const header = 'time,app,provider,model,inbound,upstream,status,ttfb_ms,total_ms,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd'
        const rows = exportRows.map(i => [
          i.createdAt, i.appId, i.providerName || i.providerId, i.modelId,
          i.inboundProto, i.upstreamProto, i.statusCode, i.ttfbMs, i.totalMs,
          i.inputTokens, i.outputTokens, i.cacheReadTokens || 0, i.cacheWriteTokens || 0, i.estimatedCostUsd,
        ].map(escapeCsvCell).join(','))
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
        openTrafficDetailModal(item, state.providers, state.currency || 'USD', state.cnyRate || 7.25, triggerDiagnose)
      }
      return
    }

    // --- Sessions 事件 ---
    const sessAppBtn = e.target.closest('[data-sess-app]')
    if (sessAppBtn) {
      state.sessApp = sessAppBtn.dataset.sessApp || ''
      state.sessProject = ''
      await loadSessions(page, state)
      return
    }

    const sessSortBtn = e.target.closest('[data-sess-sort]')
    if (sessSortBtn) {
      state.sessSort = sessSortBtn.dataset.sessSort === 'messages' ? 'messages' : 'recent'
      renderBody(page, state)
      return
    }

    const sessRefreshBtn = e.target.closest('#btn-sess-refresh')
    if (sessRefreshBtn) {
      await withButtonLoading(sessRefreshBtn, () => loadSessions(page, state))
      return
    }

    const sessCard = e.target.closest('[data-sess-path]')
    if (sessCard) {
      const fp = sessCard.dataset.sessPath
      const target = state.sessions.find(s => s.filePath === fp)
      if (target) await selectSessionAndLoad(page, state, target)
      return
    }

    const copyCwdBtn = e.target.closest('[data-copy-cwd]')
    if (copyCwdBtn) {
      if (await copyText(copyCwdBtn.dataset.copyCwd)) toast(t('sw.sessCwdCopied'), 'success')
      return
    }

    const copyCmdBtn = e.target.closest('[data-copy-cmd]')
    if (copyCmdBtn) {
      const cmd = copyCmdBtn.dataset.copyCmd
      if (await copyText(cmd)) toast(t('sw.sessCopied', { cmd }), 'success')
      return
    }

    const sessViewBtn = e.target.closest('[data-sess-view]')
    if (sessViewBtn) {
      state.sessViewMode = sessViewBtn.dataset.sessView === 'raw' ? 'raw' : 'turns'
      renderBody(page, state)
      return
    }

    if (e.target.closest('#btn-sess-find-prev')) {
      state.sessMatchIdx -= 1
      applySessionSearchHighlight(page, state, true)
      return
    }

    if (e.target.closest('#btn-sess-find-next')) {
      state.sessMatchIdx += 1
      applySessionSearchHighlight(page, state, true)
      return
    }

    if (e.target.closest('#btn-sess-find-clear')) {
      state.sessInQuery = ''
      state.sessMatchIdx = 0
      const inp = page.querySelector('#sess-in-search')
      if (inp) inp.value = ''
      renderBody(page, state)
      return
    }

    const tocJumpBtn = e.target.closest('[data-jump-turn]')
    if (tocJumpBtn) {
      const idx = Number(tocJumpBtn.dataset.jumpTurn || 1)
      state.sessActiveTurn = idx
      page.querySelectorAll('.sw-sess-toc-item.is-active').forEach(el => el.classList.remove('is-active'))
      tocJumpBtn.classList.add('is-active')
      page.querySelector(`#sw-turn-${idx}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }

    const copyTurnBtn = e.target.closest('[data-copy-turn-idx]')
    if (copyTurnBtn) {
      const turn = state.selectedTurns[Number(copyTurnBtn.dataset.copyTurnIdx)]
      if (turn) {
        const parts = []
        if (turn.userText) parts.push(`User:\n${turn.userText}`)
        if (turn.assistantText) parts.push(`Assistant:\n${turn.assistantText}`)
        if (await copyText(parts.join('\n\n'))) toast(t('sw.sessTurnCopied'), 'success')
      }
      return
    }

    const copyFileBtn = e.target.closest('[data-copy-file]')
    if (copyFileBtn) {
      if (await copyText(copyFileBtn.dataset.copyFile)) toast(t('sw.sessCwdCopied'), 'success')
      return
    }

    const copyMsgBtn = e.target.closest('[data-copy-msg-idx]')
    if (copyMsgBtn) {
      const msg = state.selectedMessages[Number(copyMsgBtn.dataset.copyMsgIdx)]
      if (msg && await copyText(msg.text)) toast(t('sw.sessMsgCopied'), 'success')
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

    const copyBtn = e.target.closest('#btn-sess-copy')
    if (copyBtn && state.selectedSession) {
      await withButtonLoading(copyBtn, async () => {
        await copyText(state.selectedSession.resumeCmd)
        toast(t('sw.sessCopied', { cmd: state.selectedSession.resumeCmd }), 'success')
      })
      return
    }

    const exportMdBtn = e.target.closest('#btn-sess-export-md')
    if (exportMdBtn && state.selectedSession) {
      await withButtonLoading(exportMdBtn, async () => {
        const s = state.selectedSession
        const useTurns = state.sessViewMode === 'turns' && state.selectedTurns.length
        const bodyLines = useTurns
          ? state.selectedTurns.flatMap(turn => [
              `## Turn #${turn.index}${turn.timestamp ? ` (${turn.timestamp})` : ''}`,
              '',
              turn.userText ? `**User**:\n\n${turn.userText}\n` : '',
              turn.assistantText ? `**Assistant**:\n\n${turn.assistantText}\n` : '',
            ])
          : state.selectedMessages.flatMap((m, i) => [
              `## #${i + 1} ${m.role === 'user' ? 'User' : 'Assistant'}${m.timestamp ? ` (${m.timestamp})` : ''}`,
              '',
              m.text || '',
              '',
            ])
        const lines = [
          `# ${s.title || s.id}`,
          '',
          `- **App**: ${s.appName || s.appId}`,
          s.cwd ? `- **CWD**: \`${s.cwd}\`` : '',
          `- **Resume**: \`${s.resumeCmd}\``,
          `- **Updated**: ${s.updatedAt || ''}`,
          '',
          '---',
          '',
          ...bodyLines,
        ].filter(x => x !== null)
        const slug = String(s.id || 'session').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40)
        downloadText(`session-${s.appId}-${slug}.md`, lines.join('\n'), 'text/markdown;charset=utf-8')
        toast(t('sw.sessExportedMd'), 'success')
      })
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
