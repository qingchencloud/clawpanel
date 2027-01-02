/**
 * ClawPanel 声明式主题与布局包协议（100% 兼容 xtclaw `claw-ui-pack-v1`）
 *
 * - 内置 8 套官方设计室主题包（与心甜Claw完全同步，支持 `.clawtheme.json` 双向导入/导出）
 * - 严格沙盒校验器：拦截脚本、外链、非法 CSS 注入，并内置 WCAG 2.1 对比度保底
 * - 支持自定义导入主题包持久化至 localStorage (`clawpanel_custom_theme_packs_v1`)
 */

export const THEME_PACK_SCHEMA_VERSION = 'claw-ui-pack-v1'
export const MAX_THEME_PACK_BYTES = 64 * 1024
export const CUSTOM_PACKS_STORAGE_KEY = 'clawpanel_custom_theme_packs_v1'

export const VALID_NAV_LAYOUTS = ['left_rail', 'floating_island', 'top_bar', 'compact_dock']
export const VALID_STAGE_STYLES = ['focal_center', 'editorial_left', 'command_spotlight', 'classic_bottom']
export const VALID_MESSAGE_STYLES = ['editorial_doc', 'tactile_cards', 'minimal_terminal']
export const VALID_CANVAS_FRAMES = ['seamless', 'inset']
export const VALID_ATMOSPHERE_PATTERNS = ['none', 'radial_wash', 'dot_grid', 'paper_grain']
export const VALID_SHADOW_STYLES = ['diffused', 'crisp', 'none']
export const VALID_TRANSITIONS = ['ink_ripple', 'curtain_sweep', 'prism_iris', 'instant']
export const VALID_SOURCES = [
  'builtin',
  'market_free',
  'purchase',
  'org_grant',
  'ai_generated',
  'local_import',
]

export const BUILTIN_THEME_PACKS = Object.freeze([
  {
    schema: 'claw-ui-pack-v1',
    id: 'paper_ink',
    name: '温润纸墨',
    tag: '浅色默认',
    badge: '推荐浅色默认 · 温润纸墨',
    description: '暖白纸感，久看不累',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'light',
    dot: '#CC6A3D',
    layout: {
      nav: 'left_rail',
      stage: 'focal_center',
      messageStyle: 'editorial_doc',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "STZhongsong", "Georgia", serif',
      uiFont: '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", "Cascadia Code", Consolas, monospace',
      heroSize: '30px',
      heroWeight: 600,
      heroTracking: '-0.015em',
    },
    radius: {
      composer: '20px',
      card: '14px',
      control: '9px',
    },
    atmosphere: {
      pattern: 'none',
      shadowStyle: 'diffused',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'ink_ripple',
    },
    light: {
      sidebar: '#F2EFE9',
      canvas: '#FAF9F5',
      elevated: '#FFFFFF',
      subtle: '#EFEAE1',
      hairline: '#E6DFD8',
      ink1: '#141413',
      ink2: '#4A4945',
      ink3: '#7A776F',
      brand: '#CC6A3D',
      ctaMode: 'accent',
    },
    dark: {
      sidebar: '#131210',
      canvas: '#181715',
      elevated: '#22201D',
      subtle: '#282521',
      hairline: '#322E29',
      ink1: '#FAF9F5',
      ink2: '#C2BEB5',
      ink3: '#8B867D',
      brand: '#D98057',
      ctaMode: 'accent',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'linear_precision',
    name: '极简精密',
    tag: '深色默认',
    badge: '推荐深色默认 · 精密仪器',
    description: '炭黑高质感，专注高效',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'dark',
    dot: '#5E6AD2',
    layout: {
      nav: 'left_rail',
      stage: 'focal_center',
      messageStyle: 'editorial_doc',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      uiFont: '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", "Cascadia Code", Consolas, monospace',
      heroSize: '28px',
      heroWeight: 600,
      heroTracking: '-0.03em',
    },
    radius: {
      composer: '13px',
      card: '10px',
      control: '7px',
    },
    atmosphere: {
      pattern: 'radial_wash',
      shadowStyle: 'crisp',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'curtain_sweep',
    },
    light: {
      sidebar: '#F4F5F7',
      canvas: '#FBFBFC',
      elevated: '#FFFFFF',
      subtle: '#ECEEF2',
      hairline: '#E2E5EB',
      ink1: '#0F1115',
      ink2: '#4A505C',
      ink3: '#7D8492',
      brand: '#5E6AD2',
      ctaMode: 'ink',
    },
    dark: {
      sidebar: '#0B0C0E',
      canvas: '#101113',
      elevated: '#17181B',
      subtle: '#1E2025',
      hairline: '#23252A',
      ink1: '#F7F8F8',
      ink2: '#B8C0CC',
      ink3: '#727883',
      brand: '#7582E8',
      ctaMode: 'ink',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'apple_clarity',
    name: '极净原生',
    tag: '悬浮浮岛',
    badge: '极净原生 · 悬浮双卡布局',
    description: '轻盈浮岛，柔光通透',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'light',
    dot: '#0071E3',
    layout: {
      nav: 'floating_island',
      stage: 'focal_center',
      messageStyle: 'tactile_cards',
      canvasFrame: 'inset',
    },
    typography: {
      heroFont: '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Microsoft YaHei UI", sans-serif',
      uiFont: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"SF Mono", "JetBrains Mono", Consolas, monospace',
      heroSize: '30px',
      heroWeight: 600,
      heroTracking: '-0.022em',
    },
    radius: {
      composer: '22px',
      card: '16px',
      control: '10px',
    },
    atmosphere: {
      pattern: 'none',
      shadowStyle: 'diffused',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'prism_iris',
    },
    light: {
      sidebar: '#ECECEF',
      canvas: '#FFFFFF',
      elevated: '#FFFFFF',
      subtle: '#F2F2F7',
      hairline: '#E4E4E8',
      ink1: '#1D1D1F',
      ink2: '#515154',
      ink3: '#86868B',
      brand: '#0071E3',
      ctaMode: 'ink',
    },
    dark: {
      sidebar: '#0E0E10',
      canvas: '#1C1C1E',
      elevated: '#262629',
      subtle: '#2C2C2E',
      hairline: '#343438',
      ink1: '#F5F5F7',
      ink2: '#AEAEB2',
      ink3: '#828287',
      brand: '#2997FF',
      ctaMode: 'ink',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'raycast_cockpit',
    name: '深夜指挥舱',
    tag: '命令舞台',
    badge: '效率指挥台 · 快捷键聚焦舞台',
    description: '深邃暗黑，快捷掌控',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'dark',
    dot: '#FF6B3D',
    layout: {
      nav: 'left_rail',
      stage: 'command_spotlight',
      messageStyle: 'minimal_terminal',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      uiFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", "Cascadia Code", Consolas, monospace',
      heroSize: '27px',
      heroWeight: 600,
      heroTracking: '-0.02em',
    },
    radius: {
      composer: '14px',
      card: '10px',
      control: '8px',
    },
    atmosphere: {
      pattern: 'radial_wash',
      shadowStyle: 'crisp',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'curtain_sweep',
    },
    light: {
      sidebar: '#EFEFF1',
      canvas: '#F7F7F8',
      elevated: '#FFFFFF',
      subtle: '#E8E9EC',
      hairline: '#E0E1E5',
      ink1: '#111214',
      ink2: '#4A4D55',
      ink3: '#7A7E87',
      brand: '#E5532D',
      ctaMode: 'ink',
    },
    dark: {
      sidebar: '#07080A',
      canvas: '#0D0E10',
      elevated: '#141517',
      subtle: '#1B1D20',
      hairline: '#242728',
      ink1: '#F4F4F6',
      ink2: '#B9BABE',
      ink3: '#76787D',
      brand: '#FF6B3D',
      ctaMode: 'ink',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'forest_sage',
    name: '森屿松影',
    tag: '全天护眼',
    badge: '全天护眼 · 自然松绿双态',
    description: '柔雾茶白，舒适护眼',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'light',
    dot: '#2B7A57',
    layout: {
      nav: 'left_rail',
      stage: 'focal_center',
      messageStyle: 'editorial_doc',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "STZhongsong", "Georgia", serif',
      uiFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", Consolas, monospace',
      heroSize: '30px',
      heroWeight: 600,
      heroTracking: '-0.012em',
    },
    radius: {
      composer: '18px',
      card: '14px',
      control: '9px',
    },
    atmosphere: {
      pattern: 'radial_wash',
      shadowStyle: 'diffused',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'ink_ripple',
    },
    light: {
      sidebar: '#EAF0EC',
      canvas: '#F4F7F4',
      elevated: '#FCFEFC',
      subtle: '#E3ECE6',
      hairline: '#D5E0D9',
      ink1: '#15241C',
      ink2: '#42594C',
      ink3: '#6E8578',
      brand: '#2B7A57',
      ctaMode: 'accent',
    },
    dark: {
      sidebar: '#0B110E',
      canvas: '#101814',
      elevated: '#16211C',
      subtle: '#1D2B24',
      hairline: '#24352C',
      ink1: '#ECF5F0',
      ink2: '#A9C2B5',
      ink3: '#708B7E',
      brand: '#3ECF8E',
      ctaMode: 'accent',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'swiss_poster',
    name: '瑞士海报',
    tag: '顶部导航',
    badge: '建筑极简 · 顶部通栏导航布局',
    description: '顶部导航，黑白极简',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'light',
    dot: '#111111',
    layout: {
      nav: 'top_bar',
      stage: 'editorial_left',
      messageStyle: 'minimal_terminal',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      uiFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", Consolas, monospace',
      heroSize: '30px',
      heroWeight: 700,
      heroTracking: '-0.035em',
    },
    radius: {
      composer: '8px',
      card: '6px',
      control: '5px',
    },
    atmosphere: {
      pattern: 'dot_grid',
      shadowStyle: 'none',
      specularTop: false,
    },
    transition: {
      defaultEffect: 'curtain_sweep',
    },
    light: {
      sidebar: '#FAFAFA',
      canvas: '#FFFFFF',
      elevated: '#FFFFFF',
      subtle: '#F2F2F2',
      hairline: '#E5E5E5',
      ink1: '#000000',
      ink2: '#444444',
      ink3: '#757575',
      brand: '#111111',
      ctaMode: 'ink',
    },
    dark: {
      sidebar: '#000000',
      canvas: '#060606',
      elevated: '#0F0F0F',
      subtle: '#181818',
      hairline: '#262626',
      ink1: '#FFFFFF',
      ink2: '#B5B5B5',
      ink3: '#7A7A7A',
      brand: '#FFFFFF',
      ctaMode: 'ink',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'indigo_atelier',
    name: '星海工坊',
    tag: '商务轻奢',
    badge: '商务轻奢 · 冰瓷靛紫',
    description: '冰蓝靛紫，沉稳商务',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'dark',
    dot: '#6366F1',
    layout: {
      nav: 'left_rail',
      stage: 'focal_center',
      messageStyle: 'tactile_cards',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      uiFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", Consolas, monospace',
      heroSize: '29px',
      heroWeight: 600,
      heroTracking: '-0.024em',
    },
    radius: {
      composer: '16px',
      card: '12px',
      control: '8px',
    },
    atmosphere: {
      pattern: 'radial_wash',
      shadowStyle: 'diffused',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'prism_iris',
    },
    light: {
      sidebar: '#EFF2F9',
      canvas: '#F7F9FD',
      elevated: '#FFFFFF',
      subtle: '#E8EDF7',
      hairline: '#DCE3F0',
      ink1: '#141B34',
      ink2: '#465273',
      ink3: '#7A85A3',
      brand: '#4F46E5',
      ctaMode: 'accent',
    },
    dark: {
      sidebar: '#0B0D18',
      canvas: '#101322',
      elevated: '#171B2E',
      subtle: '#1F243C',
      hairline: '#272D4B',
      ink1: '#F1F4FF',
      ink2: '#B5BFE0',
      ink3: '#7A85AD',
      brand: '#818CF8',
      ctaMode: 'accent',
    },
  },
  {
    schema: 'claw-ui-pack-v1',
    id: 'warm_atelier',
    name: '暖咖手账',
    tag: '极简Dock',
    badge: '写作空间 · 左侧极简图标 Dock',
    description: '极简图标栏，宽屏写作',
    author: '官方设计室',
    version: '1.0.0',
    source: 'builtin',
    defaultMode: 'light',
    dot: '#9A5B36',
    layout: {
      nav: 'compact_dock',
      stage: 'editorial_left',
      messageStyle: 'editorial_doc',
      canvasFrame: 'seamless',
    },
    typography: {
      heroFont: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "STZhongsong", "Georgia", serif',
      uiFont: '"Inter", -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif',
      monoFont: '"JetBrains Mono", "SF Mono", Consolas, monospace',
      heroSize: '31px',
      heroWeight: 600,
      heroTracking: '-0.015em',
    },
    radius: {
      composer: '16px',
      card: '12px',
      control: '9px',
    },
    atmosphere: {
      pattern: 'none',
      shadowStyle: 'diffused',
      specularTop: true,
    },
    transition: {
      defaultEffect: 'ink_ripple',
    },
    light: {
      sidebar: '#EDE5DA',
      canvas: '#F7F2EA',
      elevated: '#FDFBF8',
      subtle: '#EAE0D3',
      hairline: '#DDD2C4',
      ink1: '#281C14',
      ink2: '#5E4B3E',
      ink3: '#8C7869',
      brand: '#9A5B36',
      ctaMode: 'accent',
    },
    dark: {
      sidebar: '#14100D',
      canvas: '#1A1512',
      elevated: '#241D19',
      subtle: '#2D241F',
      hairline: '#362C25',
      ink1: '#F7EFE6',
      ink2: '#C7B8A8',
      ink3: '#948474',
      brand: '#DDA15E',
      ctaMode: 'accent',
    },
  },
])

const BUILTIN_ID_SET = new Set(BUILTIN_THEME_PACKS.map((p) => p.id))

const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/
const RGB_COLOR_RE = /^rgba?\(\s*([^)]+)\s*\)$/i
const HSL_COLOR_RE = /^hsla?\(\s*([^)]+)\s*\)$/i
const PACK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/
const PX_VALUE_RE = /^\d{1,2}(\.\d+)?px$/
const TRACKING_RE = /^-?\d+(\.\d+)?(em|px)$/
// 纯字体族名称字符白名单：阻断圆括号/冒号/斜杠等 CSS 函数（如 var() / image-set() / url()）
const SAFE_FONT_STACK_RE = /^[a-zA-Z0-9\s,"'_\-.\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/

const FORBIDDEN_SNIPPETS = [
  '<script',
  '</script',
  'javascript:',
  'expression(',
  'url(',
  'image-set(',
  '@import',
  'behavior:',
  'data:text/html',
]

function hasForbiddenMarkupOrCss(value) {
  const lower = String(value || '').toLowerCase()
  for (const snippet of FORBIDDEN_SNIPPETS) {
    if (lower.includes(snippet)) return true
  }
  return false
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)))
}

function clampUnit(n) {
  return Math.max(0, Math.min(1, n))
}

function parseRgbChannel(token) {
  const raw = String(token || '').trim()
  if (/^\d+(?:\.\d+)?%$/.test(raw)) {
    const pct = Number(raw.slice(0, -1))
    return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? clampByte((pct / 100) * 255) : null
  }
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw)
    return Number.isFinite(num) && num >= 0 && num <= 255 ? clampByte(num) : null
  }
  return null
}

function parseAlphaToken(token) {
  if (token === undefined || token === null || token === '') return 1
  const raw = String(token).trim()
  if (/^\d+(?:\.\d+)?%$/.test(raw)) {
    const pct = Number(raw.slice(0, -1))
    return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? clampUnit(pct / 100) : null
  }
  if (/^(?:0|1|0?\.\d+|1\.0+)$/.test(raw)) {
    const num = Number(raw)
    return Number.isFinite(num) && num >= 0 && num <= 1 ? clampUnit(num) : null
  }
  return null
}

function parseHueDegrees(token) {
  const raw = String(token || '').trim().toLowerCase()
  const m = raw.match(/^(-?\d+(?:\.\d+)?)(deg|rad|turn)?$/)
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num)) return null
  const unit = m[2] || 'deg'
  if (unit === 'rad') return (num * 180) / Math.PI
  if (unit === 'turn') return num * 360
  return num
}

function parsePercentage(token) {
  const raw = String(token || '').trim()
  if (!/^\d+(?:\.\d+)?%$/.test(raw)) return null
  const val = Number(raw.slice(0, -1))
  return Number.isFinite(val) && val >= 0 && val <= 100 ? val : null
}

function hslToRgb(hDeg, sPct, lPct) {
  const h = (((hDeg % 360) + 360) % 360) / 360
  const s = Math.max(0, Math.min(100, sPct)) / 100
  const l = Math.max(0, Math.min(100, lPct)) / 100
  if (s === 0) {
    const v = clampByte(l * 255)
    return [v, v, v]
  }
  const hue2rgb = (p, q, t) => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [
    clampByte(hue2rgb(p, q, h + 1 / 3) * 255),
    clampByte(hue2rgb(p, q, h) * 255),
    clampByte(hue2rgb(p, q, h - 1 / 3) * 255),
  ]
}

function splitCssColorArgs(body) {
  const text = String(body || '').trim()
  if (!text) return null
  if (text.includes(',')) {
    const parts = text.split(',').map((s) => s.trim())
    if (parts.length !== 3 && parts.length !== 4) return null
    return { channels: parts.slice(0, 3), alpha: parts[3] }
  }
  const slashIdx = text.indexOf('/')
  const left = slashIdx >= 0 ? text.slice(0, slashIdx).trim() : text
  const right = slashIdx >= 0 ? text.slice(slashIdx + 1).trim() : undefined
  if (slashIdx >= 0 && !right) return null
  const channels = left.split(/\s+/).filter(Boolean)
  if (channels.length !== 3) return null
  return { channels, alpha: right }
}

/**
 * 统一解析任意合法 CSS 颜色（#RGB / #RGBA / #RRGGBB / #RRGGBBAA / rgb() / rgba() / hsl() / hsla()）为 RGBA 对象。
 * @param {string} raw
 * @returns {{ r: number, g: number, b: number, a: number } | null}
 */
export function parseCssColorToRgba(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return null

  if (HEX_COLOR_RE.test(trimmed)) {
    const clean = trimmed.slice(1)
    if (clean.length === 3 || clean.length === 4) {
      const r = parseInt(clean[0] + clean[0], 16)
      const g = parseInt(clean[1] + clean[1], 16)
      const b = parseInt(clean[2] + clean[2], 16)
      const a = clean.length === 4 ? parseInt(clean[3] + clean[3], 16) / 255 : 1
      return { r, g, b, a }
    }
    if (clean.length === 6 || clean.length === 8) {
      const r = parseInt(clean.slice(0, 2), 16)
      const g = parseInt(clean.slice(2, 4), 16)
      const b = parseInt(clean.slice(4, 6), 16)
      const a = clean.length === 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1
      return { r, g, b, a }
    }
    return null
  }

  const rgbMatch = trimmed.match(RGB_COLOR_RE)
  if (rgbMatch) {
    const parsed = splitCssColorArgs(rgbMatch[1])
    if (!parsed) return null
    const r = parseRgbChannel(parsed.channels[0])
    const g = parseRgbChannel(parsed.channels[1])
    const b = parseRgbChannel(parsed.channels[2])
    const a = parseAlphaToken(parsed.alpha)
    if (r === null || g === null || b === null || a === null) return null
    return { r, g, b, a }
  }

  const hslMatch = trimmed.match(HSL_COLOR_RE)
  if (hslMatch) {
    const parsed = splitCssColorArgs(hslMatch[1])
    if (!parsed) return null
    const h = parseHueDegrees(parsed.channels[0])
    const s = parsePercentage(parsed.channels[1])
    const l = parsePercentage(parsed.channels[2])
    const a = parseAlphaToken(parsed.alpha)
    if (h === null || s === null || l === null || a === null) return null
    const [r, g, b] = hslToRgb(h, s, l)
    return { r, g, b, a }
  }

  return null
}

function formatHexByte(n) {
  return clampByte(n).toString(16).toUpperCase().padStart(2, '0')
}

function compositeOver(fg, bg) {
  const a = clampUnit(fg.a)
  const bgA = clampUnit(bg?.a ?? 1)
  if (a >= 0.999) return { r: fg.r, g: fg.g, b: fg.b, a: 1 }
  return {
    r: fg.r * a + (bg?.r ?? 255) * bgA * (1 - a),
    g: fg.g * a + (bg?.g ?? 255) * bgA * (1 - a),
    b: fg.b * a + (bg?.b ?? 255) * bgA * (1 - a),
    a: 1,
  }
}

export function isValidCssColor(raw) {
  return parseCssColorToRgba(raw) !== null
}

export function normalizeColor(raw) {
  const rgba = parseCssColorToRgba(raw)
  if (!rgba) return String(raw || '').trim()
  if (rgba.a >= 0.999) {
    return `#${formatHexByte(rgba.r)}${formatHexByte(rgba.g)}${formatHexByte(rgba.b)}`
  }
  const alphaStr = Number(rgba.a.toFixed(3)).toString()
  return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${alphaStr})`
}

export function relativeLuminance(color, backdropColor = null) {
  const rgba = parseCssColorToRgba(color)
  if (!rgba) return null
  const bgRgba = backdropColor ? parseCssColorToRgba(backdropColor) : { r: 255, g: 255, b: 255, a: 1 }
  const solid = rgba.a < 0.999 ? compositeOver(rgba, bgRgba || { r: 255, g: 255, b: 255, a: 1 }) : rgba
  const [r, g, b] = [solid.r, solid.g, solid.b].map((ch) => {
    const s = ch / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function computeContrastRatio(bgColor, fgColor, fallbackBackdrop = '#FFFFFF') {
  const bgRgba = parseCssColorToRgba(bgColor)
  const fgRgba = parseCssColorToRgba(fgColor)
  if (!bgRgba || !fgRgba) return null
  const base = parseCssColorToRgba(fallbackBackdrop) || { r: 255, g: 255, b: 255, a: 1 }
  const solidBg = compositeOver(bgRgba, base)
  const solidFg = compositeOver(fgRgba, solidBg)
  const l1 = relativeLuminance(`rgb(${Math.round(solidBg.r)}, ${Math.round(solidBg.g)}, ${Math.round(solidBg.b)})`)
  const l2 = relativeLuminance(`rgb(${Math.round(solidFg.r)}, ${Math.round(solidFg.g)}, ${Math.round(solidFg.b)})`)
  if (l1 === null || l2 === null) return null
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

export function suggestReadableInk(bgColor, fallbackBackdrop = '#FFFFFF') {
  const cDark = computeContrastRatio(bgColor, '#111113', fallbackBackdrop)
  const cLight = computeContrastRatio(bgColor, '#FFFFFF', fallbackBackdrop)
  if (cDark === null || cLight === null) return '#FFFFFF'
  return cDark >= cLight ? '#111113' : '#FFFFFF'
}

/**
 * 获取本地化后的主题包展示元数据（按 pack.id 映射 sw.themePack_*，缺失时安全回退原字段）
 */
export function getLocalizedThemePackMeta(pack, translateFn) {
  if (!pack || typeof pack !== 'object') {
    return { name: '', tag: '', badge: '', description: '', author: '' }
  }
  const safeT = (key, fallback) => {
    if (typeof translateFn !== 'function' || !key) return fallback
    try {
      const val = translateFn(key)
      return val && val !== key ? val : fallback
    } catch {
      return fallback
    }
  }
  const isBuiltin = BUILTIN_ID_SET.has(pack.id)
  if (!isBuiltin) {
    return {
      name: pack.name || '',
      tag: pack.tag || safeT('sw.themePackCustomBadge', 'Custom'),
      badge: pack.badge || pack.name || '',
      description: pack.description || pack.name || '',
      author: pack.author || 'Custom',
    }
  }
  return {
    name: safeT(`sw.themePack_${pack.id}_name`, pack.name),
    tag: safeT(`sw.themePack_${pack.id}_tag`, pack.tag),
    badge: safeT(`sw.themePack_${pack.id}_badge`, pack.badge || pack.name),
    description: safeT(`sw.themePack_${pack.id}_desc`, pack.description),
    author: safeT('sw.themePackOfficialAuthor', pack.author),
  }
}

function sanitizeSafeText(raw, maxLen) {
  if (typeof raw !== 'string') return null
  const stripped = raw.replace(/[<>`]/g, '').trim()
  if (!stripped || stripped.length > maxLen) return null
  if (hasForbiddenMarkupOrCss(stripped)) return null
  return stripped
}

function sanitizeFontStack(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length > 240 || hasForbiddenMarkupOrCss(trimmed)) return null
  if (!SAFE_FONT_STACK_RE.test(trimmed)) return null
  return trimmed
}

function validateModePalette(raw, label, warnings) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return `${label} palette must be an object`
  }
  const fields = ['sidebar', 'canvas', 'elevated', 'subtle', 'hairline', 'ink1', 'ink2', 'ink3', 'brand']
  const opaqueFields = new Set(['sidebar', 'canvas', 'elevated', 'ink1', 'brand'])
  const out = {}
  for (const field of fields) {
    const val = raw[field]
    const rgba = parseCssColorToRgba(val)
    if (!rgba) {
      return `${label} palette has invalid color for "${field}"`
    }
    if (opaqueFields.has(field) && rgba.a < 0.8) {
      return `${label} palette "${field}" must be opaque (alpha >= 0.8)`
    }
    if (!opaqueFields.has(field) && field !== 'hairline' && rgba.a < 0.4) {
      return `${label} palette "${field}" cannot be transparent`
    }
    if (field === 'hairline' && rgba.a <= 0) {
      return `${label} palette "hairline" cannot be fully transparent`
    }
    out[field] = normalizeColor(val)
  }
  out.ctaMode = raw.ctaMode === 'accent' ? 'accent' : 'ink'

  const backdrop = label === 'dark' ? '#101113' : '#FAF9F5'
  const canvasRatio = computeContrastRatio(out.canvas, out.ink1, backdrop)
  const elevatedRatio = computeContrastRatio(out.elevated, out.ink1, backdrop)
  if ((canvasRatio !== null && canvasRatio < 4.5) || (elevatedRatio !== null && elevatedRatio < 4.5)) {
    const worst = Math.min(canvasRatio ?? 21, elevatedRatio ?? 21)
    warnings.push(`${label} contrast adjusted (${worst.toFixed(1)}:1 -> high readability)`)
    out.ink1 = suggestReadableInk(out.canvas, backdrop)
    if ((computeContrastRatio(out.elevated, out.ink1, backdrop) ?? 21) < 4.5) {
      out.ink1 = suggestReadableInk(out.elevated, backdrop)
    }
  }
  return out
}

/**
 * 严格校验并规范化任意 `claw-ui-pack-v1` 主题包（JSON 字符串或对象）。
 * @param {string | object} raw
 * @returns {{ ok: true, pack: object, warnings: string[] } | { ok: false, error: string }}
 */
export function validateThemePack(raw) {
  let obj = raw
  if (typeof raw === 'string') {
    if (raw.length > MAX_THEME_PACK_BYTES) {
      return { ok: false, error: 'Theme pack exceeds 64KB size limit' }
    }
    if (hasForbiddenMarkupOrCss(raw)) {
      return { ok: false, error: 'Theme pack contains forbidden script or external CSS directive' }
    }
    try {
      obj = JSON.parse(raw)
    } catch {
      return { ok: false, error: 'Invalid JSON syntax' }
    }
  } else {
    let serialized = ''
    try {
      serialized = JSON.stringify(raw ?? null)
    } catch {
      return { ok: false, error: 'Theme pack is not serializable' }
    }
    if (serialized.length > MAX_THEME_PACK_BYTES) {
      return { ok: false, error: 'Theme pack exceeds 64KB size limit' }
    }
    if (hasForbiddenMarkupOrCss(serialized)) {
      return { ok: false, error: 'Theme pack contains forbidden script or external CSS directive' }
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Theme pack root must be a JSON object' }
  }

  if (obj.schema !== THEME_PACK_SCHEMA_VERSION) {
    return { ok: false, error: `Unsupported schema version, expected ${THEME_PACK_SCHEMA_VERSION}` }
  }

  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!PACK_ID_RE.test(id)) {
    return { ok: false, error: 'Invalid pack id (2-64 chars: letters, digits, ._-)' }
  }

  const name = sanitizeSafeText(obj.name, 40)
  if (!name) return { ok: false, error: 'Invalid or unsafe pack name' }

  const tag = sanitizeSafeText(obj.tag ?? '自定义', 18) || '自定义'
  const badge = sanitizeSafeText(obj.badge ?? name, 60) || name
  const description = sanitizeSafeText(obj.description ?? name, 180) || name
  const author = sanitizeSafeText(obj.author ?? 'Custom', 40) || 'Custom'
  const version = sanitizeSafeText(obj.version ?? '1.0.0', 24) || '1.0.0'
  const source = VALID_SOURCES.includes(obj.source) ? obj.source : 'local_import'
  const defaultMode = obj.defaultMode === 'dark' ? 'dark' : 'light'

  const warnings = []
  const light = validateModePalette(obj.light, 'light', warnings)
  if (typeof light === 'string') return { ok: false, error: light }
  const dark = validateModePalette(obj.dark, 'dark', warnings)
  if (typeof dark === 'string') return { ok: false, error: dark }

  const dot = isValidCssColor(obj.dot)
    ? normalizeColor(obj.dot)
    : (defaultMode === 'dark' ? dark.brand : light.brand)

  const rawLayout = obj.layout && typeof obj.layout === 'object' ? obj.layout : {}
  if (rawLayout.nav !== undefined && !VALID_NAV_LAYOUTS.includes(rawLayout.nav)) {
    return { ok: false, error: `Unsupported nav layout: ${String(rawLayout.nav)}` }
  }
  const nav = VALID_NAV_LAYOUTS.includes(rawLayout.nav) ? rawLayout.nav : 'left_rail'
  const stage = VALID_STAGE_STYLES.includes(rawLayout.stage) ? rawLayout.stage : 'focal_center'
  const messageStyle = VALID_MESSAGE_STYLES.includes(rawLayout.messageStyle) ? rawLayout.messageStyle : 'editorial_doc'
  const canvasFrame = VALID_CANVAS_FRAMES.includes(rawLayout.canvasFrame)
    ? rawLayout.canvasFrame
    : (nav === 'floating_island' ? 'inset' : 'seamless')

  const rawTypo = obj.typography && typeof obj.typography === 'object' ? obj.typography : {}
  const defaultUiFont = '"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif'
  const defaultMonoFont = '"JetBrains Mono", "SF Mono", "Cascadia Code", Consolas, monospace'
  const heroFont = sanitizeFontStack(rawTypo.heroFont, defaultUiFont)
  const uiFont = sanitizeFontStack(rawTypo.uiFont, defaultUiFont)
  const monoFont = sanitizeFontStack(rawTypo.monoFont, defaultMonoFont)
  if (!heroFont || !uiFont || !monoFont) {
    return { ok: false, error: 'Typography font stack contains unsafe characters' }
  }
  const heroSize = typeof rawTypo.heroSize === 'string' && PX_VALUE_RE.test(rawTypo.heroSize.trim())
    ? rawTypo.heroSize.trim()
    : '29px'
  const heroWeightNum = Number(rawTypo.heroWeight)
  const heroWeight = Number.isFinite(heroWeightNum) && heroWeightNum >= 300 && heroWeightNum <= 800
    ? Math.round(heroWeightNum)
    : 600
  const heroTracking = typeof rawTypo.heroTracking === 'string' && TRACKING_RE.test(rawTypo.heroTracking.trim())
    ? rawTypo.heroTracking.trim()
    : '-0.02em'

  const rawRadius = obj.radius && typeof obj.radius === 'object' ? obj.radius : {}
  const checkPx = (val, fallback, field) => {
    if (val === undefined || val === null || val === '') return fallback
    if (typeof val !== 'string' || !PX_VALUE_RE.test(val.trim())) {
      return null
    }
    return val.trim()
  }
  const composerRadius = checkPx(rawRadius.composer, '18px', 'composer')
  const cardRadius = checkPx(rawRadius.card, '14px', 'card')
  const controlRadius = checkPx(rawRadius.control, '9px', 'control')
  if (!composerRadius || !cardRadius || !controlRadius) {
    return { ok: false, error: 'Invalid radius px value' }
  }

  const rawAtmos = obj.atmosphere && typeof obj.atmosphere === 'object' ? obj.atmosphere : {}
  if (rawAtmos.pattern !== undefined && !VALID_ATMOSPHERE_PATTERNS.includes(rawAtmos.pattern)) {
    return { ok: false, error: `Unsupported atmosphere pattern: ${String(rawAtmos.pattern)}` }
  }
  if (rawAtmos.shadowStyle !== undefined && !VALID_SHADOW_STYLES.includes(rawAtmos.shadowStyle)) {
    return { ok: false, error: `Unsupported shadowStyle: ${String(rawAtmos.shadowStyle)}` }
  }
  const pattern = VALID_ATMOSPHERE_PATTERNS.includes(rawAtmos.pattern) ? rawAtmos.pattern : 'none'
  const shadowStyle = VALID_SHADOW_STYLES.includes(rawAtmos.shadowStyle) ? rawAtmos.shadowStyle : 'diffused'
  const specularTop = rawAtmos.specularTop !== false

  const rawTx = obj.transition && typeof obj.transition === 'object' ? obj.transition : {}
  const defaultEffect = VALID_TRANSITIONS.includes(rawTx.defaultEffect) ? rawTx.defaultEffect : 'ink_ripple'

  const updatedAtMs = typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs)
    ? Math.round(obj.updatedAtMs)
    : undefined

  return {
    ok: true,
    warnings,
    pack: {
      schema: THEME_PACK_SCHEMA_VERSION,
      id,
      name,
      tag,
      badge,
      description,
      author,
      version,
      source,
      defaultMode,
      dot,
      layout: { nav, stage, messageStyle, canvasFrame },
      typography: { heroFont, uiFont, monoFont, heroSize, heroWeight, heroTracking },
      radius: { composer: composerRadius, card: cardRadius, control: controlRadius },
      atmosphere: { pattern, shadowStyle, specularTop },
      transition: { defaultEffect },
      light,
      dark,
      ...(updatedAtMs ? { updatedAtMs } : {}),
    },
  }
}

export function isBuiltinThemePack(id) {
  return BUILTIN_ID_SET.has(id)
}

export function loadCustomThemePacks() {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(CUSTOM_PACKS_STORAGE_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    const seen = new Set()
    const valid = []
    for (const item of arr) {
      const res = validateThemePack(item)
      if (!res.ok) continue
      const pack = {
        ...res.pack,
        source: res.pack.source === 'builtin' ? 'local_import' : res.pack.source,
      }
      if (BUILTIN_ID_SET.has(pack.id) || seen.has(pack.id)) continue
      seen.add(pack.id)
      valid.push(pack)
    }
    return valid
  } catch {
    return []
  }
}

export function saveCustomThemePacks(packs) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(CUSTOM_PACKS_STORAGE_KEY, JSON.stringify(packs))
  } catch {
    // quota exceeded or disabled storage
  }
}

export function getAllThemePacks() {
  return [...BUILTIN_THEME_PACKS, ...loadCustomThemePacks()]
}

export function getThemePackById(id) {
  if (!id) return BUILTIN_THEME_PACKS[0]
  return getAllThemePacks().find((p) => p.id === id) || null
}

export function upsertCustomThemePack(pack) {
  const existing = loadCustomThemePacks()
  const idx = existing.findIndex((p) => p.id === pack.id)
  const next = [...existing]
  if (idx >= 0) next[idx] = pack
  else next.push(pack)
  saveCustomThemePacks(next)
  return next
}

export function removeCustomThemePack(id) {
  const existing = loadCustomThemePacks()
  const next = existing.filter((p) => p.id !== id)
  if (next.length !== existing.length) {
    saveCustomThemePacks(next)
    return true
  }
  return false
}
