/**
 * 右侧滑出式应用配置抽屉（App Config Drawer）
 *
 * 将繁琐的「接入模式 / 线路选择 / 模型与分档映射 / Diff 预览 / 快照回滚」收敛至专注抽屉中，
 * 让 `#/apps` 主工作台卡片保持极简清晰、零表单堆砌。
 */
import { api, isTauriRuntime } from '../lib/tauri-api.js'
import { getPlatformAccount } from '../lib/platform-account.js'
import { renderAppBrandBadge } from '../lib/switch-app-icons.js'
import { showConfigDiffModal } from './config-diff-modal.js'
import { showConfirm } from './modal.js'
import { toast } from './toast.js'
import { navigate } from '../router.js'

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const MODE_HINTS = {
  router: '推荐：CLI 指向本地代理 (:18799)，支持秒级热切线路、协议互转、熔断 Failover 与流量计费。',
  aggregate: '聚合：本地代理合并全部启用线路的模型到统一 /v1/models，按模型名或前缀自动分发至对应上游。',
  direct: '直连：将所选第三方接口的 Base URL 与 API Key 直接写入工具原生配置文件（零本地代理）。',
}

export function openAppConfigDrawer({ app, providers = [], onSaved = () => {} }) {
  return new Promise(resolve => {
    const binding = app.binding || {}
    const state = {
      routeMode: binding.routeMode || (app.liveMode === 'direct' ? 'direct' : 'router'),
      providerId: binding.activeProviderId || '',
      modelId: binding.activeModelId || app.detectedModel || '',
      officialFallback: Boolean(binding.officialFallback),
      tierModels: { ...(binding.tierModels || {}) },
      snapshots: [],
      busy: false,
    }

    const backdrop = document.createElement('div')
    backdrop.className = 'sw-drawer-backdrop'
    backdrop.innerHTML = `<div class="sw-drawer" role="dialog" aria-modal="true"></div>`
    document.body.appendChild(backdrop)
    requestAnimationFrame(() => backdrop.classList.add('is-open'))

    const drawer = backdrop.querySelector('.sw-drawer')

    const close = result => {
      backdrop.classList.remove('is-open')
      setTimeout(() => backdrop.remove(), 200)
      document.removeEventListener('keydown', onKey)
      resolve(result)
    }

    const onKey = e => {
      if (e.key === 'Escape') close(null)
    }
    document.addEventListener('keydown', onKey)

    const renderDrawer = () => {
      const account = isTauriRuntime() ? getPlatformAccount() : null
      const officialBound = account?.phase === 'bound'
      const selectedProv = providers.find(p => p.id === state.providerId)
      const modelSuggestions = (selectedProv?.models || []).map(m => m.id).filter(Boolean)
      const usesRouter = state.routeMode === 'router' || state.routeMode === 'aggregate'
      const canHotSwitch = app.liveMode === 'router' && usesRouter && state.routeMode === (binding.routeMode || 'router')

      drawer.innerHTML = `
        <div class="sw-drawer-head">
          <div style="display:flex;align-items:center;gap:11px;min-width:0">
            ${renderAppBrandBadge(app, 36)}
            <div style="min-width:0">
              <div style="font-size:15px;font-weight:700;color:var(--text-primary)">${esc(app.name)}</div>
              <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(app.configDir || app.description)}</div>
            </div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="dr-close" aria-label="关闭">✕</button>
        </div>

        <div class="sw-drawer-body">
          <div>
            <label class="sw-field-label">接入模式</label>
            <div class="sw-segmented">
              <button type="button" class="sw-seg-btn ${state.routeMode === 'router' ? 'is-active' : ''}" data-dr-mode="router">本地智能路由</button>
              <button type="button" class="sw-seg-btn ${state.routeMode === 'aggregate' ? 'is-active' : ''}" data-dr-mode="aggregate">聚合模式</button>
              <button type="button" class="sw-seg-btn ${state.routeMode === 'direct' ? 'is-active' : ''}" data-dr-mode="direct">直连写入</button>
            </div>
            <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px;line-height:1.5">
              ${esc(MODE_HINTS[state.routeMode] || MODE_HINTS.router)}
            </div>
          </div>

          <div>
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
              <label class="sw-field-label" style="margin:0">选择主模型线路</label>
              <button type="button" class="btn btn-ghost btn-sm" id="dr-add-third" style="height:24px;padding:0 8px;font-size:11.5px">+ 极速对接第三方 →</button>
            </div>

            <div class="sw-choice-list">
              <div class="sw-choice-card is-official" style="cursor:default">
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:12.5px">ClawPanel 官方通道</strong>
                    <span class="sw-pill is-router">唯一内置</span>
                    ${officialBound ? `<span class="sw-pill is-ok">${esc(account.member?.email_masked || '已绑定')}</span>` : ''}
                  </div>
                  <div style="font-size:11px;color:var(--text-secondary);margin-top:2px">
                    ${officialBound
                      ? '可开启官方兜底：当第三方线路限流或故障时自动无缝接管。'
                      : '官网账号统一模型通道（claw.qt.cool），免折腾第三方 Key。'}
                  </div>
                </div>
                ${isTauriRuntime() ? (
                  officialBound ? `
                    <label style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;white-space:nowrap;cursor:pointer">
                      <input type="checkbox" id="dr-official-fb" ${state.officialFallback ? 'checked' : ''}>
                      失败兜底
                    </label>
                  ` : `<button type="button" class="btn btn-secondary btn-sm" id="dr-go-account">去登录</button>`
                ) : `<a class="btn btn-secondary btn-sm" href="https://claw.qt.cool" target="_blank" rel="noopener">官网</a>`}
              </div>

              ${providers.length ? providers.map(p => {
                const selected = state.providerId === p.id
                return `
                  <button type="button" class="sw-choice-card ${selected ? 'is-selected' : ''}" data-dr-prov="${esc(p.id)}">
                    <div style="min-width:0;flex:1">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <strong style="font-size:12.5px">${esc(p.name)}</strong>
                        <span class="sw-pill sw-mono">${esc(p.protocol)}</span>
                        ${p.providerConfig?.balanceSnapshot?.summary ? `<span class="sw-pill is-ok sw-mono">${esc(p.providerConfig.balanceSnapshot.summary)}</span>` : ''}
                      </div>
                      <div class="sw-mono" style="font-size:11px;color:var(--text-tertiary);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.baseUrl)}</div>
                    </div>
                    <span style="font-size:12px;color:${selected ? 'var(--accent)' : 'var(--text-tertiary)'};font-weight:600">${selected ? '✓ 已选' : '选择'}</span>
                  </button>
                `
              }).join('') : `
                <div class="sw-empty" style="padding:18px 14px;font-size:12px">
                  尚未添加自定义第三方接口。点击右上角「+ 极速对接第三方」粘贴 URL 与 Key 即可 5 秒接入。
                </div>
              `}
            </div>
          </div>

          <div>
            <label class="sw-field-label">默认模型 ID</label>
            <input class="sw-input sw-mono" id="dr-model" list="dr-model-list" value="${esc(state.modelId)}" placeholder="${esc(selectedProv?.defaultModel || '例如 claude-sonnet-4-5 / gpt-5 / deepseek-chat')}">
            <datalist id="dr-model-list">
              ${modelSuggestions.map(id => `<option value="${esc(id)}"></option>`).join('')}
            </datalist>
          </div>

          ${app.id === 'claude-code' ? `
            <div>
              <label class="sw-field-label">Claude Code 分档模型映射（可选，留空跟随默认模型）</label>
              <div class="sw-form-grid" style="grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">
                <div>
                  <span style="font-size:11px;color:var(--text-tertiary)">Haiku</span>
                  <input class="sw-input sw-mono" id="dr-tier-haiku" value="${esc(state.tierModels.haiku || '')}" placeholder="快速模型">
                </div>
                <div>
                  <span style="font-size:11px;color:var(--text-tertiary)">Sonnet</span>
                  <input class="sw-input sw-mono" id="dr-tier-sonnet" value="${esc(state.tierModels.sonnet || '')}" placeholder="主力模型">
                </div>
                <div>
                  <span style="font-size:11px;color:var(--text-tertiary)">Opus</span>
                  <input class="sw-input sw-mono" id="dr-tier-opus" value="${esc(state.tierModels.opus || '')}" placeholder="旗舰推理">
                </div>
              </div>
            </div>
          ` : ''}

          ${state.snapshots.length ? `
            <div>
              <label class="sw-field-label">最近自动快照（字节级一键回滚）</label>
              <div style="display:flex;flex-direction:column;gap:6px">
                ${state.snapshots.slice(0, 3).map(s => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:8px;background:var(--sw-surface-subtle);border:1px solid var(--sw-border)">
                    <div style="min-width:0;flex:1">
                      <div class="sw-mono" style="font-size:11px;color:var(--text-primary)">${esc(String(s.createdAt || '').replace('T', ' ').slice(0, 19))}</div>
                      <div class="sw-mono" style="font-size:10.5px;color:var(--text-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(s.reason || s.filePath)}</div>
                    </div>
                    <button type="button" class="btn btn-secondary btn-sm" data-dr-restore="${esc(s.id)}" style="height:26px;font-size:11px">回滚</button>
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>

        <div class="sw-drawer-foot">
          <button type="button" class="btn btn-ghost btn-sm" id="dr-cancel">取消</button>
          <div style="display:flex;gap:8px">
            ${canHotSwitch ? `<button type="button" class="btn btn-secondary btn-sm" id="dr-hotswitch" ${state.busy ? 'disabled' : ''}>⚡ 仅热切路由</button>` : ''}
            <button type="button" class="btn btn-primary btn-sm" id="dr-apply" ${state.busy ? 'disabled' : ''}>预览 Diff 并应用</button>
          </div>
        </div>
      `
    }

    const syncInputsFromDom = () => {
      const mEl = drawer.querySelector('#dr-model')
      if (mEl) state.modelId = mEl.value.trim()
      const fbEl = drawer.querySelector('#dr-official-fb')
      if (fbEl) state.officialFallback = Boolean(fbEl.checked)
      if (app.id === 'claude-code') {
        const next = {}
        const h = drawer.querySelector('#dr-tier-haiku')?.value.trim()
        const s = drawer.querySelector('#dr-tier-sonnet')?.value.trim()
        const o = drawer.querySelector('#dr-tier-opus')?.value.trim()
        if (h) next.haiku = h
        if (s) next.sonnet = s
        if (o) next.opus = o
        state.tierModels = next
      }
    }

    backdrop.addEventListener('click', async e => {
      if (e.target === backdrop || e.target.closest('#dr-close') || e.target.closest('#dr-cancel')) {
        close(null)
        return
      }
      if (e.target.closest('#dr-go-account')) {
        close(null)
        navigate('/account')
        return
      }
      if (e.target.closest('#dr-add-third')) {
        close(null)
        sessionStorage.setItem('clawpanel_router_open_add', '1')
        navigate('/router')
        return
      }
      const modeBtn = e.target.closest('[data-dr-mode]')
      if (modeBtn) {
        syncInputsFromDom()
        state.routeMode = modeBtn.dataset.drMode
        renderDrawer()
        return
      }
      const provBtn = e.target.closest('[data-dr-prov]')
      if (provBtn) {
        syncInputsFromDom()
        const pid = provBtn.dataset.drProv
        state.providerId = pid
        const p = providers.find(x => x.id === pid)
        if (p?.defaultModel && !state.modelId) state.modelId = p.defaultModel
        renderDrawer()
        return
      }
      const restoreBtn = e.target.closest('[data-dr-restore]')
      if (restoreBtn) {
        const sid = restoreBtn.dataset.drRestore
        if (!await showConfirm('确定将此工具配置字节级回滚到该快照？')) return
        try {
          await api.switchSnapshotRestore(sid)
          toast('已按快照回滚配置', 'success')
          await onSaved()
          close({ restored: sid })
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
        return
      }
      if (e.target.closest('#dr-hotswitch')) {
        syncInputsFromDom()
        state.busy = true
        renderDrawer()
        try {
          await api.switchAppUpdateRouting({
            appId: app.id,
            activeProviderId: state.providerId,
            activeModelId: state.modelId,
            tierModels: state.tierModels,
            officialFallback: state.officialFallback,
          })
          toast(`${app.name} 已无感热切至新线路`, 'success')
          await onSaved()
          close({ hotSwitched: true })
        } catch (err) {
          toast(err?.message || String(err), 'error')
          state.busy = false
          renderDrawer()
        }
        return
      }
      if (e.target.closest('#dr-apply')) {
        syncInputsFromDom()
        state.busy = true
        renderDrawer()
        try {
          const payload = {
            appId: app.id,
            routeMode: state.routeMode,
            providerId: state.providerId,
            modelId: state.modelId,
            tierModels: state.tierModels,
            officialFallback: state.officialFallback,
          }
          const plan = await api.switchAppPlanApply(payload)
          const ok = await showConfigDiffModal(plan)
          if (!ok) {
            state.busy = false
            renderDrawer()
            return
          }
          await api.switchAppApply(payload)
          toast(`${app.name} 配置已安全应用并留存快照`, 'success')
          await onSaved()
          close({ applied: true })
        } catch (err) {
          toast(err?.message || String(err), 'error')
          state.busy = false
          renderDrawer()
        }
      }
    })

    renderDrawer()
    api.switchSnapshotsList(app.id, 6)
      .then(res => {
        state.snapshots = Array.isArray(res?.snapshots) ? res.snapshots : []
        renderDrawer()
      })
      .catch(() => {})
  })
}
