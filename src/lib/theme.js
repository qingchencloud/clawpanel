/**
 * 主题与布局引擎（8 套 xtclaw 主题包 + 4 套导航布局 + 双态切换 + 自定义导入/导出）
 *
 * - 保持向后兼容导出：initTheme / toggleTheme / getTheme
 * - 新增：getActivePackId / getActivePack / setThemePack / getThemeModePreference /
 *   setThemeModePreference / onThemeChange / importThemePackJson / exportActiveThemePackJson /
 *   deleteCustomThemePack
 * - 桌面端同步 Tauri 原生窗口标题栏主题（Windows DwmSetWindowAttribute）
 */
import { isTauriRuntime } from './tauri-api.js'
import {
  BUILTIN_THEME_PACKS,
  getAllThemePacks,
  getThemePackById,
  isBuiltinThemePack,
  removeCustomThemePack,
  suggestReadableInk,
  upsertCustomThemePack,
  validateThemePack,
} from './theme-packs.js'

const THEME_KEY = 'clawpanel-theme'
const THEME_PACK_KEY = 'clawpanel-theme-pack'
const THEME_MODE_PREF_KEY = 'clawpanel-theme-mode-pref'

const DEFAULT_LIGHT_PACK_ID = 'paper_ink'
const DEFAULT_DARK_PACK_ID = 'linear_precision'
const VALID_MODE_PREFS = new Set(['auto', 'light', 'dark', 'system'])

let _activePackId = DEFAULT_LIGHT_PACK_ID
let _modePref = 'auto'
let _effectiveMode = 'light'
let _mediaListenerInstalled = false
const _listeners = new Set()

// 延迟加载 Tauri window 模块，Web 构建不会真正拉取
let _tauriWindowModule = null
async function getTauriCurrentWindow() {
  if (!isTauriRuntime()) return null
  if (_tauriWindowModule === false) return null
  if (!_tauriWindowModule) {
    try {
      _tauriWindowModule = await import('@tauri-apps/api/window')
    } catch (_) {
      _tauriWindowModule = false
      return null
    }
  }
  try {
    return _tauriWindowModule.getCurrentWindow()
  } catch (_) {
    return null
  }
}

async function syncTauriTitleBar(theme) {
  const win = await getTauriCurrentWindow()
  if (!win || typeof win.setTheme !== 'function') return
  try {
    await win.setTheme(theme === 'dark' ? 'dark' : 'light')
  } catch (_) {
    // 某些 WebView2 版本或未授权时会抛错，静默忽略
  }
}

function getSystemMode() {
  if (typeof window === 'undefined' || !window.matchMedia) return 'light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function resolveEffectiveMode(pack, modePref) {
  if (modePref === 'light' || modePref === 'dark') return modePref
  if (modePref === 'system') return getSystemMode()
  return pack?.defaultMode === 'dark' ? 'dark' : 'light'
}

function buildAtmosphereBackdrop(pack, pal, mode) {
  const pattern = pack?.atmosphere?.pattern || 'none'
  if (pattern === 'radial_wash') {
    return {
      image: [
        `radial-gradient(760px 300px at 50% -6%, color-mix(in srgb, ${pal.brand} ${mode === 'dark' ? '13%' : '8.5%'}, transparent), transparent 72%)`,
        `radial-gradient(460px 260px at 88% 8%, color-mix(in srgb, ${pal.subtle} ${mode === 'dark' ? '36%' : '45%'}, transparent), transparent 70%)`,
      ].join(', '),
      size: 'auto',
    }
  }
  if (pattern === 'dot_grid') {
    return {
      image: mode === 'dark'
        ? 'radial-gradient(rgba(255, 255, 255, 0.06) 1px, transparent 1px)'
        : 'radial-gradient(rgba(0, 0, 0, 0.055) 1px, transparent 1px)',
      size: '22px 22px',
    }
  }
  if (pattern === 'paper_grain') {
    return {
      image: [
        `radial-gradient(720px 320px at 50% 6%, color-mix(in srgb, ${pal.brand} ${mode === 'dark' ? '7%' : '4.5%'}, transparent), transparent 74%)`,
        `radial-gradient(640px 280px at 50% 92%, color-mix(in srgb, ${pal.subtle} ${mode === 'dark' ? '35%' : '58%'}, transparent), transparent 76%)`,
      ].join(', '),
      size: 'auto',
    }
  }
  return { image: 'none', size: 'auto' }
}

function buildShadows(pack, mode) {
  const shadowStyle = pack?.atmosphere?.shadowStyle || 'diffused'
  const spec = pack?.atmosphere?.specularTop !== false
    ? (mode === 'dark' ? 'inset 0 1px 0 rgba(255, 255, 255, 0.06), ' : 'inset 0 1px 0 rgba(255, 255, 255, 0.85), ')
    : ''
  if (shadowStyle === 'none') {
    return {
      sm: 'none',
      md: 'none',
      lg: mode === 'dark' ? '0 8px 24px rgba(0, 0, 0, 0.45)' : '0 4px 16px rgba(0, 0, 0, 0.06)',
    }
  }
  if (shadowStyle === 'crisp') {
    return {
      sm: mode === 'dark'
        ? `${spec}0 1px 2px rgba(0, 0, 0, 0.5)`
        : `${spec}0 1px 2px rgba(15, 17, 21, 0.05)`,
      md: mode === 'dark'
        ? `${spec}0 6px 20px -8px rgba(0, 0, 0, 0.65)`
        : `${spec}0 4px 14px -6px rgba(15, 17, 21, 0.10)`,
      lg: mode === 'dark'
        ? `${spec}0 16px 40px -14px rgba(0, 0, 0, 0.78)`
        : `${spec}0 12px 32px -12px rgba(15, 17, 21, 0.14)`,
    }
  }
  return {
    sm: mode === 'dark'
      ? `${spec}0 1px 3px rgba(0, 0, 0, 0.36)`
      : `${spec}0 1px 3px rgba(20, 20, 19, 0.04)`,
    md: mode === 'dark'
      ? `${spec}0 8px 24px -10px rgba(0, 0, 0, 0.55)`
      : `${spec}0 6px 20px -10px rgba(32, 26, 20, 0.09)`,
    lg: mode === 'dark'
      ? `${spec}0 18px 46px -14px rgba(0, 0, 0, 0.72)`
      : `${spec}0 16px 40px -14px rgba(32, 26, 20, 0.13)`,
  }
}

function applyThemeToDom(pack, mode) {
  if (typeof document === 'undefined') return
  const html = document.documentElement
  const pal = mode === 'dark' ? pack.dark : pack.light
  const ctaBg = pal.ctaMode === 'accent' ? pal.brand : pal.ink1
  const ctaFg = suggestReadableInk(ctaBg)
  const brandFg = suggestReadableInk(pal.brand)
  const backdrop = buildAtmosphereBackdrop(pack, pal, mode)
  const shadows = buildShadows(pack, mode)

  const navLayout = pack.layout?.nav || 'left_rail'
  const atmosphere = pack.atmosphere?.pattern || 'none'
  const shadowStyle = pack.atmosphere?.shadowStyle || 'diffused'
  const ctaMode = pal.ctaMode || 'ink'

  html.dataset.theme = mode
  html.dataset.themePack = pack.id
  html.dataset.navLayout = navLayout
  html.dataset.atmosphere = atmosphere
  html.dataset.shadowStyle = shadowStyle
  html.dataset.ctaMode = ctaMode

  const accentHover = `color-mix(in srgb, ${pal.brand} 84%, ${mode === 'dark' ? '#FFFFFF' : '#000000'})`
  const accentMuted = `color-mix(in srgb, ${pal.brand} ${mode === 'dark' ? '18%' : '12%'}, transparent)`
  const borderSecondary = `color-mix(in srgb, ${pal.hairline} 60%, transparent)`
  const borderFocus = `color-mix(in srgb, ${pal.brand} 52%, transparent)`
  const bgHover = `color-mix(in srgb, ${pal.ink1} ${mode === 'dark' ? '7%' : '4.5%'}, transparent)`

  const vars = {
    '--bg-sidebar': pal.sidebar,
    '--bg-primary': pal.canvas,
    '--bg-secondary': pal.elevated,
    '--bg-tertiary': pal.subtle,
    '--bg-card': pal.elevated,
    '--bg-card-hover': `color-mix(in srgb, ${pal.elevated} 88%, ${pal.subtle})`,
    '--bg-glass': pal.subtle,
    '--bg-glass-hover': `color-mix(in srgb, ${pal.subtle} 76%, ${pal.hairline})`,
    '--bg-hover': bgHover,
    '--bg-active': accentMuted,

    '--border-primary': pal.hairline,
    '--border-secondary': borderSecondary,
    '--border': pal.hairline,
    '--border-focus': borderFocus,

    '--text-primary': pal.ink1,
    '--text-secondary': pal.ink2,
    '--text-tertiary': pal.ink3,
    '--text-inverse': brandFg,

    '--accent': pal.brand,
    '--primary': pal.brand,
    '--accent-hover': accentHover,
    '--accent-muted': accentMuted,

    '--cta-bg': ctaBg,
    '--cta-fg': ctaFg,
    '--cta-hover': `color-mix(in srgb, ${ctaBg} 88%, ${mode === 'dark' ? '#FFFFFF' : '#000000'})`,

    '--radius-card': pack.radius?.card || '14px',
    '--radius-md': pack.radius?.control || '9px',
    '--radius-lg': pack.radius?.card || '14px',
    '--radius-composer': pack.radius?.composer || '18px',

    '--font-hero': pack.typography?.heroFont || 'var(--font-sans)',
    '--font-sans': pack.typography?.uiFont || '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
    '--font-mono': pack.typography?.monoFont || '"SF Mono", "JetBrains Mono", Consolas, monospace',

    '--shadow-sm': shadows.sm,
    '--shadow-md': shadows.md,
    '--shadow-lg': shadows.lg,
    '--shadow-glow': `0 0 22px color-mix(in srgb, ${pal.brand} ${mode === 'dark' ? '22%' : '14%'}, transparent)`,

    '--theme-canvas-backdrop': backdrop.image,
    '--theme-canvas-backdrop-size': backdrop.size,

    // Synchronize Switch-First tokens so /apps, /router, /assets, /activity inherit active pack seamlessly
    '--sw-ink': ctaBg,
    '--sw-ink-fg': ctaFg,
    '--sw-ink-hover': `color-mix(in srgb, ${ctaBg} 88%, ${mode === 'dark' ? '#FFFFFF' : '#000000'})`,
    '--sw-surface': pal.elevated,
    '--sw-surface-subtle': pal.subtle,
    '--sw-menu-bg': pal.elevated,
    '--sw-border': pal.hairline,
    '--sw-border-strong': `color-mix(in srgb, ${pal.ink1} ${mode === 'dark' ? '20%' : '16%'}, transparent)`,
    '--sw-shadow-card': shadows.sm,
    '--sw-shadow-hover': shadows.md,
    '--sw-shadow-menu': shadows.lg,
  }

  for (const [k, v] of Object.entries(vars)) {
    html.style.setProperty(k, v)
  }

  try {
    localStorage.setItem(THEME_KEY, mode)
    localStorage.setItem(THEME_PACK_KEY, pack.id)
    localStorage.setItem(THEME_MODE_PREF_KEY, _modePref)
  } catch {
    // ignore storage errors
  }

  syncTauriTitleBar(mode)
}

function notifyListeners() {
  const pack = getActivePack()
  const payload = {
    packId: pack.id,
    pack,
    mode: _effectiveMode,
    modePreference: _modePref,
    navLayout: pack.layout?.nav || 'left_rail',
  }
  for (const cb of _listeners) {
    try { cb(payload) } catch (err) { console.warn('[theme] listener error:', err) }
  }
}

function runWithTransition(fn, opts = {}) {
  const html = typeof document !== 'undefined' ? document.documentElement : null
  const animate = opts.animate !== false
  const reduceMotion = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches

  if (!animate || reduceMotion || !html || typeof document.startViewTransition !== 'function') {
    fn()
    return
  }

  if (opts.origin && Number.isFinite(opts.origin.x) && Number.isFinite(opts.origin.y)) {
    html.style.setProperty('--theme-reveal-x', `${Math.round(opts.origin.x)}px`)
    html.style.setProperty('--theme-reveal-y', `${Math.round(opts.origin.y)}px`)
  } else {
    const toDark = opts.toDark ?? (_effectiveMode === 'dark')
    html.style.setProperty('--theme-reveal-x', toDark ? '0%' : '100%')
    html.style.setProperty('--theme-reveal-y', toDark ? '100%' : '0%')
  }

  try {
    document.startViewTransition(() => { fn() })
  } catch {
    fn()
  }
}

export function initTheme() {
  let savedPackId = null
  let savedModePref = null
  let savedLegacyTheme = null
  try {
    savedPackId = localStorage.getItem(THEME_PACK_KEY)
    savedModePref = localStorage.getItem(THEME_MODE_PREF_KEY)
    savedLegacyTheme = localStorage.getItem(THEME_KEY)
  } catch {
    // ignore
  }

  if (savedPackId && getThemePackById(savedPackId)) {
    _activePackId = savedPackId
  } else if (savedLegacyTheme === 'dark') {
    // 老版本深色用户默认迁入极简精密（深色默认）
    _activePackId = DEFAULT_DARK_PACK_ID
  } else if (!savedLegacyTheme && !savedModePref && getSystemMode() === 'dark') {
    // 全新安装且系统处于深色模式时直接对齐深色默认包，彻底消除首屏黑白闪烁
    _activePackId = DEFAULT_DARK_PACK_ID
  } else {
    // 新用户（浅色系统）与老版本浅色用户默认启用温润纸墨
    _activePackId = DEFAULT_LIGHT_PACK_ID
  }

  _modePref = VALID_MODE_PREFS.has(savedModePref) ? savedModePref : 'auto'

  const pack = getActivePack()
  _effectiveMode = resolveEffectiveMode(pack, _modePref)
  applyThemeToDom(pack, _effectiveMode)

  if (!_mediaListenerInstalled && typeof window !== 'undefined' && window.matchMedia) {
    _mediaListenerInstalled = true
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onSystemChange = () => {
      if (_modePref !== 'system') return
      const activePack = getActivePack()
      const next = resolveEffectiveMode(activePack, 'system')
      if (next !== _effectiveMode) {
        _effectiveMode = next
        applyThemeToDom(activePack, _effectiveMode)
        notifyListeners()
      }
    }
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onSystemChange)
    else if (typeof mq.addListener === 'function') mq.addListener(onSystemChange)
  }
}

export function toggleTheme(onApply, origin) {
  const pack = getActivePack()
  const current = _effectiveMode || document.documentElement?.dataset?.theme || 'light'
  const next = current === 'dark' ? 'light' : 'dark'

  runWithTransition(() => {
    _modePref = next
    _effectiveMode = next
    applyThemeToDom(pack, _effectiveMode)
    if (typeof onApply === 'function') onApply(next)
    notifyListeners()
  }, { animate: true, toDark: next === 'dark', origin })

  return next
}

export function getTheme() {
  return _effectiveMode || (typeof document !== 'undefined' ? document.documentElement.dataset.theme : null) || 'light'
}

export function getActivePackId() {
  return _activePackId
}

export function getActivePack() {
  return getThemePackById(_activePackId) || BUILTIN_THEME_PACKS[0]
}

export function getThemeModePreference() {
  return _modePref
}

export function setThemePack(packId, opts = {}) {
  const pack = getThemePackById(packId)
  if (!pack) return false

  const nextPref = VALID_MODE_PREFS.has(opts.mode) ? opts.mode : _modePref
  const nextEffective = resolveEffectiveMode(pack, nextPref)

  runWithTransition(() => {
    _activePackId = pack.id
    _modePref = nextPref
    _effectiveMode = nextEffective
    applyThemeToDom(pack, _effectiveMode)
    notifyListeners()
  }, { animate: opts.animate !== false, toDark: nextEffective === 'dark', origin: opts.origin })

  return true
}

export function setThemeModePreference(mode, opts = {}) {
  if (!VALID_MODE_PREFS.has(mode)) return false
  const pack = getActivePack()
  const nextEffective = resolveEffectiveMode(pack, mode)

  runWithTransition(() => {
    _modePref = mode
    _effectiveMode = nextEffective
    applyThemeToDom(pack, _effectiveMode)
    notifyListeners()
  }, { animate: opts.animate !== false, toDark: nextEffective === 'dark', origin: opts.origin })

  return true
}

export function onThemeChange(cb) {
  if (typeof cb !== 'function') return () => {}
  _listeners.add(cb)
  return () => _listeners.delete(cb)
}

export function importThemePackJson(text) {
  const parsed = validateThemePack(text)
  if (!parsed.ok) return parsed

  let packId = parsed.pack.id
  if (isBuiltinThemePack(packId)) {
    packId = `${packId}_custom`
  }

  const imported = {
    ...parsed.pack,
    id: packId,
    source: parsed.pack.source === 'builtin' ? 'local_import' : parsed.pack.source,
    updatedAtMs: Date.now(),
  }

  upsertCustomThemePack(imported)
  setThemePack(imported.id, { mode: 'auto', animate: true })
  return { ok: true, pack: imported, warnings: parsed.warnings }
}

export function exportActiveThemePackJson() {
  return JSON.stringify(getActivePack(), null, 2)
}

export function deleteCustomThemePack(id) {
  if (!id || isBuiltinThemePack(id)) return false
  const removed = removeCustomThemePack(id)
  if (!removed) return false

  if (_activePackId === id) {
    setThemePack(DEFAULT_LIGHT_PACK_ID, { mode: 'auto', animate: true })
  } else {
    notifyListeners()
  }
  return true
}

export { getAllThemePacks }
