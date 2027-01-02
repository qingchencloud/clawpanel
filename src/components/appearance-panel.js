/**
 * 外观显示面板（Figure 5 · 8 套 xtclaw 主题模板画廊 + 4 布局微缩预览 + 明暗模式 + .clawtheme.json 导入/导出）
 */
import {
  deleteCustomThemePack,
  exportActiveThemePackJson,
  getActivePack,
  getActivePackId,
  getAllThemePacks,
  getTheme,
  getThemeModePreference,
  importThemePackJson,
  onThemeChange,
  setThemeModePreference,
  setThemePack,
} from '../lib/theme.js'
import {
  getLocalizedThemePackMeta,
  isBuiltinThemePack,
  isValidCssColor,
  normalizeColor,
} from '../lib/theme-packs.js'
import { t } from '../lib/i18n.js'
import { toast } from './toast.js'
import { showConfirm } from './modal.js'

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 严格过滤内联 style 中的色值与圆角长度，防止畸形主题 JSON 注入属性 */
function safeCssColor(raw, fallback) {
  if (isValidCssColor(raw)) return esc(normalizeColor(raw))
  return esc(fallback)
}

function safeCssPx(raw, fallback) {
  const val = String(raw || '').trim()
  return /^\d{1,2}(\.\d+)?px$/.test(val) ? esc(val) : esc(fallback)
}

const ICONS = {
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  x: '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  sparkles: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
}

function resolveNavLabel(nav) {
  switch (nav) {
    case 'floating_island': return t('settings.navFloatingIsland')
    case 'top_bar': return t('settings.navTopBar')
    case 'compact_dock': return t('settings.navCompactDock')
    default: return t('settings.navLeftRail')
  }
}

function buildMiniCanvasAtmosphere(pack, pal, previewMode) {
  const pattern = pack.atmosphere?.pattern || 'none'
  const canvas = safeCssColor(pal.canvas, '#FFFFFF')
  const brand = safeCssColor(pal.brand, '#CC6A3D')
  const hairline = safeCssColor(pal.hairline, '#E5E5E5')
  if (pattern === 'radial_wash') {
    const alpha = previewMode === 'dark' ? '26%' : '18%'
    return `background-color:${canvas};background-image:radial-gradient(92px 46px at 50% 0%, color-mix(in srgb, ${brand} ${alpha}, transparent), transparent 78%);`
  }
  if (pattern === 'dot_grid') {
    return `background-color:${canvas};background-image:radial-gradient(${hairline} 0.9px, transparent 0.9px);background-size:8px 8px;`
  }
  if (pattern === 'paper_grain') {
    const alpha = previewMode === 'dark' ? '14%' : '10%'
    return `background-color:${canvas};background-image:radial-gradient(88px 42px at 50% 10%, color-mix(in srgb, ${brand} ${alpha}, transparent), transparent 80%);`
  }
  return `background-color:${canvas};`
}

function renderPackMiniature(pack, effectiveMode) {
  const previewMode = pack.source === 'builtin' ? pack.defaultMode : effectiveMode
  const pal = previewMode === 'dark' ? pack.dark : pack.light
  const nav = pack.layout?.nav || 'left_rail'
  const isTop = nav === 'top_bar'
  const isDock = nav === 'compact_dock'
  const isIsland = nav === 'floating_island'

  const cSidebar = safeCssColor(pal.sidebar, '#F2EFE9')
  const cElevated = safeCssColor(pal.elevated, '#FFFFFF')
  const cHairline = safeCssColor(pal.hairline, '#E6DFD8')
  const cInk1 = safeCssColor(pal.ink1, '#141413')
  const cInk3 = safeCssColor(pal.ink3, '#7A776F')
  const cBrand = safeCssColor(pal.brand, '#CC6A3D')
  const ctaColor = pal.ctaMode === 'accent' ? cBrand : cInk1
  const controlRadius = safeCssPx(pack.radius?.control, '7px')
  const canvasStyle = buildMiniCanvasAtmosphere(pack, pal, previewMode)

  const topBarHtml = isTop
    ? `<div class="theme-mini-topbar" style="background:${cSidebar};border-bottom:1px solid ${cHairline}">
        <div class="theme-mini-topbar-left">
          <span style="width:6px;height:6px;border-radius:2px;background:${cBrand};display:inline-block"></span>
          <span class="theme-mini-line" style="width:16px;height:3px;background:${cInk1};opacity:0.8"></span>
        </div>
        <div class="theme-mini-topbar-right">
          <span class="theme-mini-line" style="width:14px;height:3px;background:${cBrand};opacity:0.9"></span>
          <span class="theme-mini-line" style="width:12px;height:3px;background:${cInk3};opacity:0.5"></span>
          <span class="theme-mini-line" style="width:12px;height:3px;background:${cInk3};opacity:0.45"></span>
        </div>
      </div>`
    : ''

  const railHtml = isTop
    ? ''
    : `<div class="theme-mini-rail" style="width:${isDock ? '16%' : '29%'};padding:${isDock ? '7px 2px' : '7px 6px'};align-items:${isDock ? 'center' : 'stretch'};background:${isIsland ? cElevated : cSidebar};border-radius:${isIsland ? '5px' : '0'};${isIsland ? `border:1px solid ${cHairline};` : `border-right:1px solid ${cHairline};`}">
        <span class="theme-mini-line" style="width:${isDock ? '7px' : '78%'};background:${cBrand};opacity:0.9"></span>
        <span class="theme-mini-line" style="width:${isDock ? '7px' : '62%'};background:${cInk1};opacity:0.7"></span>
        <span class="theme-mini-line" style="width:${isDock ? '7px' : '54%'};background:${cInk3};opacity:0.5"></span>
        <span class="theme-mini-line" style="width:${isDock ? '7px' : '68%'};background:${cInk3};opacity:0.38"></span>
      </div>`

  return `
    <div class="theme-mini" aria-hidden="true" style="background:${cSidebar};border-color:${cHairline};padding:${isIsland ? '4px' : '0'};gap:${isIsland ? '4px' : '0'}">
      ${topBarHtml}
      <div class="theme-mini-body" style="gap:${isIsland ? '4px' : '0'}">
        ${railHtml}
        <div class="theme-mini-canvas" style="${canvasStyle}border-radius:${isIsland ? '5px' : '0'};${isIsland ? `border:1px solid ${cHairline};` : ''}">
          <span class="theme-mini-line" style="width:58%;height:4.5px;background:${cInk1}"></span>
          <div class="theme-mini-composer" style="background:${cElevated};border-color:${cHairline};border-radius:${controlRadius}">
            <span class="theme-mini-dot" style="background:${cBrand}"></span>
            <span class="theme-mini-cta" style="background:${ctaColor}"></span>
          </div>
        </div>
      </div>
    </div>
  `
}

/**
 * 挂载外观显示面板到目标容器
 * @param {HTMLElement} container
 * @returns {() => void} cleanup function
 */
export function mountAppearancePanel(container) {
  if (!container) return () => {}

  const renderPanel = () => {
    const packs = getAllThemePacks()
    const activePackId = getActivePackId()
    const activePack = getActivePack()
    const activeMeta = getLocalizedThemePackMeta(activePack, t)
    const effectiveMode = getTheme()
    const modePref = getThemeModePreference()

    const modeLabel = effectiveMode === 'dark' ? t('settings.modeDark') : t('settings.modeLight')
    const navLabel = resolveNavLabel(activePack.layout?.nav)
    const activeSummary = t('settings.activeThemeMeta', {
      name: activeMeta.name,
      mode: modeLabel,
      layout: navLabel,
    })

    const modeOptions = [
      { id: 'auto', label: t('settings.modeAuto'), icon: ICONS.sparkles },
      { id: 'light', label: t('settings.modeLight'), icon: ICONS.sun },
      { id: 'dark', label: t('settings.modeDark'), icon: ICONS.moon },
      { id: 'system', label: t('settings.modeSystem'), icon: ICONS.monitor },
    ]

    container.innerHTML = `
      <div class="appearance-panel">
        <div class="appearance-card">
          <div class="appearance-toolbar">
            <div class="appearance-toolbar-left">
              <span class="appearance-section-label">${esc(t('settings.themeTemplates'))}</span>
              <span class="appearance-count-pill">${esc(t('settings.themeCount', { count: packs.length }))}</span>
            </div>
            <div class="appearance-toolbar-actions">
              <button type="button" class="appearance-action-btn" id="btn-theme-export">
                ${ICONS.download}
                <span>${esc(t('settings.themeExport'))}</span>
              </button>
              <button type="button" class="appearance-action-btn" id="btn-theme-import">
                ${ICONS.upload}
                <span>${esc(t('settings.themeImport'))}</span>
              </button>
              <input type="file" id="input-theme-import" accept=".json,.clawtheme.json" hidden>
            </div>
          </div>

          <div class="appearance-pack-grid" data-theme-pack-gallery>
            ${packs.map((pack) => {
              const selected = pack.id === activePackId
              const isCustom = !isBuiltinThemePack(pack.id)
              const meta = getLocalizedThemePackMeta(pack, t)
              const fallbackCustomTag = t('settings.themeCustomBadge')
              const tagLabel = meta.tag || (fallbackCustomTag !== 'settings.themeCustomBadge' ? fallbackCustomTag : 'Custom')
              return `
                <div class="theme-pack-card${selected ? ' is-selected' : ''}" data-pack-id="${esc(pack.id)}">
                  ${selected ? `<span class="theme-pack-check" aria-hidden="true">${ICONS.check}</span>` : ''}
                  ${isCustom ? `<button type="button" class="theme-pack-delete-btn" data-delete-pack="${esc(pack.id)}" data-delete-name="${esc(meta.name)}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))} ${esc(meta.name)}">${ICONS.x}</button>` : ''}
                  <button type="button" class="theme-pack-card-btn" data-select-pack="${esc(pack.id)}" aria-pressed="${selected}">
                    ${renderPackMiniature(pack, effectiveMode)}
                    <div class="theme-pack-meta">
                      <span class="theme-pack-name" title="${esc(meta.name)}">${esc(meta.name)}</span>
                      <span class="theme-pack-tag">${esc(tagLabel)}</span>
                    </div>
                    <div class="theme-pack-desc" title="${esc(meta.description)}">${esc(meta.description)}</div>
                  </button>
                </div>
              `
            }).join('')}
          </div>
        </div>

        <div class="appearance-card">
          <div class="appearance-mode-row">
            <div class="appearance-mode-info">
              <div class="appearance-mode-title">${esc(t('settings.colorMode'))}</div>
              <div class="appearance-mode-sub">${esc(activeSummary)} · ${esc(t('settings.colorModeHint'))}</div>
            </div>
            <div class="appearance-mode-segmented" role="radiogroup" aria-label="${esc(t('settings.colorMode'))}">
              ${modeOptions.map((opt) => `
                <button
                  type="button"
                  class="appearance-mode-btn${modePref === opt.id ? ' is-active' : ''}"
                  data-theme-mode="${opt.id}"
                  role="radio"
                  aria-checked="${modePref === opt.id}"
                >
                  ${opt.icon}
                  <span>${esc(opt.label)}</span>
                </button>
              `).join('')}
            </div>
          </div>
        </div>
      </div>
    `
  }

  const onClick = async (e) => {
    const deleteBtn = e.target.closest('[data-delete-pack]')
    if (deleteBtn) {
      e.preventDefault()
      e.stopPropagation()
      const id = deleteBtn.dataset.deletePack
      const name = deleteBtn.dataset.deleteName || id
      const ok = await showConfirm(t('settings.themeDeleteConfirm', { name }))
      if (!ok) return
      if (deleteCustomThemePack(id)) {
        toast(t('settings.themeRemoved', { name }), 'success')
        renderPanel()
      }
      return
    }

    const selectBtn = e.target.closest('[data-select-pack]')
    if (selectBtn) {
      const id = selectBtn.dataset.selectPack
      if (id) {
        // 切换主题包时重置明暗偏好为跟随主题默认，呈现该主题包的原生默认明暗配色
        setThemePack(id, {
          mode: 'auto',
          animate: true,
          origin: { x: e.clientX, y: e.clientY },
        })
      }
      return
    }

    const modeBtn = e.target.closest('[data-theme-mode]')
    if (modeBtn) {
      const mode = modeBtn.dataset.themeMode
      if (mode) {
        setThemeModePreference(mode, {
          animate: true,
          origin: { x: e.clientX, y: e.clientY },
        })
      }
      return
    }

    if (e.target.closest('#btn-theme-export')) {
      try {
        const active = getActivePack()
        const json = exportActiveThemePackJson()
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${active.id}.clawtheme.json`
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        toast(t('settings.themeExported', { file: `${active.id}.clawtheme.json` }), 'success')
      } catch (err) {
        toast(String(err?.message || err), 'error')
      }
      return
    }

    if (e.target.closest('#btn-theme-import')) {
      container.querySelector('#input-theme-import')?.click()
    }
  }

  const onChange = async (e) => {
    const input = e.target.closest('#input-theme-import')
    if (!input) return
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      const text = await file.text()
      const res = importThemePackJson(text)
      if (!res.ok) {
        toast(t('settings.themeImportFailed', { reason: res.error }), 'error')
        return
      }
      toast(t('settings.themeImportSuccess', { name: res.pack.name }), 'success')
      renderPanel()
    } catch (err) {
      toast(t('settings.themeImportFailed', { reason: err?.message || String(err) }), 'error')
    }
  }

  container.addEventListener('click', onClick)
  container.addEventListener('change', onChange)
  const offTheme = onThemeChange(() => {
    if (container.isConnected) renderPanel()
  })

  renderPanel()

  return () => {
    container.removeEventListener('click', onClick)
    container.removeEventListener('change', onChange)
    offTheme()
  }
}
