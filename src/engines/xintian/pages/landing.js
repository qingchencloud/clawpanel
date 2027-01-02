/**
 * 心甜Claw · 产品落地页 (/x/landing)
 * ------------------------------------------------------------------
 * 对齐 心甜Claw (v1.2.103) 官方产品定位与温润纸墨 / 深色精密双态编辑视觉体系：
 * - 非阻塞探测本机 心甜Claw 安装/运行态（已安装时一键启动、检查更新）
 * - 交互式双皮肤 & 三场景桌面端预览窗（日常办公 / AI 客服 / 写代码）
 * - 三大核心场景 + 八大能力 Bento 矩阵 + 个人版 vs 企业团队版对比
 * - 全可见文本走 i18n（engine.xt*），全外部链接经 openExternalUrl()
 */
import { t } from '../../../lib/i18n.js'
import { api, openExternalUrl } from '../../../lib/tauri-api.js'
import { navigate } from '../../../router.js'
import { onThemeChange } from '../../../lib/theme.js'
import { toast } from '../../../components/toast.js'

const APP_ID       = 'xintian-claw'
const WEBSITE_URL  = 'https://xtclaw.xtnet.cc/'
const DOWNLOAD_URL = 'https://xtclaw.xtnet.cc/download'
const HELP_URL     = 'https://xtclaw.xtnet.cc/articles'
const LOGO_SRC_SM  = '/images/xintian/logo-icon-64.png'
const LOGO_SRC     = '/images/xintian/logo-icon-128.png'

const ICON = {
  play: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
  download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  external: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`,
  book: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h7M9 11h7"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`,
  arrowRight: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>`,
  office: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>`,
  service: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`,
  code: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/><line x1="14" y1="4" x2="10" y2="20"/></svg>`,
  swarm: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  kb: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 8h6M9 12h4"/></svg>`,
  ide: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><polyline points="9 10 6 12 9 14"/><polyline points="15 10 18 12 15 14"/><line x1="13" y1="9" x2="11" y2="15"/></svg>`,
  mcp: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4"/><path d="M12 18v4"/><path d="M4.93 4.93l2.83 2.83"/><path d="M16.24 16.24l2.83 2.83"/><path d="M2 12h4"/><path d="M18 12h4"/><path d="M4.93 19.07l2.83-2.83"/><path d="M16.24 7.76l2.83-2.83"/><circle cx="12" cy="12" r="3"/></svg>`,
  ssh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><line x1="6" y1="7" x2="6.01" y2="7"/><line x1="6" y1="17" x2="6.01" y2="17"/></svg>`,
  voice: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>`,
  remote: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2" width="10" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/><path d="M2 8a6 6 0 0 1 0 8"/><path d="M22 8a6 6 0 0 0 0 8"/></svg>`,
}

let _mountToken = 0
let _offThemeChange = null

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeVer(v) {
  return String(v || '').replace(/^v/i, '').trim()
}

function openSafeUrl(url) {
  if (!url) return
  openExternalUrl(url).catch(err => {
    toast(err?.message || String(err), 'error')
  })
}

function getDefaultSkin() {
  return document.documentElement?.dataset?.theme === 'dark' ? 'precision' : 'paper'
}

function buildMockupPanes() {
  return [
    {
      id: 'office',
      user: t('engine.xtMockupOfficeUser'),
      ai1: t('engine.xtMockupOfficeAi1'),
      tools: [
        { name: t('engine.xtMockupOfficeTool1Name'), desc: t('engine.xtMockupOfficeTool1Desc') },
        { name: t('engine.xtMockupOfficeTool2Name'), desc: t('engine.xtMockupOfficeTool2Desc') },
      ],
      ai2: t('engine.xtMockupOfficeAi2'),
      chips: [t('engine.xtMockupOfficeChip1'), t('engine.xtMockupOfficeChip2'), t('engine.xtMockupOfficeChip3')],
    },
    {
      id: 'service',
      user: t('engine.xtMockupServiceUser'),
      ai1: t('engine.xtMockupServiceAi1'),
      tools: [
        { name: t('engine.xtMockupServiceTool1Name'), desc: t('engine.xtMockupServiceTool1Desc') },
        { name: t('engine.xtMockupServiceTool2Name'), desc: t('engine.xtMockupServiceTool2Desc') },
      ],
      ai2: t('engine.xtMockupServiceAi2'),
      chips: [t('engine.xtMockupServiceChip1'), t('engine.xtMockupServiceChip2'), t('engine.xtMockupServiceChip3')],
    },
    {
      id: 'code',
      user: t('engine.xtMockupCodeUser'),
      ai1: t('engine.xtMockupCodeAi1'),
      tools: [
        { name: t('engine.xtMockupCodeTool1Name'), desc: t('engine.xtMockupCodeTool1Desc') },
        { name: t('engine.xtMockupCodeTool2Name'), desc: t('engine.xtMockupCodeTool2Desc') },
      ],
      ai2: t('engine.xtMockupCodeAi2'),
      chips: [t('engine.xtMockupCodeChip1'), t('engine.xtMockupCodeChip2'), t('engine.xtMockupCodeChip3')],
    },
  ]
}

function getScenarios() {
  return [
    {
      id: 'office',
      icon: ICON.office,
      badge: t('engine.xtSceneOfficeBadge'),
      title: t('engine.xtSceneOfficeTitle'),
      desc: t('engine.xtSceneOfficeDesc'),
      bullets: [t('engine.xtSceneOfficeLi1'), t('engine.xtSceneOfficeLi2'), t('engine.xtSceneOfficeLi3')],
      tags: [t('engine.xtSceneOfficeTag1'), t('engine.xtSceneOfficeTag2'), t('engine.xtSceneOfficeTag3')],
    },
    {
      id: 'service',
      icon: ICON.service,
      badge: t('engine.xtSceneServiceBadge'),
      title: t('engine.xtSceneServiceTitle'),
      desc: t('engine.xtSceneServiceDesc'),
      bullets: [t('engine.xtSceneServiceLi1'), t('engine.xtSceneServiceLi2'), t('engine.xtSceneServiceLi3')],
      tags: [t('engine.xtSceneServiceTag1'), t('engine.xtSceneServiceTag2'), t('engine.xtSceneServiceTag3')],
    },
    {
      id: 'code',
      icon: ICON.code,
      badge: t('engine.xtSceneCodeBadge'),
      title: t('engine.xtSceneCodeTitle'),
      desc: t('engine.xtSceneCodeDesc'),
      bullets: [t('engine.xtSceneCodeLi1'), t('engine.xtSceneCodeLi2'), t('engine.xtSceneCodeLi3')],
      tags: [t('engine.xtSceneCodeTag1'), t('engine.xtSceneCodeTag2'), t('engine.xtSceneCodeTag3')],
    },
  ]
}

function getBentoCards() {
  return [
    {
      span: 'span-6',
      icon: ICON.swarm,
      title: t('engine.xtFeatSwarmTitle'),
      desc: t('engine.xtFeatSwarmDesc'),
      tags: [t('engine.xtFeatSwarmTag1'), t('engine.xtFeatSwarmTag2'), t('engine.xtFeatSwarmTag3')],
    },
    {
      span: 'span-6',
      icon: ICON.kb,
      title: t('engine.xtFeatKbTitle'),
      desc: t('engine.xtFeatKbDesc'),
      tags: [t('engine.xtFeatKbTag1'), t('engine.xtFeatKbTag2'), t('engine.xtFeatKbTag3')],
    },
    { span: 'span-4', icon: ICON.service, title: t('engine.xtFeatCsTitle'),     desc: t('engine.xtFeatCsDesc') },
    { span: 'span-4', icon: ICON.ide,     title: t('engine.xtFeatIdeTitle'),    desc: t('engine.xtFeatIdeDesc') },
    { span: 'span-4', icon: ICON.mcp,     title: t('engine.xtFeatMcpTitle'),    desc: t('engine.xtFeatMcpDesc') },
    { span: 'span-4', icon: ICON.ssh,     title: t('engine.xtFeatSshTitle'),    desc: t('engine.xtFeatSshDesc') },
    { span: 'span-4', icon: ICON.voice,   title: t('engine.xtFeatVoiceTitle'),  desc: t('engine.xtFeatVoiceDesc') },
    { span: 'span-4', icon: ICON.remote,  title: t('engine.xtFeatRemoteTitle'), desc: t('engine.xtFeatRemoteDesc') },
  ]
}

function renderHostControls(root, state) {
  const pill = root.querySelector('#xt-host-pill')
  const actions = root.querySelector('#xt-hero-actions')
  const updateSlot = root.querySelector('#xt-update-slot')
  const personalCta = root.querySelector('#xt-edition-personal-cta')
  const bottomCta = root.querySelector('#xt-bottom-cta')
  const ver = normalizeVer(state.version)

  if (pill) {
    if (state.installed) {
      const label = state.running
        ? (ver ? t('engine.xtHostInstalledRunning', { version: ver }) : t('engine.xtHostInstalledRunningNoVer'))
        : (ver ? t('engine.xtHostInstalled', { version: ver }) : t('engine.xtHostInstalledNoVer'))
      pill.className = `xt-hero-kicker ${state.running ? 'is-host-running' : 'is-host-installed'}`
      pill.innerHTML = `<span class="xt-kicker-dot"></span><span>${esc(label)}</span>`
    } else {
      pill.className = 'xt-hero-kicker'
      pill.innerHTML = `<span class="xt-kicker-dot"></span><span>${esc(t('engine.xtHeroEyebrow'))}</span>`
    }
  }

  if (actions) {
    if (state.installed) {
      const upd = state.updateInfo
      const updLabel = state.checkingUpdate
        ? t('engine.xtCheckingUpdate')
        : (upd && !upd.hasUpdate
          ? (upd.latestVersion || ver
            ? t('engine.xtUpToDateVersion', { version: upd.latestVersion || ver })
            : t('engine.xtUpToDateNoVer'))
          : t('engine.xtCtaCheckUpdate'))

      actions.innerHTML = `
        <button type="button" class="xt-btn xt-btn--primary" data-xt-action="launch" ${state.launching ? 'disabled' : ''}>
          ${ICON.play}
          <span>${esc(state.launching ? t('engine.xtLaunching') : t('engine.xtCtaLaunch'))}</span>
        </button>
        <button type="button" class="xt-btn xt-btn--ghost${upd && !upd.hasUpdate ? ' is-uptodate' : ''}" data-xt-action="check-update" ${state.checkingUpdate ? 'disabled' : ''}>
          ${upd && !upd.hasUpdate ? ICON.check : ICON.refresh}
          <span>${esc(updLabel)}</span>
        </button>
        <button type="button" class="xt-btn xt-btn--ghost" data-xt-action="website">
          <span>${esc(t('engine.xtCtaVisitSite'))}</span>
          ${ICON.external}
        </button>
        <button type="button" class="xt-btn xt-btn--text" data-xt-action="help">
          ${ICON.book}
          <span>${esc(t('engine.xtFootSupport'))}</span>
        </button>
      `
    } else {
      actions.innerHTML = `
        <button type="button" class="xt-btn xt-btn--primary" data-xt-action="download">
          ${ICON.download}
          <span>${esc(t('engine.xtCtaDownloadWin'))}</span>
        </button>
        <button type="button" class="xt-btn xt-btn--ghost" data-xt-action="website">
          <span>${esc(t('engine.xtCtaVisitSite'))}</span>
          ${ICON.external}
        </button>
        <button type="button" class="xt-btn xt-btn--ghost" data-xt-action="help">
          ${ICON.book}
          <span>${esc(t('engine.xtFootSupport'))}</span>
        </button>
      `
    }
  }

  if (updateSlot) {
    const upd = state.installed ? state.updateInfo : null
    if (upd?.hasUpdate) {
      const latest = upd.latestVersion || ''
      updateSlot.innerHTML = `
        <div class="xt-update-banner is-available">
          <span class="xt-update-dot"></span>
          <span class="xt-update-text">${esc(t('engine.xtUpdateFound', { version: latest }))}</span>
          <button type="button" class="xt-update-dl-btn" data-xt-action="download-update">
            <span>${esc(t('engine.xtDownloadNewVersion'))}</span>
            ${ICON.arrowRight}
          </button>
        </div>
      `
    } else if (upd && !upd.hasUpdate) {
      const latest = upd.latestVersion || upd.currentVersion || ver
      updateSlot.innerHTML = `
        <div class="xt-update-banner is-current">
          <span class="xt-update-dot"></span>
          <span class="xt-update-text">${esc(latest ? t('engine.xtUpToDateVersion', { version: latest }) : t('engine.xtUpToDateNoVer'))}</span>
        </div>
      `
    } else {
      updateSlot.innerHTML = ''
    }
  }

  if (personalCta) {
    if (state.installed) {
      personalCta.dataset.xtAction = 'launch'
      personalCta.disabled = Boolean(state.launching)
      personalCta.innerHTML = `${ICON.play}<span>${esc(state.launching ? t('engine.xtLaunching') : t('engine.xtCtaLaunch'))}</span>`
    } else {
      personalCta.dataset.xtAction = 'download'
      personalCta.disabled = false
      personalCta.innerHTML = `${ICON.download}<span>${esc(t('engine.xtCtaDownloadWin'))}</span>`
    }
  }

  if (bottomCta) {
    if (state.installed) {
      bottomCta.dataset.xtAction = 'launch'
      bottomCta.disabled = Boolean(state.launching)
      bottomCta.innerHTML = `${ICON.play}<span>${esc(state.launching ? t('engine.xtLaunching') : t('engine.xtCtaLaunch'))}</span>`
    } else {
      bottomCta.dataset.xtAction = 'download'
      bottomCta.disabled = false
      bottomCta.innerHTML = `${ICON.download}<span>${esc(t('engine.xtCtaPrimary'))}</span>`
    }
  }
}

async function fetchXintianStatus() {
  if (typeof api?.switchAppsStatus !== 'function') return null
  try {
    const res = await api.switchAppsStatus()
    const list = Array.isArray(res?.apps) ? res.apps : (Array.isArray(res) ? res : [])
    return list.find(a => a?.id === APP_ID) || null
  } catch (_) {
    return null
  }
}

async function hydrateHostStatus(root, state, mountToken) {
  const xtApp = await fetchXintianStatus()
  if (mountToken !== _mountToken) return
  state.hostLoaded = true
  if (xtApp && xtApp.installed) {
    state.installed = true
    state.running = Boolean(xtApp.running)
    state.version = xtApp.version || ''
    state.downloadUrl = xtApp.downloadUrl || DOWNLOAD_URL
  } else {
    state.installed = false
    state.running = false
    state.version = ''
  }
  renderHostControls(root, state)
}

export async function render() {
  const mountToken = ++_mountToken
  const root = document.createElement('div')
  root.className = 'page'
  root.dataset.engine = 'xintian'

  const state = {
    hostLoaded: false,
    installed: false,
    running: false,
    version: '',
    downloadUrl: DOWNLOAD_URL,
    launching: false,
    checkingUpdate: false,
    updateInfo: null,
    skin: getDefaultSkin(),
    sceneTab: 'office',
  }

  const mockupPanes = buildMockupPanes()
  const scenarios = getScenarios()
  const bentoCards = getBentoCards()

  const proofItems = [
    t('engine.xtProofPlatform'),
    t('engine.xtProofPayg'),
    t('engine.xtProofTeam'),
    t('engine.xtProofLocal'),
  ].map(label => `
    <span class="xt-proof-item">
      <span class="xt-proof-dot"></span>
      <span>${esc(label)}</span>
    </span>
  `).join('')

  const mockupPanesHtml = mockupPanes.map(p => `
    <div class="xt-mockup-pane${p.id === state.sceneTab ? ' is-active' : ''}" data-mockup-pane="${esc(p.id)}">
      <div class="xt-msg-user">${esc(p.user)}</div>
      <div class="xt-msg-ai">${esc(p.ai1)}</div>
      <div class="xt-msg-tools">
        ${p.tools.map(tool => `
          <div class="xt-msg-tool">
            <span class="xt-msg-tool-dot"></span>
            <span class="xt-msg-tool-name">${esc(tool.name)}</span>
            <span class="xt-msg-tool-desc">${esc(tool.desc)}</span>
          </div>
        `).join('')}
      </div>
      <div class="xt-msg-ai">${esc(p.ai2)}</div>
      <div class="xt-msg-chips">
        ${p.chips.map(ch => `
          <span class="xt-msg-chip"><span class="xt-msg-chip-dot"></span><span>${esc(ch)}</span></span>
        `).join('')}
      </div>
    </div>
  `).join('')

  const scenariosHtml = scenarios.map((sc, i) => `
    <article class="xt-scene-card" style="--xt-i:${i}">
      <div class="xt-scene-head">
        <div class="xt-scene-icon">${sc.icon}</div>
        <span class="xt-scene-badge">${esc(sc.badge)}</span>
      </div>
      <h3 class="xt-scene-title">${esc(sc.title)}</h3>
      <p class="xt-scene-desc">${esc(sc.desc)}</p>
      <ul class="xt-scene-list">
        ${sc.bullets.map(b => `<li>${ICON.check}<span>${esc(b)}</span></li>`).join('')}
      </ul>
      <div class="xt-scene-tags">
        ${sc.tags.map(tag => `<span class="xt-scene-tag">${esc(tag)}</span>`).join('')}
      </div>
    </article>
  `).join('')

  const bentoHtml = bentoCards.map((c, i) => `
    <article class="xt-bento-card xt-bento-${c.span}" style="--xt-i:${i}">
      <div class="xt-bento-icon">${c.icon}</div>
      <h3 class="xt-bento-title">${esc(c.title)}</h3>
      <p class="xt-bento-desc">${esc(c.desc)}</p>
      ${Array.isArray(c.tags) && c.tags.length ? `
        <div class="xt-bento-tags">
          ${c.tags.map(tag => `<span class="xt-bento-tag">${esc(tag)}</span>`).join('')}
        </div>
      ` : ''}
    </article>
  `).join('')

  const personalBullets = [
    t('engine.xtEdPersonalLi1'),
    t('engine.xtEdPersonalLi2'),
    t('engine.xtEdPersonalLi3'),
    t('engine.xtEdPersonalLi4'),
  ].map(li => `<li>${ICON.check}<span>${esc(li)}</span></li>`).join('')

  const enterpriseBullets = [
    t('engine.xtEdEnterpriseLi1'),
    t('engine.xtEdEnterpriseLi2'),
    t('engine.xtEdEnterpriseLi3'),
    t('engine.xtEdEnterpriseLi4'),
  ].map(li => `<li>${ICON.check}<span>${esc(li)}</span></li>`).join('')

  const ctaBullets = [
    t('engine.xtBulletInstall'),
    t('engine.xtBulletLogin'),
    t('engine.xtBulletSync'),
    t('engine.xtBulletSafe'),
  ].map(b => `<li class="xt-bullet">${ICON.check}<span>${esc(b)}</span></li>`).join('')

  root.innerHTML = `
    <div class="xt-stage">
      <!-- 1 · Editorial Hero + Dual-Skin Preview -->
      <section class="xt-hero-section">
        <div class="xt-hero-grid" aria-hidden="true"></div>
        <div class="xt-container" style="margin-bottom:14px">
          <button type="button" class="xt-btn xt-btn--ghost" data-xt-action="back-hub" style="height:32px;padding:0 12px;font-size:12.5px">
            <span>← ${esc(t('sw.backToHub'))}</span>
          </button>
        </div>
        <div class="xt-container xt-hero-layout">
          <div class="xt-hero-copy">
            <div id="xt-host-pill" class="xt-hero-kicker">
              <span class="xt-kicker-dot"></span>
              <span>${esc(t('engine.xtHeroEyebrow'))}</span>
            </div>
            <h1 class="xt-hero-title">
              ${esc(t('engine.xtHeroTitleA'))}<span class="xt-hero-accent">${esc(t('engine.xtHeroTitleB'))}</span>
            </h1>
            <p class="xt-hero-sub">${esc(t('engine.xtHeroSub'))}</p>
            <div id="xt-hero-actions" class="xt-hero-actions"></div>
            <div id="xt-update-slot" class="xt-update-slot" aria-live="polite"></div>
            <div class="xt-proof-strip">${proofItems}</div>
          </div>

          <div class="xt-mockup-shell">
            <div class="xt-mockup-skin-bar">
              <span class="xt-mockup-skin-label">${esc(t('engine.xtMockupLabel'))}</span>
              <div class="xt-mockup-skin-seg" role="group" aria-label="${esc(t('engine.xtMockupLabel'))}">
                <button type="button" class="xt-mockup-skin-btn${state.skin === 'paper' ? ' is-active' : ''}" data-mockup-skin="paper" aria-pressed="${state.skin === 'paper'}">${esc(t('engine.xtSkinPaper'))}</button>
                <button type="button" class="xt-mockup-skin-btn${state.skin === 'precision' ? ' is-active' : ''}" data-mockup-skin="precision" aria-pressed="${state.skin === 'precision'}">${esc(t('engine.xtSkinPrecision'))}</button>
              </div>
            </div>
            <div id="xt-hero-mockup" class="xt-mockup" data-skin="${esc(state.skin)}">
              <div class="xt-mockup-bar">
                <span class="xt-mockup-dot"></span>
                <span class="xt-mockup-dot"></span>
                <span class="xt-mockup-dot"></span>
                <span class="xt-mockup-bar-title">${esc(t('engine.xtMockupTitle'))}</span>
              </div>
              <div class="xt-mockup-body">
                <div class="xt-mockup-header">
                  <div class="xt-mockup-avatar">
                    <img src="${LOGO_SRC_SM}" srcset="${LOGO_SRC_SM} 1x, ${LOGO_SRC} 2x" alt="Xintian Claw" width="22" height="22">
                  </div>
                  <span class="xt-mockup-name">${esc(t('engine.xtMockupTitle'))}</span>
                  <span class="xt-mockup-role">${esc(t('engine.xtMockupRole'))}</span>
                  <span class="xt-mockup-online"><span class="xt-mockup-online-dot"></span>${esc(t('engine.xtMockupOnline'))}</span>
                </div>
                <div class="xt-mockup-tabs" role="tablist">
                  <button type="button" class="xt-mockup-tab is-active" role="tab" aria-selected="true" data-mockup-tab="office">${esc(t('engine.xtMockupTabOffice'))}</button>
                  <button type="button" class="xt-mockup-tab" role="tab" aria-selected="false" data-mockup-tab="service">${esc(t('engine.xtMockupTabService'))}</button>
                  <button type="button" class="xt-mockup-tab" role="tab" aria-selected="false" data-mockup-tab="code">${esc(t('engine.xtMockupTabCode'))}</button>
                </div>
                <div class="xt-mockup-msgs">${mockupPanesHtml}</div>
                <div class="xt-mockup-input">
                  <div class="xt-mockup-input-box">${esc(t('engine.xtMockupComposer'))}</div>
                  <div class="xt-mockup-send" aria-hidden="true">${ICON.arrowRight}</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 2 · Three Core Scenarios -->
      <section class="xt-section xt-scene-section">
        <div class="xt-container">
          <div class="xt-section-head">
            <div class="xt-section-kicker"><span class="xt-kicker-dot"></span><span>${esc(t('engine.xtScenesEyebrow'))}</span></div>
            <h2 class="xt-section-title">${esc(t('engine.xtScenesTitle'))}</h2>
            <p class="xt-section-sub">${esc(t('engine.xtScenesSub'))}</p>
          </div>
          <div class="xt-scene-grid">${scenariosHtml}</div>
        </div>
      </section>

      <!-- 3 · 8-Card Capability Bento Grid -->
      <section class="xt-section xt-bento-section">
        <div class="xt-container">
          <div class="xt-section-head">
            <div class="xt-section-kicker"><span class="xt-kicker-dot"></span><span>${esc(t('engine.xtFeaturesEyebrow'))}</span></div>
            <h2 class="xt-section-title">${esc(t('engine.xtFeaturesTitle'))}</h2>
            <p class="xt-section-sub">${esc(t('engine.xtFeaturesSub'))}</p>
          </div>
          <div class="xt-bento">${bentoHtml}</div>
        </div>
      </section>

      <!-- 4 · Personal vs Enterprise Dual-Edition Comparison -->
      <section class="xt-section xt-edition-section">
        <div class="xt-container">
          <div class="xt-section-head">
            <div class="xt-section-kicker"><span class="xt-kicker-dot"></span><span>${esc(t('engine.xtEditionsEyebrow'))}</span></div>
            <h2 class="xt-section-title">${esc(t('engine.xtEditionsTitle'))}</h2>
            <p class="xt-section-sub">${esc(t('engine.xtEditionsSub'))}</p>
          </div>
          <div class="xt-edition-grid">
            <article class="xt-edition-card">
              <div class="xt-edition-badge">${esc(t('engine.xtEdPersonalBadge'))}</div>
              <h3 class="xt-edition-title">${esc(t('engine.xtEdPersonalTitle'))}</h3>
              <p class="xt-edition-desc">${esc(t('engine.xtEdPersonalDesc'))}</p>
              <ul class="xt-edition-list">${personalBullets}</ul>
              <div class="xt-edition-actions">
                <button type="button" id="xt-edition-personal-cta" class="xt-btn xt-btn--primary" data-xt-action="download">
                  ${ICON.download}
                  <span>${esc(t('engine.xtCtaDownloadWin'))}</span>
                </button>
                <button type="button" class="xt-btn xt-btn--ghost" data-xt-action="help">
                  ${ICON.book}
                  <span>${esc(t('engine.xtFootSupport'))}</span>
                </button>
              </div>
            </article>

            <article class="xt-edition-card is-featured">
              <div class="xt-edition-pill">${esc(t('engine.xtEdEnterprisePill'))}</div>
              <div class="xt-edition-badge is-brand">${esc(t('engine.xtEdEnterpriseBadge'))}</div>
              <h3 class="xt-edition-title">${esc(t('engine.xtEdEnterpriseTitle'))}</h3>
              <p class="xt-edition-desc">${esc(t('engine.xtEdEnterpriseDesc'))}</p>
              <ul class="xt-edition-list">${enterpriseBullets}</ul>
              <div class="xt-edition-actions">
                <button type="button" class="xt-btn xt-btn--primary" data-xt-action="website">
                  <span>${esc(t('engine.xtCtaVisitSite'))}</span>
                  ${ICON.external}
                </button>
                <button type="button" class="xt-btn xt-btn--ghost" data-xt-action="help">
                  ${ICON.book}
                  <span>${esc(t('engine.xtFootSupport'))}</span>
                </button>
              </div>
            </article>
          </div>
        </div>
      </section>

      <!-- 5 · Dark Architectural CTA Band -->
      <section class="xt-cta-band">
        <div class="xt-container xt-cta-inner">
          <div class="xt-cta-kicker"><span class="xt-kicker-dot"></span><span>${esc(t('engine.xtCtaEyebrow'))}</span></div>
          <h2 class="xt-cta-title">${esc(t('engine.xtCtaTitle'))}</h2>
          <p class="xt-cta-sub">${esc(t('engine.xtCtaSub'))}</p>
          <div class="xt-cta-actions">
            <button type="button" id="xt-bottom-cta" class="xt-btn xt-btn--on-dark-primary" data-xt-action="download">
              ${ICON.download}
              <span>${esc(t('engine.xtCtaPrimary'))}</span>
            </button>
            <button type="button" class="xt-btn xt-btn--on-dark-ghost" data-xt-action="website">
              <span>${esc(t('engine.xtCtaSecondary'))}</span>
              ${ICON.external}
            </button>
            <button type="button" class="xt-btn xt-btn--on-dark-ghost" data-xt-action="help">
              ${ICON.book}
              <span>${esc(t('engine.xtFootSupport'))}</span>
            </button>
          </div>
          <ul class="xt-cta-bullets">${ctaBullets}</ul>
        </div>
      </section>

      <!-- 6 · Footer -->
      <footer class="xt-foot">
        <div class="xt-container xt-foot-inner">
          <div class="xt-foot-brand">
            <img class="xt-foot-logo" src="${LOGO_SRC_SM}" srcset="${LOGO_SRC_SM} 1x, ${LOGO_SRC} 2x" alt="Xintian Claw" width="18" height="18">
            <span>${esc(t('engine.xtFootBrand'))}</span>
          </div>
          <div class="xt-foot-links">
            <button type="button" class="xt-foot-link" data-xt-action="website">${esc(t('engine.xtFootHome'))}</button>
            <span class="xt-foot-sep" aria-hidden="true">·</span>
            <button type="button" class="xt-foot-link" data-xt-action="download">${esc(t('engine.xtFootDownload'))}</button>
            <span class="xt-foot-sep" aria-hidden="true">·</span>
            <button type="button" class="xt-foot-link" data-xt-action="help">${esc(t('engine.xtFootSupport'))}</button>
          </div>
        </div>
      </footer>
    </div>
  `

  // Render default hero CTAs immediately so the page is interactive synchronously
  renderHostControls(root, state)

  // Event delegation for actions, skin switcher, and scenario tabs
  root.addEventListener('click', async (e) => {
    const skinBtn = e.target.closest('[data-mockup-skin]')
    if (skinBtn) {
      const nextSkin = skinBtn.dataset.mockupSkin === 'precision' ? 'precision' : 'paper'
      state.skin = nextSkin
      const mockup = root.querySelector('#xt-hero-mockup')
      if (mockup) mockup.dataset.skin = nextSkin
      root.querySelectorAll('[data-mockup-skin]').forEach(btn => {
        const active = btn.dataset.mockupSkin === nextSkin
        btn.classList.toggle('is-active', active)
        btn.setAttribute('aria-pressed', active ? 'true' : 'false')
      })
      return
    }

    const tabBtn = e.target.closest('[data-mockup-tab]')
    if (tabBtn) {
      const nextTab = tabBtn.dataset.mockupTab || 'office'
      state.sceneTab = nextTab
      root.querySelectorAll('[data-mockup-tab]').forEach(btn => {
        const active = btn.dataset.mockupTab === nextTab
        btn.classList.toggle('is-active', active)
        btn.setAttribute('aria-selected', active ? 'true' : 'false')
      })
      root.querySelectorAll('[data-mockup-pane]').forEach(pane => {
        pane.classList.toggle('is-active', pane.dataset.mockupPane === nextTab)
      })
      return
    }

    const trigger = e.target.closest('[data-xt-action]')
    if (!trigger) return
    const action = trigger.dataset.xtAction

    if (action === 'back-hub') {
      navigate('/apps')
      return
    }
    if (action === 'download') {
      openSafeUrl(DOWNLOAD_URL)
      return
    }
    if (action === 'download-update') {
      openSafeUrl(state.updateInfo?.downloadUrl || state.downloadUrl || DOWNLOAD_URL)
      return
    }
    if (action === 'help') {
      openSafeUrl(HELP_URL)
      return
    }
    if (action === 'website') {
      openSafeUrl(WEBSITE_URL)
      return
    }

    if (action === 'launch') {
      if (state.launching || typeof api?.switchAppLaunch !== 'function') return
      state.launching = true
      renderHostControls(root, state)
      try {
        await api.switchAppLaunch({ appId: APP_ID })
        if (mountToken !== _mountToken) return
        toast(t('engine.xtLaunchSuccess'), 'success')
        const refreshed = await fetchXintianStatus()
        if (mountToken !== _mountToken) return
        if (refreshed) {
          state.installed = Boolean(refreshed.installed)
          state.running = Boolean(refreshed.running)
          if (refreshed.version) state.version = refreshed.version
        }
      } catch (err) {
        if (mountToken !== _mountToken) return
        toast(err?.message || t('engine.xtLaunchFailed'), 'error')
      } finally {
        state.launching = false
        if (mountToken === _mountToken) renderHostControls(root, state)
      }
      return
    }

    if (action === 'check-update') {
      if (state.checkingUpdate || typeof api?.switchAppCheckUpdate !== 'function') return
      state.checkingUpdate = true
      renderHostControls(root, state)
      try {
        const res = await api.switchAppCheckUpdate({ appId: APP_ID })
        if (mountToken !== _mountToken) return
        const latestVer = normalizeVer(res?.latestVersion || res?.currentVersion || state.version)
        const currentVer = normalizeVer(res?.currentVersion || state.version)
        const hasUpdate = Boolean(res?.hasUpdate)
        state.updateInfo = {
          hasUpdate,
          latestVersion: latestVer,
          currentVersion: currentVer,
          downloadUrl: res?.downloadUrl || state.downloadUrl || DOWNLOAD_URL,
        }
        if (hasUpdate) {
          toast(t('engine.xtUpdateFound', { version: latestVer }), 'info')
        } else {
          toast(
            latestVer ? t('engine.xtUpToDateVersion', { version: latestVer }) : t('engine.xtUpToDateNoVer'),
            'info'
          )
        }
      } catch (err) {
        if (mountToken !== _mountToken) return
        toast(err?.message || t('engine.xtUpdateCheckFailed'), 'error')
      } finally {
        state.checkingUpdate = false
        if (mountToken === _mountToken) renderHostControls(root, state)
      }
    }
  })

  // 订阅明暗主题实时切换，联动首屏预览窗皮肤
  _offThemeChange?.()
  _offThemeChange = onThemeChange(theme => {
    if (!root.isConnected || mountToken !== _mountToken) return
    const nextSkin = theme === 'dark' ? 'precision' : 'paper'
    state.skin = nextSkin
    const mockup = root.querySelector('#xt-hero-mockup')
    if (mockup) mockup.dataset.skin = nextSkin
    root.querySelectorAll('[data-mockup-skin]').forEach(btn => {
      const active = btn.dataset.mockupSkin === nextSkin
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', active ? 'true' : 'false')
    })
  })

  // Non-blocking host status probe after DOM is constructed & returned
  hydrateHostStatus(root, state, mountToken)

  return root
}

export function cleanup() {
  _mountToken++
  _offThemeChange?.()
  _offThemeChange = null
}

export default { render, cleanup }
