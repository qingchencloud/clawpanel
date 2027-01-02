/**
 * 侧边导航栏（适配 4 套主题布局：left_rail / floating_island / top_bar / compact_dock）
 */
import { navigate, getCurrentRoute, reloadCurrentRoute } from '../router.js'
import { toggleTheme, getTheme, onThemeChange } from '../lib/theme.js'
import { isOpenclawReady } from '../lib/app-state.js'
import { api } from '../lib/tauri-api.js'
import { getPlatformAccount, formatCredits, onPlatformAccountChange, restorePlatformAccount, installPlatformAccountReturnRefresh } from '../lib/platform-account.js'
import { showInvitationDialog } from './engagement.js'
import { SWITCH_HUB_ROUTES, isSwitchHubRoute } from '../lib/hub-routes.js'
import { t, getLang, setLang, getAvailableLangs } from '../lib/i18n.js'
import { isFeatureAvailable } from '../lib/feature-gates.js'
import { getKernelSnapshot, recommendedIsNewer } from '../lib/kernel.js'
import { triggerKernelUpgrade } from '../lib/kernel-upgrade.js'
import { getActiveEngine, getActiveEngineId, resolveEngineIdByRoute } from '../lib/engine-manager.js'

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'
const SIDEBAR_COLLAPSE_KEY = 'clawpanel-sidebar-collapsed'

let _sidebarAccountEl = null
let _offSidebarAccount = null
let _offThemeChange = null
let _dockTooltipEl = null
let _windowResizeBound = false

function _sidebarPlatformCopy(account = getPlatformAccount()) {
  if (account?.phase === 'bound' && account?.member) {
    const rawMicro = account.wallet?.summary?.available_micro_cny ?? account.wallet?.available_micro_cny
    const credits = formatCredits(rawMicro)
    // 余额为 0 且今日签到可领时，在侧栏直接提示可领积分，点击进入账户页签到。
    const hasCheckin = account.dailyAllowance?.claimable === true && (rawMicro === '0' || rawMicro === 0 || credits === '0')
    return {
      title: account.member.email_masked || t('platform.title'),
      subtitle: hasCheckin ? t('platform.sidebarCheckinReady', { amount: formatCredits(account.dailyAllowance.amount_micro_cny) }) : credits !== '—' ? t('platform.sidebarBoundBalance', { credits }) : t('platform.phase.bound'),
      bound: true,
      hasCheckin,
    }
  }
  if (account?.member?.email_masked) {
    const phaseKey = `platform.phase.${account.phase}`
    return {
      title: account.member.email_masked,
      subtitle: t(phaseKey) !== phaseKey ? t(phaseKey) : t('platform.bind'),
      bound: false,
      hasCheckin: false,
    }
  }
  return {
    title: t('platform.sidebarLoginTitle'),
    subtitle: t('platform.sidebarLoginSubtitle'),
    bound: false,
    hasCheckin: false,
  }
}

// 当用户点 "暂时不升级" 时，本地会话内不再显示升级提示
const SS_DISMISSED_KERNEL_UPGRADE = 'clawpanel_kernel_upgrade_dismissed'
const KERNEL_POLICY_TTL = 5 * 60 * 1000
let _kernelPolicyInfo = null
let _kernelPolicyFetchedAt = 0
let _kernelPolicyLoading = false

// 便携模式状态在进程生命周期内不变，只需请求一次
let _portableStatus = null
let _portableStatusPromise = null
function _ensurePortableStatusLoaded(onReady) {
  if (_portableStatus) return
  if (!_portableStatusPromise) {
    _portableStatusPromise = api.getPortableStatus().then(st => { _portableStatus = st || { enabled: false } }).catch(() => { _portableStatus = { enabled: false } })
  }
  _portableStatusPromise.then(onReady)
}

function _renderPortableBadge() {
  if (!_portableStatus || !_portableStatus.enabled) return ''
  const root = String(_portableStatus.root || '')
  const title = `${t('setup.portableBadge')} · ${root}`.replace(/"/g, '&quot;')
  return `<span class="sidebar-portable-indicator" title="${title}"><span class="sidebar-portable-dot"></span>${t('setup.portableBadge')}</span>`
}

function NAV_ITEMS_FULL() { return [
  {
    section: t('sidebar.sectionMonitor'),
    items: [
      { route: '/dashboard', label: t('sidebar.dashboard'), icon: 'dashboard' },
      { route: '/assistant', label: t('sidebar.assistant'), icon: 'assistant' },
      { route: '/chat', label: t('sidebar.chat'), icon: 'chat' },
      { route: '/route-map', label: t('sidebar.routeMap'), icon: 'route-map' },
      { route: '/services', label: t('sidebar.services'), icon: 'services' },
      { route: '/logs', label: t('sidebar.logs'), icon: 'logs' },
    ]
  },
  {
    section: t('sidebar.sectionConfig'),
    items: [
      { route: '/models', label: t('sidebar.models'), icon: 'models' },
      { route: '/agents', label: t('sidebar.agents'), icon: 'agents' },
      { route: '/gateway', label: t('sidebar.gateway'), icon: 'gateway' },
      { route: '/channels', label: t('sidebar.channels'), icon: 'channels' },
      { route: '/communication', label: t('sidebar.communication'), icon: 'settings' },
      { route: '/security', label: t('sidebar.security'), icon: 'security' },
    ]
  },
  {
    section: t('sidebar.sectionData'),
    items: [
      { route: '/memory', label: t('sidebar.memory'), icon: 'memory', gate: 'memory' },
      { route: '/dreaming', label: t('sidebar.dreaming'), icon: 'dreaming', gate: 'dreaming' },
      { route: '/cron', label: t('sidebar.cron'), icon: 'clock', gate: 'cron' },
      { route: '/usage', label: t('sidebar.usage'), icon: 'bar-chart' },
    ]
  },
  {
    section: t('sidebar.sectionExtension'),
    items: [
      { route: '/skills', label: t('sidebar.skills'), icon: 'skills', gate: 'skills' },
      { route: '/plugin-hub', label: t('sidebar.pluginHub'), icon: 'extensions' },
    ]
  },
  {
    section: '',
    items: [
      { route: '/settings', label: t('sidebar.settings'), icon: 'settings' },
      { route: '/chat-debug', label: t('sidebar.checkRepair'), icon: 'diagnose' },
      { route: '/about', label: t('sidebar.about'), icon: 'about' },
    ]
  }
] }

function NAV_ITEMS_SETUP() { return [
  {
    section: '',
    items: [
      { route: '/setup', label: t('sidebar.setup'), icon: 'setup' },
      { route: '/assistant', label: t('sidebar.assistant'), icon: 'assistant' },
    ]
  },
  {
    section: '',
    items: [
      { route: '/settings', label: t('sidebar.settings'), icon: 'settings' },
      { route: '/chat-debug', label: t('sidebar.chatDebug'), icon: 'debug' },
      { route: '/about', label: t('sidebar.about'), icon: 'about' },
    ]
  }
] }

function NAV_ITEMS_SWITCH_HUB() {
  return [
    {
      section: '',
      items: [
        { route: '/apps', label: t('sw.navApps'), icon: 'dashboard' },
        { route: '/router', label: t('sw.navRouter'), icon: 'channels-hub' },
        { route: '/assets', label: t('sw.navAssets'), icon: 'package' },
        { route: '/activity', label: t('sw.navActivity'), icon: 'bar-chart' },
        { route: '/settings', label: t('sw.navSettings'), icon: 'settings' },
      ],
    },
    {
      section: t('sidebar.sectionCommon'),
      items: [
        { route: '/assistant', label: t('sidebar.assistant'), icon: 'assistant' },
        { route: '/about', label: t('sidebar.about'), icon: 'about' },
      ],
    },
  ]
}

function COMMON_NAV_ITEMS() { return [{
  section: t('sidebar.sectionCommon'),
  items: [
    { route: '/assistant', label: t('sidebar.assistant'), icon: 'assistant' },
    { route: '/router', label: t('sw.navRouter'), icon: 'channels-hub' },
    { route: '/model-channels', label: t('sidebar.modelChannels'), icon: 'channels-hub' },
  ],
}] }

function withCommonNavItems(navItems) {
  const items = Array.isArray(navItems) ? navItems : []
  const present = new Set(items.flatMap(section => (section.items || []).map(item => item.route)))
  const common = COMMON_NAV_ITEMS().map(section => ({ ...section, items: section.items.filter(item => !present.has(item.route)) })).filter(section => section.items.length)
  return [...items, ...common]
}

const ICONS = {
  setup: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/></svg>',
  dashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>',
  services: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4M4.22 4.22l2.83 2.83M16.95 16.95l2.83 2.83M1 12h4M19 12h4M4.22 19.78l2.83-2.83M16.95 7.05l2.83-2.83"/></svg>',
  logs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  models: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><path d="M3.27 6.96L12 12.01l8.73-5.05M12 22.08V12"/></svg>',
  agents: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"/></svg>',
  media: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10.5" r="1.5"/><path d="M21 15l-5-5L5 21"/><path d="M15 5l4 4"/><path d="M19 5l-4 4"/></svg>',
  'channels-hub': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22v-5"/><path d="M9 8V1h6v7"/><path d="M7 8h10a0 0 0 010 0 5 5 0 01-10 0 0 0 0 010 0z"/><path d="M12 8v5"/></svg>',
  gateway: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>',
  memory: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 3h6a4 4 0 014 4v14a3 3 0 00-3-3H2z"/><path d="M22 3h-6a4 4 0 00-4 4v14a3 3 0 013-3h7z"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>',
  extensions: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
  package: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="16.5" y1="9.4" x2="7.5" y2="4.21"/><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
  about: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  assistant: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/><path d="M18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z"/></svg>',
  security: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>',
  dreaming: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 109.8 9.8z"/><path d="M17 4l.8 1.7L19.5 6.5l-1.7.8L17 9l-.8-1.7-1.7-.8 1.7-.8L17 4z"/></svg>',
  skills: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z"/></svg>',
  channels: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  'bar-chart': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>',
  debug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/><circle cx="12" cy="12" r="3"/></svg>',
  'route-map': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 6h10M7 18h10M5 8v8M19 8v8"/></svg>',
  diagnose: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
}

let _delegated = false

function _isSidebarCollapsedPref() {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1'
  } catch {
    return false
  }
}

function _isRailCollapsibleLayout() {
  const navLayout = document.documentElement.dataset.navLayout || 'left_rail'
  const isMobile = Boolean(window.matchMedia?.('(max-width: 768px)').matches)
  return !isMobile && (navLayout === 'left_rail' || navLayout === 'floating_island')
}

function _syncSidebarCollapseState(el) {
  const collapsible = _isRailCollapsibleLayout()
  const collapsed = collapsible && _isSidebarCollapsedPref()
  document.documentElement.dataset.sidebarCollapsed = collapsed ? 'true' : 'false'
  if (el) el.classList.toggle('sidebar-collapsed', collapsed)
}

function _syncTopBarScrollState(el) {
  if (!el?.isConnected) return
  const nav = el.querySelector('.sidebar-nav')
  if (!nav) return
  const isTopBar = document.documentElement.dataset.navLayout === 'top_bar'
    && !window.matchMedia?.('(max-width: 768px)').matches
  if (!isTopBar) {
    nav.classList.remove('can-scroll-left', 'can-scroll-right')
    el.classList.remove('can-scroll-left', 'can-scroll-right')
    return
  }
  const canLeft = nav.scrollLeft > 4
  const canRight = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 4
  nav.classList.toggle('can-scroll-left', canLeft)
  nav.classList.toggle('can-scroll-right', canRight)
  el.classList.toggle('can-scroll-left', canLeft)
  el.classList.toggle('can-scroll-right', canRight)
}

function _showDockTooltip(target) {
  const isDock = document.documentElement.dataset.navLayout === 'compact_dock'
  const isCollapsedRail = _isRailCollapsibleLayout() && _isSidebarCollapsedPref()
  if (!isDock && !isCollapsedRail) return
  if (window.matchMedia?.('(max-width: 768px)').matches) return
  const text = target?.getAttribute?.('data-tooltip')
  if (!text) return
  if (!_dockTooltipEl) {
    _dockTooltipEl = document.createElement('div')
    _dockTooltipEl.className = 'dock-floating-tooltip'
    _dockTooltipEl.setAttribute('role', 'tooltip')
    document.body.appendChild(_dockTooltipEl)
  }
  const rect = target.getBoundingClientRect()
  _dockTooltipEl.textContent = text
  _dockTooltipEl.style.left = `${Math.round(rect.right + 10)}px`
  _dockTooltipEl.style.top = `${Math.round(rect.top + rect.height / 2 - 13)}px`
  _dockTooltipEl.classList.add('visible')
}

function _hideDockTooltip() {
  if (_dockTooltipEl) _dockTooltipEl.classList.remove('visible')
}

// 账户通知只影响已有账户文案，避免后台刷新打断菜单、搜索与滚动。
export function updateSidebarAccount(el) {
  const btn = el?.querySelector('[data-platform-account]')
  if (!btn) return
  const copy = _sidebarPlatformCopy(getPlatformAccount())
  const titleEl = btn.querySelector('.sidebar-platform-copy strong')
  const labelEl = btn.querySelector('.sidebar-platform-copy small')
  if (titleEl) titleEl.textContent = copy.title
  if (labelEl) labelEl.textContent = copy.subtitle
  btn.classList.toggle('is-bound', copy.bound)
  btn.classList.toggle('is-guest', !copy.bound)
  btn.classList.toggle('has-checkin', copy.hasCheckin === true)
}

export function renderSidebar(el) {
  const fullRoute = getCurrentRoute() || '/apps'
  const current = fullRoute.split('?')[0]
  el.classList.remove('lang-menu-open')
  _hideDockTooltip()

  const engine = getActiveEngine()
  const inHubMode = SWITCH_HUB_ROUTES.has(current) || isSwitchHubRoute(current)
  const collapseLabel = _escSidebar(t('sidebar.collapse'))
  const collapseIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/></svg>'
  const backArrowIcon = '<svg class="sidebar-back-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>'
  const backTooltip = engine?.name ? `${t('sw.backToHub')} · ${engine.name}` : t('sw.backToHub')

  let html = `
    <div class="sidebar-header">
      <div class="sidebar-logo">
        <img src="/images/logo.png" alt="ClawPanel">
      </div>
      <span class="sidebar-title">ClawPanel</span>
      <button type="button" class="sidebar-rail-toggle" id="btn-sidebar-collapse" title="${collapseLabel}" data-tooltip="${collapseLabel}" aria-label="${collapseLabel}">${collapseIcon}</button>
      <button class="sidebar-close-btn" id="btn-sidebar-close" title="${_escSidebar(t('sidebar.closeMenu'))}">&times;</button>
    </div>
    <div id="sidebar-portable-badge">${_renderPortableBadge()}</div>
    ${inHubMode ? '' : `<button type="button" class="sidebar-deep-back" id="btn-back-to-hub" title="${_escSidebar(backTooltip)}" data-tooltip="${_escSidebar(backTooltip)}" aria-label="${_escSidebar(backTooltip)}">${backArrowIcon}<span class="sidebar-back-label">${_escSidebar(t('sw.backToHub'))}</span><span class="sidebar-back-engine">${_escSidebar(engine?.name || '')}</span></button>`}
    <button type="button" class="topbar-scroll-btn topbar-scroll-prev" id="btn-topbar-scroll-prev" aria-hidden="true" tabindex="-1"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg></button>
    <nav class="sidebar-nav">
  `

  // Switch-First 主导航（5 入口）；进入某受管引擎深度管理页时展开其原有菜单并带一键返回工具台
  const navItems = inHubMode
    ? NAV_ITEMS_SWITCH_HUB()
    : withCommonNavItems(engine ? engine.getNavItems() : (isOpenclawReady() ? NAV_ITEMS_FULL() : NAV_ITEMS_SETUP()))

  for (const section of navItems) {
    html += `<div class="nav-section">
      ${section.section ? `<div class="nav-section-title">${_escSidebar(section.section)}</div>` : ''}`

    for (const item of section.items) {
      if (item.gate && engine && !engine.isFeatureAvailable(item.gate)) continue
      if (item.gate && !engine && !isFeatureAvailable(item.gate)) continue
      const active = current === item.route ? ' active' : ''
      const assistantEntry = item.route === '/assistant'
      const safeLabel = _escSidebar(item.label)
      html += `<${assistantEntry ? 'a' : 'div'} class="nav-item${active}" data-route="${item.route}" title="${safeLabel}" data-tooltip="${safeLabel}"${assistantEntry ? ' href="#/assistant" data-platform-assistant-entry' : ''}>
        ${ICONS[item.icon] || ''}
        <span>${safeLabel}</span>
      </${assistantEntry ? 'a' : 'div'}>`
    }
    html += '</div>'
  }

  html += '</nav><button type="button" class="topbar-scroll-btn topbar-scroll-next" id="btn-topbar-scroll-next" aria-hidden="true" tabindex="-1"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></button>'

  // 工具栏图标
  const isDark = getTheme() === 'dark'
  const isAppearanceActive = fullRoute.startsWith('/settings?section=appearance')
  const sunIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>'
  const moonIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>'
  const bellIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8a6 6 0 10-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>'
  const paletteIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="13.5" cy="6.5" r="0.8" fill="currentColor"/><circle cx="17.5" cy="10.5" r="0.8" fill="currentColor"/><circle cx="8.5" cy="7.5" r="0.8" fill="currentColor"/><circle cx="6.5" cy="12.5" r="0.8" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/></svg>'

  const langCode = getLang()
  const langs = getAvailableLangs()
  const currentLang = langs.find(l => l.code === langCode) || langs[0]
  const globeIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z"/></svg>'
  const checkIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><polyline points="20 6 9 17 4 12"/></svg>'

  const langOptions = langs.map(l => `
    <button type="button" class="lang-option${l.code === langCode ? ' active' : ''}" data-lang="${l.code}" aria-pressed="${l.code === langCode}">
      <span class="lang-option-label">${l.label}</span>
      <span class="lang-option-code">${l.code}</span>
      ${l.code === langCode ? `<span class="lang-option-check">${checkIcon}</span>` : ''}
    </button>
  `).join('')

  // 内核可升级卡片（仅非 Hub 深管模式下的 openclaw 引擎、已连接、低于推荐版时显示）
  html += _renderKernelUpgradeHint(current)

  const platformCopy = _sidebarPlatformCopy(getPlatformAccount())
  const appearanceLabel = _escSidebar(t('sidebar.appearance'))
  const themeToggleLabel = _escSidebar(isDark ? t('sidebar.themeLight') : t('sidebar.themeDark'))
  const messageTitle = _escSidebar(t('siteMessages.title'))

  html += `
    <div class="sidebar-footer">
      <button class="sidebar-platform-account sidebar-invitation-entry" type="button" data-invitation-entry title="${_escSidebar(t('platform.invite'))}" data-tooltip="${_escSidebar(t('platform.invite'))}" aria-label="${_escSidebar(t('platform.invite'))}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M20 12v9H4v-9M2 7h20v5H2zM12 7v14"/><path d="M12 7H7.5a2.5 2.5 0 112.45-3C10.6 5.2 12 7 12 7zm0 0h4.5a2.5 2.5 0 10-2.45-3C13.4 5.2 12 7 12 7z"/></svg><span>${_escSidebar(t('platform.invite'))}</span></button>
      <button type="button" class="sidebar-platform-account ${platformCopy.bound ? 'is-bound' : 'is-guest'}${platformCopy.hasCheckin ? ' has-checkin' : ''}" data-platform-account title="${_escSidebar(t('platform.title'))}" data-tooltip="${_escSidebar(t('platform.title'))}" aria-label="${_escSidebar(t('platform.title'))}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0116 0v2"/></svg><span class="sidebar-platform-copy"><strong>${_escSidebar(platformCopy.title)}</strong><small>${_escSidebar(platformCopy.subtitle)}</small></span></button>
      <div class="sidebar-tools" aria-label="ClawPanel tools">
        <button class="sidebar-tool-btn site-message-trigger" type="button" title="${messageTitle}" data-tooltip="${messageTitle}" aria-label="${messageTitle}">
          ${bellIcon}
          <span class="site-message-tool-badge" aria-hidden="true"></span>
        </button>
        <button class="sidebar-tool-btn" id="btn-theme-toggle" type="button" title="${themeToggleLabel}" data-tooltip="${themeToggleLabel}" aria-label="${themeToggleLabel}">
          ${isDark ? sunIcon : moonIcon}
        </button>
        <button class="sidebar-tool-btn${isAppearanceActive ? ' is-active' : ''}" id="btn-appearance-shortcut" type="button" title="${appearanceLabel}" data-tooltip="${appearanceLabel}" aria-label="${appearanceLabel}">
          ${paletteIcon}
        </button>
        <div class="lang-switcher" id="lang-switcher">
          <button class="sidebar-tool-btn lang-trigger" id="btn-lang-toggle" type="button" title="${_escSidebar(currentLang.label)}" data-tooltip="${_escSidebar(currentLang.label)}" aria-label="${_escSidebar(currentLang.label)}" aria-expanded="false" aria-controls="lang-dropdown">
            ${globeIcon}
          </button>
          <div class="lang-dropdown" id="lang-dropdown">
            ${langs.length > 4 ? '<div class="lang-search-wrap"><input class="lang-search" id="lang-search" type="text" placeholder="Search..." autocomplete="off"></div>' : ''}
            <div class="lang-options" id="lang-options">${langOptions}</div>
          </div>
        </div>
      </div>
      <div class="sidebar-meta">
        <a href="https://claw.qt.cool" target="_blank" rel="noopener" class="sidebar-link">claw.qt.cool</a>
        <span class="sidebar-version">v${APP_VERSION}</span>
      </div>
    </div>
  `

  el.innerHTML = html
  _sidebarAccountEl = el
  _syncSidebarCollapseState(el)
  const navEl = el.querySelector('.sidebar-nav')
  if (navEl) {
    navEl.addEventListener('scroll', () => _syncTopBarScrollState(el), { passive: true })
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (document.documentElement.dataset.navLayout === 'top_bar') {
        try {
          el.querySelector('.nav-item.active')?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
        } catch {}
      }
      _syncTopBarScrollState(el)
    })
  }
  if (typeof window !== 'undefined' && !_windowResizeBound) {
    _windowResizeBound = true
    window.addEventListener('resize', () => {
      if (_sidebarAccountEl?.isConnected) {
        _syncSidebarCollapseState(_sidebarAccountEl)
        _syncTopBarScrollState(_sidebarAccountEl)
      }
    })
  }
  if (typeof window !== 'undefined' && !_offSidebarAccount) {
    _offSidebarAccount = onPlatformAccountChange(() => {
      if (_sidebarAccountEl) updateSidebarAccount(_sidebarAccountEl)
    })
    installPlatformAccountReturnRefresh()
    void restorePlatformAccount().catch(() => {})
  }
  if (typeof window !== 'undefined' && !_offThemeChange) {
    _offThemeChange = onThemeChange(() => {
      if (_sidebarAccountEl?.isConnected) {
        _syncSidebarCollapseState(_sidebarAccountEl)
        _syncTopBarScrollState(_sidebarAccountEl)
        const btn = _sidebarAccountEl.querySelector('#btn-theme-toggle')
        if (btn) {
          const dark = getTheme() === 'dark'
          const label = dark ? t('sidebar.themeLight') : t('sidebar.themeDark')
          btn.innerHTML = dark ? sunIcon : moonIcon
          btn.title = label
          btn.setAttribute('data-tooltip', label)
          btn.setAttribute('aria-label', label)
        }
      }
    })
  }
  window.dispatchEvent(new CustomEvent('clawpanel:site-message-launcher-mounted'))
  _ensureKernelPolicyInfo(el, current)
  _ensurePortableStatusLoaded(() => {
    const badgeEl = el.querySelector('#sidebar-portable-badge')
    if (badgeEl) badgeEl.innerHTML = _renderPortableBadge()
  })

  // 事件委托：只绑定一次，避免重复绑定
  if (!_delegated) {
    _delegated = true

    el.addEventListener('wheel', (e) => {
      if (document.documentElement.dataset.navLayout !== 'top_bar') return
      if (window.matchMedia?.('(max-width: 768px)').matches) return
      const nav = e.target.closest('.sidebar-nav')
      if (!nav || nav.scrollWidth <= nav.clientWidth + 2) return
      if (Math.abs(e.deltaY) >= Math.abs(e.deltaX) && e.deltaY !== 0) {
        nav.scrollLeft += e.deltaY
        e.preventDefault()
        _syncTopBarScrollState(el)
      }
    }, { passive: false })

    el.addEventListener('mouseover', (e) => {
      const target = e.target.closest('[data-tooltip]')
      if (target && el.contains(target)) _showDockTooltip(target)
      else _hideDockTooltip()
    })
    el.addEventListener('mouseleave', _hideDockTooltip)
    el.addEventListener('focusin', (e) => {
      const target = e.target.closest('[data-tooltip]')
      if (target && el.contains(target)) _showDockTooltip(target)
    })
    el.addEventListener('focusout', _hideDockTooltip)

    el.addEventListener('click', async (e) => {
      if (e.target.closest('#btn-sidebar-collapse')) {
        if (_isRailCollapsibleLayout()) {
          const next = !_isSidebarCollapsedPref()
          try { localStorage.setItem(SIDEBAR_COLLAPSE_KEY, next ? '1' : '0') } catch {}
          _syncSidebarCollapseState(el)
          _hideDockTooltip()
        }
        return
      }
      if (e.target.closest('#btn-topbar-scroll-prev')) {
        el.querySelector('.sidebar-nav')?.scrollBy?.({ left: -200, behavior: 'smooth' })
        return
      }
      if (e.target.closest('#btn-topbar-scroll-next')) {
        el.querySelector('.sidebar-nav')?.scrollBy?.({ left: 200, behavior: 'smooth' })
        return
      }
      if (e.target.closest('#btn-back-to-hub')) {
        navigate('/apps')
        _closeMobileSidebar()
        return
      }
      if (e.target.closest('[data-platform-account]')) {
        navigate('/account')
        _closeMobileSidebar()
        return
      }
      if (e.target.closest('[data-invitation-entry]')) {
        showInvitationDialog({ manual: true })
        return
      }
      // 外观显示快捷入口
      if (e.target.closest('#btn-appearance-shortcut')) {
        navigate('/settings?section=appearance')
        _closeMobileSidebar()
        return
      }
      // 导航点击
      const navItem = e.target.closest('.nav-item[data-route]')
      if (navItem) {
        e.preventDefault()
        navigate(navItem.dataset.route)
        _closeMobileSidebar()
        return
      }
      // 移动端关闭按钮
      if (e.target.closest('#btn-sidebar-close')) {
        _closeMobileSidebar()
        return
      }
      // 主题切换（在当前主题包内切换明/暗变体）
      const themeBtn = e.target.closest('#btn-theme-toggle')
      if (themeBtn) {
        toggleTheme(null, { x: e.clientX, y: e.clientY })
        return
      }
      // 内核升级提示卡：dismiss 按钮 → 仅当前会话不再显示
      const dismissBtn = e.target.closest('#btn-kernel-upgrade-dismiss')
      if (dismissBtn) {
        e.preventDefault()
        e.stopPropagation()
        try { sessionStorage.setItem(SS_DISMISSED_KERNEL_UPGRADE, '1') } catch {}
        const card = el.querySelector('#kernel-upgrade-hint')
        if (card) card.remove()
        return
      }
      // 内核升级提示卡：主体点击 → 触发一键升级流程
      const hintCard = e.target.closest('#kernel-upgrade-hint')
      if (hintCard) {
        triggerKernelUpgrade({
          onDone: () => {
            try { sessionStorage.removeItem(SS_DISMISSED_KERNEL_UPGRADE) } catch {}
            renderSidebar(el)
          },
        }).catch(err => {
          console.error('[sidebar] 内核升级触发失败:', err)
        })
        return
      }
      // 语言切换器：打开/关闭下拉
      const langBtn = e.target.closest('#btn-lang-toggle')
      if (langBtn) {
        _toggleLangDropdown(el)
        return
      }
      // 语言选项点击
      const langOpt = e.target.closest('.lang-option[data-lang]')
      if (langOpt) {
        const code = langOpt.dataset.lang
        if (code !== getLang()) {
          const shouldCloseMobile = window.matchMedia?.('(max-width: 768px)').matches
            && document.getElementById('sidebar')?.classList.contains('sidebar-open')
          _closeLangDropdown()
          await setLang(code)
          renderSidebar(el)
          reloadCurrentRoute()
          if (shouldCloseMobile) _closeMobileSidebar()
          document.getElementById(shouldCloseMobile ? 'btn-mobile-menu' : 'btn-lang-toggle')?.focus({ preventScroll: true })
        } else {
          _closeLangDropdown()
        }
        return
      }
      // 点击其他区域关闭下拉
      if (!e.target.closest('.lang-switcher')) {
        _closeLangDropdown()
      }
    })

    // 语言列表支持键盘退出，焦点回到打开它的按钮。
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.getElementById('lang-dropdown')?.classList.contains('open')) {
        e.preventDefault()
        e.stopPropagation()
        _closeLangDropdown()
        document.getElementById('btn-lang-toggle')?.focus({ preventScroll: true })
      }
    })
  }
}

function _escSidebar(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function _kernelPolicyTarget(snap) {
  return _kernelPolicyInfo?.recommended || snap?.target || ''
}

function _isRunningGatewayBelowTarget(snap) {
  if (!snap?.version) return false
  const target = _kernelPolicyTarget(snap)
  return target ? recommendedIsNewer(target, snap.version) : !snap.isLatest
}

function _ensureKernelPolicyInfo(el, currentRoute) {
  if (isSwitchHubRoute(currentRoute)) return
  if (getActiveEngineId() !== 'openclaw' || resolveEngineIdByRoute(currentRoute) !== 'openclaw') return
  const snap = getKernelSnapshot()
  if (!snap?.version) return
  const now = Date.now()
  if (_kernelPolicyLoading) return
  if (_kernelPolicyInfo && now - _kernelPolicyFetchedAt < KERNEL_POLICY_TTL) return

  _kernelPolicyLoading = true
  api.getVersionInfo()
    .then(info => {
      _kernelPolicyInfo = info || null
      _kernelPolicyFetchedAt = Date.now()
      if (el?.isConnected) renderSidebar(el)
    })
    .catch(() => {})
    .finally(() => { _kernelPolicyLoading = false })
}

function _renderKernelUpgradeHint(currentRoute) {
  if (isSwitchHubRoute(currentRoute)) return ''
  if (getActiveEngineId() !== 'openclaw' || resolveEngineIdByRoute(currentRoute) !== 'openclaw') return ''
  if (sessionStorage.getItem(SS_DISMISSED_KERNEL_UPGRADE) === '1') return ''

  const snap = getKernelSnapshot()
  if (!snap || !snap.version) return ''
  if (!snap.aboveFloor) return ''
  if (!_isRunningGatewayBelowTarget(snap)) return ''

  const arrowIcon = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>'
  const sparkIcon = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L13.5 8.5 20 10l-6.5 1.5L12 18l-1.5-6.5L4 10l6.5-1.5z"/></svg>'

  const fromLabel = snap.versionLabel || snap.version
  const toLabel = _kernelPolicyTarget(snap)
  const hintTitle = t('kernel.upgradeHint.title')
  const hintMeta = t('kernel.upgradeHint.subtitle', { from: fromLabel, to: toLabel })
  const hintTooltip = `${hintTitle} · ${hintMeta}`

  return `
    <div class="kernel-upgrade-hint" id="kernel-upgrade-hint" role="button" tabindex="0" title="${_escSidebar(hintTooltip)}" data-tooltip="${_escSidebar(hintTooltip)}">
      <div class="kernel-upgrade-hint-icon">${sparkIcon}</div>
      <div class="kernel-upgrade-hint-body">
        <div class="kernel-upgrade-hint-title">${_escSidebar(hintTitle)}</div>
        <div class="kernel-upgrade-hint-meta">${_escSidebar(hintMeta)}</div>
      </div>
      <div class="kernel-upgrade-hint-arrow">${arrowIcon}</div>
      <button class="kernel-upgrade-hint-dismiss" id="btn-kernel-upgrade-dismiss" title="${_escSidebar(t('kernel.upgradeHint.dismissTooltip'))}" aria-label="${_escSidebar(t('kernel.upgradeHint.dismissTooltip'))}">×</button>
    </div>
  `
}

// === 移动端侧边栏 ===
function _closeMobileSidebar() {
  const sidebar = document.getElementById('sidebar')
  const overlay = document.getElementById('sidebar-overlay')
  if (sidebar) sidebar.classList.remove('sidebar-open')
  if (overlay) overlay.classList.remove('visible')
}

export function openMobileSidebar() {
  const sidebar = document.getElementById('sidebar')
  if (!sidebar) return
  sidebar.classList.add('sidebar-open')
  let overlay = document.getElementById('sidebar-overlay')
  if (!overlay) {
    overlay = document.createElement('div')
    overlay.id = 'sidebar-overlay'
    overlay.className = 'sidebar-overlay'
    overlay.addEventListener('click', _closeMobileSidebar)
    document.getElementById('app').appendChild(overlay)
  }
  requestAnimationFrame(() => overlay.classList.add('visible'))
}

function _closeLangDropdown() {
  const sw = document.getElementById('lang-switcher')
  const dd = document.getElementById('lang-dropdown')
  const sidebar = document.getElementById('sidebar')
  if (dd) dd.classList.remove('open')
  if (sw) sw.classList.remove('open')
  if (sidebar) sidebar.classList.remove('lang-menu-open')
  document.getElementById('btn-lang-toggle')?.setAttribute('aria-expanded', 'false')
}

function _toggleLangDropdown(sidebarEl) {
  const sw = document.getElementById('lang-switcher')
  const dd = document.getElementById('lang-dropdown')
  const sidebar = sidebarEl?.id === 'sidebar' ? sidebarEl : document.getElementById('sidebar')
  if (!dd) return
  if (dd.classList.contains('open')) {
    _closeLangDropdown()
    return
  }
  dd.classList.add('open')
  document.getElementById('btn-lang-toggle')?.setAttribute('aria-expanded', 'true')
  if (sw) sw.classList.add('open')
  if (sidebar) sidebar.classList.add('lang-menu-open')
  const searchInput = dd.querySelector('#lang-search')
  if (searchInput) {
    searchInput.value = ''
    _filterLangOptions('')
    requestAnimationFrame(() => searchInput.focus())
    searchInput.oninput = () => _filterLangOptions(searchInput.value)
  }
}

function _filterLangOptions(query) {
  const opts = document.querySelectorAll('#lang-options .lang-option')
  const q = query.toLowerCase().trim()
  opts.forEach(opt => {
    if (!q) { opt.style.display = ''; return }
    const label = (opt.querySelector('.lang-option-label')?.textContent || '').toLowerCase()
    const code = (opt.querySelector('.lang-option-code')?.textContent || '').toLowerCase()
    opt.style.display = (label.includes(q) || code.includes(q)) ? '' : 'none'
  })
}
