/**
 * 28 款 AI CLI / IDE / 受管引擎 + ClawPanel 官方通道专属本地品牌图标库
 *
 * 设计约束：
 * - 100% 本地静态资源（src/assets/app-icons/*.svg|png），经 Vite 静态打包内联，零外链 CDN；
 * - 全彩品牌标（Claude / Gemini / DeepSeek / Qwen / MiniMax / Devin Desktop / Kiro / OpenClaw 等）保留官方原色；
 * - 单色深色品牌标（Codex / ChatGPT / Grok Build / Copilot / OpenCode / Factory / Cline / Roo Code）通过 currentColor 自动适配亮/暗双主题。
 */

import claudeCodeSvg from '../assets/app-icons/claude-code.svg?raw'
import claudeDesktopSvg from '../assets/app-icons/claude-desktop.svg?raw'
import codexSvg from '../assets/app-icons/codex.svg?raw'
import chatgptSvg from '../assets/app-icons/chatgpt.svg?raw'
import geminiCliSvg from '../assets/app-icons/gemini-cli.svg?raw'
import antigravitySvg from '../assets/app-icons/antigravity.svg?raw'
import devinDesktopSvg from '../assets/app-icons/devin-desktop.svg?raw'
import kimiCodeSvg from '../assets/app-icons/kimi-code.svg?raw'
import qwenCodeSvg from '../assets/app-icons/qwen-code.svg?raw'
import minimaxCodeSvg from '../assets/app-icons/minimax-code.svg?raw'
import copilotCliSvg from '../assets/app-icons/copilot-cli.svg?raw'
import qoderCliSvg from '../assets/app-icons/qoder-cli.svg?raw'
import openclawSvg from '../assets/app-icons/openclaw.svg?raw'
import hermesSvg from '../assets/app-icons/hermes.svg?raw'
import opencodeSvg from '../assets/app-icons/opencode.svg?raw'
import deepseekHarnessSvg from '../assets/app-icons/deepseek-harness.svg?raw'
import piSvg from '../assets/app-icons/pi.svg?raw'
import ohMyPiSvg from '../assets/app-icons/oh-my-pi.svg?raw'
import clineSvg from '../assets/app-icons/cline.svg?raw'
import rooCodeSvg from '../assets/app-icons/roo-code.svg?raw'
import kiroSvg from '../assets/app-icons/kiro.svg?raw'
import codebuddySvg from '../assets/app-icons/codebuddy.svg?raw'
import factoryDroidSvg from '../assets/app-icons/factory-droid.svg?raw'
import aiderPng from '../assets/app-icons/aider.png'
import grokBuildSvg from '../assets/app-icons/grok-build.svg?raw'
import zcodePng from '../assets/app-icons/zcode.png'
import stepCodeSvg from '../assets/app-icons/step-code.svg?raw'
import xintianClawPng from '../assets/app-icons/xintian-claw.png'
import traeSvg from '../assets/app-icons/trae.svg?raw'
import zedSvg from '../assets/app-icons/zed.svg?raw'
import grokCliSvg from '../assets/app-icons/grok-cli.svg?raw'
import workbuddyAiSvg from '../assets/app-icons/workbuddy-ai.svg?raw'
import clawpanelOfficialPng from '../assets/app-icons/clawpanel-official.png'

const DESKTOP_CORNER_SVG = '<svg viewBox="0 0 16 16" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.8" y="2.2" width="12.4" height="8.8" rx="1.6"/><path d="M5.5 13.8h5M8 11v2.8"/></svg>'
const CHAT_CORNER_SVG = '<svg viewBox="0 0 16 16" width="9" height="9" fill="currentColor" aria-hidden="true"><path d="M8 2.2c3.5 0 6.2 2.3 6.2 5.2s-2.7 5.2-6.2 5.2c-.8 0-1.6-.13-2.3-.36L2.7 13.6l.68-2.35C2.5 10.25 1.8 8.9 1.8 7.4 1.8 4.5 4.5 2.2 8 2.2z"/></svg>'

const BRAND_META = {
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    color: '#d97757',
    bg: 'rgba(217, 119, 87, 0.12)',
    mono: false,
    format: 'svg',
    svg: claudeCodeSvg,
  },
  'claude-desktop': {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    color: '#d97757',
    bg: 'rgba(217, 119, 87, 0.12)',
    mono: false,
    format: 'svg',
    svg: claudeDesktopSvg,
    cornerBadge: { color: '#d97757', svg: DESKTOP_CORNER_SVG, label: 'Desktop' },
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    color: '#10a37f',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: codexSvg,
  },
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT Desktop',
    color: '#10a37f',
    bg: 'rgba(16, 163, 127, 0.13)',
    mono: true,
    format: 'svg',
    svg: chatgptSvg,
    cornerBadge: { color: '#10a37f', svg: CHAT_CORNER_SVG, label: 'ChatGPT' },
  },
  'gemini-cli': {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    color: '#4f7cff',
    bg: 'rgba(79, 124, 255, 0.12)',
    mono: false,
    format: 'svg',
    svg: geminiCliSvg,
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    color: '#3186ff',
    bg: 'rgba(49, 134, 255, 0.11)',
    mono: false,
    format: 'svg',
    svg: antigravitySvg,
  },
  'devin-desktop': {
    id: 'devin-desktop',
    name: 'Devin Desktop',
    color: '#10b981',
    bg: 'rgba(16, 185, 129, 0.12)',
    mono: false,
    format: 'svg',
    svg: devinDesktopSvg,
  },
  'kimi-code': {
    id: 'kimi-code',
    name: 'Kimi Code',
    color: '#1783ff',
    bg: 'rgba(23, 131, 255, 0.11)',
    mono: true,
    format: 'svg',
    svg: kimiCodeSvg,
  },
  'qwen-code': {
    id: 'qwen-code',
    name: 'Qwen Code',
    color: '#6336e7',
    bg: 'rgba(99, 54, 231, 0.12)',
    mono: false,
    format: 'svg',
    svg: qwenCodeSvg,
  },
  'minimax-code': {
    id: 'minimax-code',
    name: 'MiniMax Code',
    color: '#e2167e',
    bg: 'rgba(226, 22, 126, 0.11)',
    mono: false,
    format: 'svg',
    svg: minimaxCodeSvg,
  },
  'copilot-cli': {
    id: 'copilot-cli',
    name: 'GitHub Copilot CLI',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: copilotCliSvg,
  },
  'qoder-cli': {
    id: 'qoder-cli',
    name: 'Qoder CLI',
    color: '#2adb5c',
    bg: 'rgba(42, 219, 92, 0.11)',
    mono: true,
    format: 'svg',
    svg: qoderCliSvg,
  },
  openclaw: {
    id: 'openclaw',
    name: 'OpenClaw',
    color: '#ff4d4d',
    bg: 'rgba(255, 77, 77, 0.12)',
    mono: false,
    format: 'svg',
    svg: openclawSvg,
  },
  hermes: {
    id: 'hermes',
    name: 'Hermes Agent',
    color: '#8b5cf6',
    bg: 'rgba(139, 92, 246, 0.12)',
    mono: false,
    format: 'svg',
    svg: hermesSvg,
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: opencodeSvg,
  },
  'deepseek-harness': {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    color: '#4d6bfe',
    bg: 'rgba(77, 107, 254, 0.12)',
    mono: false,
    format: 'svg',
    svg: deepseekHarnessSvg,
  },
  pi: {
    id: 'pi',
    name: 'Pi',
    color: '#4d9abf',
    bg: 'rgba(77, 154, 191, 0.12)',
    mono: false,
    format: 'svg',
    svg: piSvg,
  },
  'oh-my-pi': {
    id: 'oh-my-pi',
    name: 'Oh My Pi',
    color: '#f97316',
    bg: 'rgba(249, 115, 22, 0.11)',
    mono: true,
    format: 'svg',
    svg: ohMyPiSvg,
  },
  cline: {
    id: 'cline',
    name: 'Cline',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: clineSvg,
  },
  'roo-code': {
    id: 'roo-code',
    name: 'Roo Code',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: rooCodeSvg,
  },
  kiro: {
    id: 'kiro',
    name: 'AWS Kiro',
    color: '#9046ff',
    bg: 'rgba(144, 70, 255, 0.12)',
    mono: false,
    format: 'svg',
    svg: kiroSvg,
  },
  codebuddy: {
    id: 'codebuddy',
    name: 'CodeBuddy / WorkBuddy',
    color: '#6c4dff',
    bg: 'rgba(108, 77, 255, 0.12)',
    mono: false,
    format: 'svg',
    svg: codebuddySvg,
  },
  'factory-droid': {
    id: 'factory-droid',
    name: 'Factory Droid',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: factoryDroidSvg,
  },
  aider: {
    id: 'aider',
    name: 'Aider',
    color: '#14b014',
    bg: 'rgba(20, 176, 20, 0.12)',
    mono: false,
    format: 'png',
    src: aiderPng,
    roundedImg: true,
  },
  'grok-build': {
    id: 'grok-build',
    name: 'Grok Build',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: grokBuildSvg,
  },
  zcode: {
    id: 'zcode',
    name: 'ZCode',
    color: '#7c3aed',
    bg: 'rgba(148, 163, 184, 0.13)',
    mono: false,
    format: 'png',
    src: zcodePng,
    roundedImg: true,
    framedImg: true,
  },
  'step-code': {
    id: 'step-code',
    name: 'Step Code',
    color: '#0188ff',
    bg: 'rgba(1, 136, 255, 0.12)',
    mono: false,
    format: 'svg',
    svg: stepCodeSvg,
  },
  'xintian-claw': {
    id: 'xintian-claw',
    name: '心甜Claw',
    color: '#f97316',
    bg: 'rgba(249, 115, 22, 0.12)',
    mono: false,
    format: 'png',
    src: xintianClawPng,
    roundedImg: true,
  },
  trae: {
    id: 'trae',
    name: 'Trae',
    color: '#10b981',
    bg: 'rgba(16, 185, 129, 0.12)',
    mono: false,
    format: 'svg',
    svg: traeSvg,
  },
  zed: {
    id: 'zed',
    name: 'Zed',
    color: '#0891b2',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: zedSvg,
  },
  'grok-cli': {
    id: 'grok-cli',
    name: 'Grok CLI',
    color: '#64748b',
    bg: 'rgba(113, 113, 122, 0.11)',
    mono: true,
    format: 'svg',
    svg: grokCliSvg,
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai',
    name: 'WorkBuddy AI',
    color: '#5b6cf9',
    bg: 'rgba(91, 108, 249, 0.12)',
    mono: false,
    format: 'svg',
    svg: workbuddyAiSvg,
  },
  'clawpanel-official': {
    id: 'clawpanel-official',
    name: 'ClawPanel 官方通道',
    color: '#ea580c',
    bg: 'rgba(234, 88, 12, 0.11)',
    mono: false,
    format: 'png',
    src: clawpanelOfficialPng,
  },
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const LEGACY_ICON_ALIASES = {
  cursor: 'grok-build',
  windsurf: 'devin-desktop',
}

function resolveAppId(appOrId) {
  const raw = typeof appOrId === 'string' ? appOrId : (appOrId?.id || '')
  const trimmed = String(raw || '').trim()
  return LEGACY_ICON_ALIASES[trimmed] || trimmed
}

function injectSvgSize(rawSvg, iconSize, mono) {
  const cls = mono ? 'sw-brand-icon sw-brand-icon--mono' : 'sw-brand-icon'
  const style = `display:block;width:${iconSize}px;height:${iconSize}px;flex-shrink:0`
  return rawSvg.replace(
    '<svg ',
    `<svg class="${cls}" width="${iconSize}" height="${iconSize}" style="${style}" aria-hidden="true" `,
  )
}

function renderCornerBadge(cornerBadge, size) {
  if (!cornerBadge || size < 20) return ''
  const badgeSize = Math.max(11, Math.round(size * 0.36))
  return `<span class="sw-brand-corner" style="position:absolute;right:-3px;bottom:-3px;width:${badgeSize}px;height:${badgeSize}px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;background:var(--bg-secondary,#ffffff);color:${cornerBadge.color};border:1px solid var(--sw-border,rgba(15,23,42,0.14));box-shadow:0 1px 2px rgba(0,0,0,0.12);pointer-events:none" aria-hidden="true">${cornerBadge.svg}</span>`
}

/** 获取指定应用的官方品牌元数据（含颜色、容器底色、格式与本地资源） */
export function getAppBrandMeta(appId) {
  const id = resolveAppId(appId)
  return BRAND_META[id] || null
}

/** 按 appId 渲染官方品牌图标徽章（全部采用本地静态资源，自动适配亮/暗双主题） */
export function renderAppIcon(appId, fallbackGlyph = 'AI', size = 34) {
  const id = resolveAppId(appId)
  const meta = BRAND_META[id]
  const radius = Math.round(size * 0.27)

  if (!meta) {
    const glyph = fallbackGlyph || (id ? id.slice(0, 2).toUpperCase() : 'AI')
    return `<div class="sw-brand-badge" style="width:${size}px;height:${size}px;border-radius:${radius}px">${esc(glyph)}</div>`
  }

  const badgeClass = meta.mono
    ? 'sw-brand-badge sw-brand-icon--mono'
    : 'sw-brand-badge sw-brand-icon--color'
  const borderColor = meta.mono
    ? 'var(--sw-border, rgba(15, 23, 42, 0.1))'
    : `color-mix(in srgb, ${meta.color} 22%, transparent)`
  const inkColor = meta.mono ? 'var(--text-primary, currentColor)' : meta.color

  let inner = ''
  if (meta.format === 'svg') {
    const iconSize = Math.round(size * 0.62)
    inner = injectSvgSize(meta.svg, iconSize, meta.mono)
  } else {
    const imgSize = Math.round(size * (meta.roundedImg ? 0.66 : 0.72))
    const imgRadius = meta.roundedImg ? Math.max(4, Math.round(imgSize * 0.24)) : 0
    const imgBorder = meta.framedImg ? ';box-shadow:0 0 0 1px rgba(255,255,255,0.14)' : ''
    inner = `<img class="sw-brand-img" src="${esc(meta.src)}" alt="${esc(meta.name)}" width="${imgSize}" height="${imgSize}" loading="lazy" style="display:block;width:${imgSize}px;height:${imgSize}px;object-fit:contain;border-radius:${imgRadius}px${imgBorder}">`
  }

  const corner = renderCornerBadge(meta.cornerBadge, size)
  return `<div class="${badgeClass}" title="${esc(meta.name)}" style="position:relative;width:${size}px;height:${size}px;border-radius:${radius}px;color:${inkColor};background:${meta.bg};border-color:${borderColor}">${inner}${corner}</div>`
}

/** 渲染带专属品牌色彩与官方图标的徽章（兼容既有组件调用签名） */
export function renderAppBrandBadge(app, size = 36) {
  const id = resolveAppId(app)
  const glyph = typeof app === 'string'
    ? app.slice(0, 2).toUpperCase()
    : (app?.glyph || 'AI')
  return renderAppIcon(id, glyph, size)
}

/** 渲染 ClawPanel 官方通道专属品牌图标 */
export function renderOfficialBrandIcon(size = 34) {
  return renderAppIcon('clawpanel-official', 'CP', size)
}
