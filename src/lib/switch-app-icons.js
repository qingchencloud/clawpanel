/**
 * 28 款 AI CLI / IDE / 受管引擎专属矢量品牌标识与柔和色标
 * 全部纯内联 SVG，零远程 CDN 依赖，自动适配亮色 / 暗色双主题。
 */

const BRAND_META = {
  'claude-code': {
    color: '#d97757',
    bg: 'rgba(217, 119, 87, 0.12)',
    svg: '<path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>',
  },
  'claude-desktop': {
    color: '#c86a4b',
    bg: 'rgba(200, 106, 75, 0.12)',
    svg: '<rect x="3.5" y="4.5" width="17" height="12" rx="2.5" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 20h7M12 16.5V20" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="10.5" r="2.2" fill="currentColor"/>',
  },
  codex: {
    color: '#10a37f',
    bg: 'rgba(16, 163, 127, 0.12)',
    svg: '<polyline points="7 8 3.5 12 7 16" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><polyline points="17 8 20.5 12 17 16" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><line x1="13.5" y1="6.5" x2="10.5" y2="17.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  },
  chatgpt: {
    color: '#0d9488',
    bg: 'rgba(13, 148, 136, 0.12)',
    svg: '<circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.8"/><path d="M12 4.5v15M4.5 12h15M6.7 6.7l10.6 10.6M17.3 6.7L6.7 17.3" stroke="currentColor" stroke-width="1.25" opacity="0.65"/>',
  },
  'gemini-cli': {
    color: '#4f7cff',
    bg: 'rgba(79, 124, 255, 0.12)',
    svg: '<path d="M12 2.5C13 8.2 15.8 11 21.5 12c-5.7 1-8.5 3.8-9.5 9.5-1-5.7-3.8-8.5-9.5-9.5 5.7-1 8.5-3.8 9.5-9.5z" fill="currentColor"/>',
  },
  antigravity: {
    color: '#6366f1',
    bg: 'rgba(99, 102, 241, 0.13)',
    svg: '<path d="M12 3L4.5 19.5h3.2l1.6-3.8h5.4l1.6 3.8h3.2L12 3zm0 5.5l1.8 4.4h-3.6L12 8.5z" fill="currentColor"/>',
  },
  cursor: {
    color: '#0ea5e9',
    bg: 'rgba(14, 165, 233, 0.12)',
    svg: '<path d="M5 4l14 7.2-6.2 1.8L11 19.5 5 4z" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" fill="currentColor" fill-opacity="0.18"/>',
  },
  windsurf: {
    color: '#06b6d4',
    bg: 'rgba(6, 182, 212, 0.12)',
    svg: '<path d="M4 16c3-7 8-10 15-10-2 5-5 8-10 10 3 0 6 1 9 2-4 1.5-9 1-14-2z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" fill="currentColor" fill-opacity="0.16"/>',
  },
  'kimi-code': {
    color: '#3b82f6',
    bg: 'rgba(59, 130, 246, 0.12)',
    svg: '<path d="M6.5 5v14M6.5 12.2L15.5 5M10.2 9.4L17 19" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'qwen-code': {
    color: '#7c3aed',
    bg: 'rgba(124, 58, 237, 0.12)',
    svg: '<circle cx="11.5" cy="11.5" r="6.5" stroke="currentColor" stroke-width="2"/><path d="M15.8 15.8L20 20" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  },
  'minimax-code': {
    color: '#ec4899',
    bg: 'rgba(236, 72, 153, 0.12)',
    svg: '<path d="M4.5 18V7l4.5 6 3-4 3 4 4.5-6v11" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'copilot-cli': {
    color: '#64748b',
    bg: 'rgba(100, 116, 139, 0.14)',
    svg: '<rect x="3.5" y="7" width="17" height="10" rx="5" stroke="currentColor" stroke-width="1.9"/><circle cx="9.2" cy="12" r="1.6" fill="currentColor"/><circle cx="14.8" cy="12" r="1.6" fill="currentColor"/>',
  },
  'qoder-cli': {
    color: '#2563eb',
    bg: 'rgba(37, 99, 235, 0.12)',
    svg: '<path d="M12 4a8 8 0 100 16 8 8 0 000-16zm0 4a4 4 0 110 8 4 4 0 010-8z" fill="currentColor" fill-opacity="0.22" stroke="currentColor" stroke-width="1.8"/><path d="M15.5 15.5L20 20" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  },
  openclaw: {
    color: '#ea580c',
    bg: 'rgba(234, 88, 12, 0.12)',
    svg: '<path d="M12 3.5c4.5 0 7.5 3.2 7.5 7.2 0 3.2-2.1 5.6-4.5 6.8v2.5h-6v-2.5C6.6 16.3 4.5 13.9 4.5 10.7 4.5 6.7 7.5 3.5 12 3.5z" stroke="currentColor" stroke-width="1.8"/><circle cx="9.5" cy="10.2" r="1.2" fill="currentColor"/><circle cx="14.5" cy="10.2" r="1.2" fill="currentColor"/>',
  },
  hermes: {
    color: '#8b5cf6',
    bg: 'rgba(139, 92, 246, 0.12)',
    svg: '<path d="M5 17L12 5l7 12H5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9 13.5h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  opencode: {
    color: '#16a34a',
    bg: 'rgba(22, 163, 74, 0.12)',
    svg: '<rect x="3.5" y="4.5" width="17" height="15" rx="3" stroke="currentColor" stroke-width="1.8"/><path d="M8 10l2.5 2L8 14M12.5 14H16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'deepseek-harness': {
    color: '#2563eb',
    bg: 'rgba(37, 99, 235, 0.12)',
    svg: '<path d="M4 13c2.5-5 7-7 13-6 2 3 2.5 6.5 1 9.5-4.5 1-10.5 0-14-3.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="14" cy="10.5" r="1.2" fill="currentColor"/>',
  },
  pi: {
    color: '#d97706',
    bg: 'rgba(217, 119, 6, 0.12)',
    svg: '<path d="M5 7h14M9 7v11M15 7v8.5c0 1.4.8 2.2 2 2.2" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>',
  },
  'oh-my-pi': {
    color: '#b45309',
    bg: 'rgba(180, 83, 9, 0.12)',
    svg: '<path d="M4.5 7.5h15M8.5 7.5v10.5M15 7.5v8.5c0 1.3.8 2 2 2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="19" cy="5.5" r="1.5" fill="currentColor"/>',
  },
  cline: {
    color: '#475569',
    bg: 'rgba(71, 85, 105, 0.13)',
    svg: '<rect x="5" y="5" width="14" height="14" rx="4" stroke="currentColor" stroke-width="1.8"/><circle cx="9.5" cy="11.5" r="1.2" fill="currentColor"/><circle cx="14.5" cy="11.5" r="1.2" fill="currentColor"/><path d="M9.5 15.2h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  },
  'roo-code': {
    color: '#e11d48',
    bg: 'rgba(225, 29, 72, 0.11)',
    svg: '<path d="M6 17c1-5 4-9 9-11l3 3-4 4 3 4H6z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  kiro: {
    color: '#9333ea',
    bg: 'rgba(147, 51, 234, 0.12)',
    svg: '<path d="M12 3.5c4 0 6.5 2.7 6.5 6.8v7.7l-3-2-3.5 2-3.5-2-3 2v-7.7C5.5 6.2 8 3.5 12 3.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="10" cy="10" r="1.1" fill="currentColor"/><circle cx="14" cy="10" r="1.1" fill="currentColor"/>',
  },
  codebuddy: {
    color: '#0284c7',
    bg: 'rgba(2, 132, 199, 0.12)',
    svg: '<path d="M8 8.5a4 4 0 100 7M16 8.5a4 4 0 110 7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="9.5" y1="12" x2="14.5" y2="12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  },
  'factory-droid': {
    color: '#65a30d',
    bg: 'rgba(101, 163, 13, 0.12)',
    svg: '<rect x="5" y="7" width="14" height="12" rx="3" stroke="currentColor" stroke-width="1.8"/><path d="M9 4l1.5 3M15 4l-1.5 3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="9.5" cy="12.5" r="1.2" fill="currentColor"/><circle cx="14.5" cy="12.5" r="1.2" fill="currentColor"/>',
  },
  aider: {
    color: '#059669',
    bg: 'rgba(5, 150, 105, 0.12)',
    svg: '<path d="M6 18L12 5l6 13M8.5 13.5h7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'grok-build': {
    color: '#52525b',
    bg: 'rgba(82, 82, 91, 0.13)',
    svg: '<path d="M5 19L19 5M7 5l10 14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  },
  zcode: {
    color: '#0f766e',
    bg: 'rgba(15, 118, 110, 0.12)',
    svg: '<path d="M6 6h12L6 18h12" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  'step-code': {
    color: '#4f46e5',
    bg: 'rgba(79, 70, 229, 0.12)',
    svg: '<path d="M5 17h5v-5h5V7h4" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>',
  },
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 渲染带专属品牌色彩与矢量图标的精致徽章 */
export function renderAppBrandBadge(app, size = 36) {
  const id = typeof app === 'string' ? app : app?.id
  const glyph = typeof app === 'string' ? app.slice(0, 2).toUpperCase() : (app?.glyph || 'AI')
  const meta = BRAND_META[id]
  const radius = Math.round(size * 0.27)
  if (!meta) {
    return `<div class="sw-brand-badge" style="width:${size}px;height:${size}px;border-radius:${radius}px">${esc(glyph)}</div>`
  }
  const iconSize = Math.round(size * 0.54)
  return `
    <div class="sw-brand-badge" style="width:${size}px;height:${size}px;border-radius:${radius}px;color:${meta.color};background:${meta.bg};border-color:color-mix(in srgb, ${meta.color} 22%, transparent)">
      <svg viewBox="0 0 24 24" width="${iconSize}" height="${iconSize}" fill="none" aria-hidden="true">${meta.svg}</svg>
    </div>
  `
}
