/**
 * 关于页面（#/about）
 * ClawPanel 独立品牌视图：面板版本与更新检查、控制台运行概览、本地配置库与开源协议、心甜Claw 生态伙伴、社群交流与贡献指南
 */
import { api, isTauriRuntime, openExternalUrl } from '../lib/tauri-api.js'
import { toast } from '../components/toast.js'
import { icon } from '../lib/icons.js'
import { renderAppIcon } from '../lib/switch-app-icons.js'
import { withButtonLoading } from '../lib/sw-loading.js'
import { t, getLang } from '../lib/i18n.js'

const VAULT_DB_DISPLAY_PATH = '~/.openclaw/clawpanel/switch.db'
let _activeSponsorClose = null
let _aboutHashCleanup = null

function cleanupAboutPage() {
  if (_activeSponsorClose) {
    try { _activeSponsorClose() } catch {}
  }
  if (_aboutHashCleanup && typeof window !== 'undefined') {
    window.removeEventListener('hashchange', _aboutHashCleanup)
    _aboutHashCleanup = null
  }
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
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

export async function render() {
  cleanupAboutPage()
  const page = document.createElement('div')
  page.className = 'page sw-page sw-about-page'

  if (typeof window !== 'undefined') {
    _aboutHashCleanup = () => {
      if (!page.isConnected) cleanupAboutPage()
    }
    window.addEventListener('hashchange', _aboutHashCleanup)
  }

  const panelVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0'

  page.innerHTML = `
    <div class="sw-about-hero">
      <div class="sw-about-brand-icon">
        <img src="/images/logo.png" alt="ClawPanel" width="32" height="32">
      </div>
      <div class="sw-about-hero-text">
        <div class="sw-about-title-row">
          <h1 class="page-title" style="margin:0">ClawPanel</h1>
          <span class="sw-pill is-router sw-mono">v${esc(panelVersion)}</span>
        </div>
        <p class="page-desc" style="margin:4px 0 0">
          ${esc(t('about.subtitle'))} · <a href="https://claw.qt.cool" target="_blank" rel="noopener" style="color:var(--accent);font-weight:550">claw.qt.cool</a>
        </p>
      </div>
    </div>

    <div class="sw-about-core-grid" id="about-core-cards">
      <div class="stat-card loading-placeholder" style="height:126px"></div>
      <div class="stat-card loading-placeholder" style="height:126px"></div>
      <div class="stat-card loading-placeholder" style="height:126px"></div>
    </div>

    <div class="config-section">
      <div class="config-section-title">${esc(t('about.sectionEcosystem'))}</div>
      <div id="ecosystem-partner-section">
        <div class="stat-card loading-placeholder" style="height:92px"></div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-title">${esc(t('about.sectionCommunity'))}</div>
      <div id="community-section"></div>
    </div>

    <div class="config-section">
      <div class="config-section-title">${esc(t('about.sectionProjects'))}</div>
      <div id="projects-list"></div>
    </div>

    <div class="config-section">
      <div class="config-section-title">${esc(t('about.sectionContribute'))}</div>
      <div id="contribute-section"></div>
    </div>

    <div class="config-section">
      <div class="config-section-title">${esc(t('about.sectionLinks'))}</div>
      <div id="links-list"></div>
    </div>

    <div class="config-section">
      <div class="config-section-title">${esc(t('about.sectionAboutUs'))}</div>
      <div id="company-section"></div>
    </div>

    <div class="config-section" style="color:var(--text-tertiary);font-size:var(--font-size-xs)">
      <p>${esc(t('about.techStack'))}</p>
      <p style="margin-top:8px">${esc(t('about.copyright'))}</p>
    </div>
  `

  loadCoreOverview(page, panelVersion)
  renderCommunity(page)
  renderProjects(page)
  renderContribute(page)
  renderLinks(page)
  renderCompany(page)
  return page
}

async function loadCoreOverview(page, panelVersion) {
  const cards = page.querySelector('#about-core-cards')
  const ecoEl = page.querySelector('#ecosystem-partner-section')

  const [appsRes, provRes] = await Promise.all([
    api.switchAppsStatus().catch(() => null),
    api.switchProvidersList().catch(() => null),
  ])

  const apps = Array.isArray(appsRes?.apps) ? appsRes.apps : []
  const router = appsRes?.router || null
  const providers = Array.isArray(provRes?.providers) ? provRes.providers : []
  const installedToolsCount = apps.filter(a => Boolean(a.installed)).length
  const activeProvidersCount = providers.filter(p => p.enabled !== false).length
  const isDesktop = isTauriRuntime()
  const routerRunning = Boolean(router?.running)
  const routerPort = router?.port || 18799

  if (cards) {
    cards.innerHTML = `
      <div class="sw-panel sw-about-core-card" id="about-card-version">
        <div class="sw-about-card-label">${esc(t('about.cardPanelVersion'))}</div>
        <div class="sw-about-card-value sw-mono">v${esc(panelVersion)}</div>
        <div class="sw-about-card-meta" id="panel-update-meta">
          <span style="color:var(--text-tertiary)">${esc(t('about.checkingUpdate'))}</span>
        </div>
      </div>

      <div class="sw-panel sw-about-core-card" id="about-card-runtime">
        <div class="sw-about-card-label">${esc(t('about.cardRuntimeOverview'))}</div>
        <div class="sw-about-runtime-head">
          <span class="sw-pill is-router">${esc(isDesktop ? t('about.runtimeDesktop') : t('about.runtimeWeb'))}</span>
          <span class="sw-pill ${routerRunning ? 'is-ok' : ''}">
            <span class="sw-status-dot ${routerRunning ? 'is-on' : ''}" style="width:6px;height:6px"></span>
            ${esc(routerRunning ? t('about.routerRunningPort', { port: routerPort }) : t('about.routerNotRunning'))}
          </span>
        </div>
        <div class="sw-about-runtime-stats">
          <span class="sw-pill sw-mono">${esc(t('about.runtimeToolsCount', { count: installedToolsCount }))}</span>
          <span class="sw-pill sw-mono">${esc(t('about.runtimeProvidersCount', { count: activeProvidersCount }))}</span>
        </div>
      </div>

      <div class="sw-panel sw-about-core-card" id="about-card-vault">
        <div class="sw-about-card-label">${esc(t('about.cardVaultLicense'))}</div>
        <div class="sw-about-vault-row">
          <code class="sw-prompt-path sw-mono" title="${esc(VAULT_DB_DISPLAY_PATH)}">${esc(VAULT_DB_DISPLAY_PATH)}</code>
          <button type="button" class="btn btn-ghost btn-sm sw-copy-btn" id="btn-about-copy-vault">${esc(t('about.copyPath'))}</button>
        </div>
        <div class="sw-about-vault-foot">
          <span class="sw-pill is-ok sw-mono">AGPL-3.0</span>
          <a class="btn btn-ghost btn-sm" href="https://github.com/qingchencloud/clawpanel" target="_blank" rel="noopener">GitHub</a>
          <a class="btn btn-ghost btn-sm" href="https://claw.qt.cool" target="_blank" rel="noopener">claw.qt.cool</a>
        </div>
      </div>
    `

    cards.querySelector('#btn-about-copy-vault')?.addEventListener('click', async () => {
      if (await copyText(VAULT_DB_DISPLAY_PATH)) toast(t('about.pathCopied'), 'success')
    })

    checkNewVersion(cards, panelVersion)
  }

  if (ecoEl) {
    const xintianApp = apps.find(a => a.id === 'xintian-claw') || null
    const xtInstalled = Boolean(xintianApp?.installed)
    const xtRunning = Boolean(xintianApp?.running)
    const xtVer = xintianApp?.version ? (String(xintianApp.version).startsWith('v') ? xintianApp.version : `v${xintianApp.version}`) : ''

    ecoEl.innerHTML = `
      <div class="sw-panel sw-about-xintian-card">
        <div class="sw-about-xintian-main">
          ${renderAppIcon('xintian-claw', 'XT', 44)}
          <div style="min-width:0;flex:1">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong style="font-size:15px">${esc(t('sw.ecosystemXintianTitle'))}</strong>
              ${xtInstalled ? `
                <span class="sw-pill is-ok sw-mono">
                  ${esc(t('about.xintianStatusInstalled', { version: xtVer || '' }).trim())}${xtRunning ? ` · ${esc(t('about.xintianStatusRunning'))}` : ''}
                </span>
              ` : `
                <span class="sw-pill">${esc(t('about.xintianStatusNotInstalled'))}</span>
              `}
            </div>
            <div style="font-size:12.5px;color:var(--text-secondary);margin-top:4px;line-height:1.5">
              ${esc(t('sw.ecosystemXintianDesc'))}
            </div>
          </div>
        </div>
        <div class="sw-about-xintian-actions">
          ${xtInstalled ? `<button type="button" class="btn btn-primary btn-sm" id="btn-about-launch-xintian">${esc(t('about.xintianLaunch'))}</button>` : ''}
          <a class="btn btn-secondary btn-sm" href="#/x/landing">${esc(t('sw.viewIntro'))}</a>
          <a class="btn ${xtInstalled ? 'btn-secondary' : 'btn-primary'} btn-sm" href="https://xtclaw.xtnet.cc/" target="_blank" rel="noopener">${esc(t('about.xintianDownload'))}</a>
        </div>
      </div>
    `

    const launchBtn = ecoEl.querySelector('#btn-about-launch-xintian')
    launchBtn?.addEventListener('click', async () => {
      await withButtonLoading(launchBtn, async () => {
        try {
          await api.switchAppLaunch('xintian-claw')
          toast(t('about.xintianLaunched'), 'success')
        } catch (err) {
          toast(err?.message || String(err), 'error')
        }
      })
    })
  }
}

function escapeAttr(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function safeExternalHref(raw, fallback = 'https://claw.qt.cool') {
  try {
    const url = new URL(String(raw || '').trim() || fallback, 'https://claw.qt.cool')
    const host = url.hostname.toLowerCase()
    if (host === 'claw.qt.cool') {
      url.protocol = 'https:'
      return url.toString()
    }
    if ((host === 'github.com' || host === 'api.github.com') && url.protocol === 'https:') {
      return url.toString()
    }
  } catch {}
  return fallback
}

function formatBytes(value, fallback = '') {
  const size = Number(value)
  if (!Number.isFinite(size) || size <= 0) return fallback
  const units = ['B', 'KB', 'MB', 'GB']
  let next = size
  let unit = 0
  while (next >= 1024 && unit < units.length - 1) {
    next /= 1024
    unit += 1
  }
  return `${next >= 10 || unit === 0 ? next.toFixed(0) : next.toFixed(1)} ${units[unit]}`
}

function formatInstallerSummary(asset) {
  if (!asset || typeof asset !== 'object') return ''
  const name = asset.name || t('about.downloadFullInstaller')
  const size = asset.sizeText || formatBytes(asset.size)
  const meta = [
    [asset.platform, asset.arch].filter(Boolean).join('/'),
    asset.fileType ? String(asset.fileType).toUpperCase() : '',
    size,
  ].filter(Boolean).join(' · ')
  return meta ? `${name} (${meta})` : name
}

function renderPanelUpdateMeta({ statusHtml, installerSummary, websiteDownloadUrl, githubFallbackUrl, canOnlineUpdate = false }) {
  // 桌面端且存在推荐安装包下载地址时，提供一键在线更新主按钮；浏览器下载仍作为次级兜底链接保留
  const onlineButton = canOnlineUpdate
    ? `<button class="btn btn-primary btn-sm" type="button" data-panel-update-online>${esc(t('about.updateNowOnline'))}</button>`
    : ''
  const downloadClass = canOnlineUpdate ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'
  // 已有在线更新主按钮时，官网直链作为“浏览器下载”兜底入口
  const downloadLabel = canOnlineUpdate ? t('about.browserDownloadFallback') : t('about.downloadRecommendedInstaller')
  return `
    <div class="panel-update-status">${statusHtml}</div>
    ${installerSummary ? `<div class="panel-update-installer">${escapeAttr(installerSummary)}</div>` : ''}
    <div class="panel-update-actions">
      ${onlineButton}
      <button class="btn btn-secondary btn-sm" type="button" data-panel-update-details>${t('about.viewUpdateDetails')}</button>
      <a class="${downloadClass}" href="${escapeAttr(websiteDownloadUrl)}" target="_blank" rel="noopener noreferrer">${downloadLabel}</a>
      <a class="btn btn-secondary btn-sm" href="${escapeAttr(githubFallbackUrl)}" target="_blank" rel="noopener noreferrer">${t('about.downloadFromGitHub')}</a>
    </div>
  `
}

function bindPanelUpdateDetails(meta, detail) {
  meta.querySelector('[data-panel-update-details]')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('clawpanel:show-installer-update', {
      detail: { ...detail, force: true },
    }))
  })
  meta.querySelector('[data-panel-update-online]')?.addEventListener('click', () => {
    // 立即在线更新：打开更新弹窗后自动开始下载并启动安装器
    window.dispatchEvent(new CustomEvent('clawpanel:show-installer-update', {
      detail: { ...detail, force: true, autoStart: true },
    }))
  })
}

async function checkNewVersion(cards, panelVersion) {
  const el = () => cards.querySelector('#panel-update-meta')

  let binaryVersion = panelVersion
  try {
    const { getVersion } = await import('@tauri-apps/api/app')
    binaryVersion = await getVersion()
  } catch {}

  const isFakeUpdate = binaryVersion !== panelVersion && compareVersions(panelVersion, binaryVersion) > 0

  try {
    const info = await api.checkPanelUpdate()
    const meta = el()
    if (!meta) return
    meta.classList.add('panel-update-meta')

    const latest = info?.latest || ''
    const recommendedAsset = info?.recommendedAsset || null
    const installerSummary = formatInstallerSummary(recommendedAsset)
    const websiteDownloadUrl = safeExternalHref(info?.recommendedAsset?.downloadUrl || info?.downloadUrl)
    const githubFallbackUrl = info?.source === 'site'
      ? 'https://github.com/qingchencloud/clawpanel/releases'
      : safeExternalHref(info?.url, 'https://github.com/qingchencloud/clawpanel/releases')
    const canOnlineUpdate = isTauriRuntime() && !!recommendedAsset?.downloadUrl
    const effectiveVersion = isFakeUpdate ? binaryVersion : panelVersion

    if (isFakeUpdate) {
      meta.innerHTML = renderPanelUpdateMeta({
        statusHtml: `<span class="panel-update-warning">${esc(t('about.versionMismatch', { frontend: panelVersion, binary: binaryVersion }))}</span><span>${esc(t('about.installerOnlyUpdateHint'))}</span>`,
        installerSummary,
        websiteDownloadUrl,
        githubFallbackUrl,
        canOnlineUpdate,
      })
      bindPanelUpdateDetails(meta, { panelInfo: info, latest, installedVersion: binaryVersion })
    } else if (latest && latest !== effectiveVersion && compareVersions(latest, effectiveVersion) > 0) {
      meta.innerHTML = renderPanelUpdateMeta({
        statusHtml: `<span class="panel-update-new">${esc(t('about.newVersionAvailable', { version: latest }))}</span>`,
        installerSummary,
        websiteDownloadUrl,
        githubFallbackUrl,
        canOnlineUpdate,
      })
      bindPanelUpdateDetails(meta, { panelInfo: info, latest, installedVersion: binaryVersion })
    } else {
      meta.innerHTML = `<span class="sw-pill is-ok">✓ ${esc(t('about.upToDate'))}</span>`
    }
  } catch {
    const meta = el()
    if (!meta) return
    meta.classList.add('panel-update-meta')
    if (isFakeUpdate) {
      meta.innerHTML = `
        <div class="panel-update-status"><span class="panel-update-warning">${esc(t('about.versionMismatch', { frontend: panelVersion, binary: binaryVersion }))}</span></div>
        <div class="panel-update-actions">
          <a class="btn btn-primary btn-sm" href="https://claw.qt.cool" target="_blank" rel="noopener">${esc(t('about.downloadFullInstaller'))}</a>
        </div>
      `
    } else {
      meta.innerHTML = `
        <div class="panel-update-status"><span>${esc(t('about.checkUpdateFailed'))}</span></div>
        <div class="panel-update-actions">
          <a class="btn btn-secondary btn-sm" href="https://claw.qt.cool" target="_blank" rel="noopener">${esc(t('about.goToWebsite'))}</a>
        </div>
      `
    }
  }
}

function compareVersions(a, b) {
  const pa = String(a || '').split('.').map(Number)
  const pb = String(b || '').split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] || 0
    const nb = pb[i] || 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

function renderCommunity(page) {
  const el = page.querySelector('#community-section')
  el.innerHTML = `
    <div class="sw-panel sw-about-community">
      <div class="sw-about-community-intro">
        <div style="font-size:13.5px;font-weight:550;color:var(--text-primary)">${esc(t('about.communityWelcome'))}</div>
        <div style="font-size:12.5px;color:var(--text-secondary);font-style:italic">${esc(t('about.communityWelcomeIntl'))}</div>
        <div style="font-size:12.5px;color:var(--text-secondary)">${esc(t('about.communityDesc'))}</div>
      </div>

      <div class="sw-about-qr-grid">
        <div class="sw-about-qr-card">
          <img src="/images/OpenClaw-QQ.png" alt="${esc(t('about.qqGroup'))}" style="width:140px;height:140px;object-fit:contain;background:#fff">
          <div class="sw-about-qr-label">${esc(t('about.qqGroup'))}</div>
        </div>
        <div class="sw-about-qr-card">
          <img src="/images/OpenClawWx.png" alt="${esc(t('about.wechatGroup'))}" style="width:140px;height:140px;object-fit:contain;background:#fff">
          <div class="sw-about-qr-label">${esc(t('about.wechatGroup'))}</div>
        </div>
        <div class="sw-about-qr-card">
          <img src="https://qt.cool/c/OpenClawDY/qr.png" alt="${esc(t('about.douyinGroup'))}" loading="lazy" style="width:140px;height:140px;object-fit:contain;background:#fff">
          <div class="sw-about-qr-label">${esc(t('about.douyinGroup'))}</div>
        </div>
        <div class="sw-about-qr-card">
          <img src="https://qt.cool/c/feishu/qr.png" alt="${esc(t('about.feishuGroup'))}" loading="lazy" style="width:140px;height:140px;object-fit:contain;background:#fff">
          <div class="sw-about-qr-label">${esc(t('about.feishuGroup'))}</div>
        </div>
        <div class="sw-about-qr-card">
          <a href="https://t.me/+rjRE3PgVL9tmOGZk" target="_blank" rel="noopener noreferrer" data-telegram-invite="qr">
            <img src="/images/ClawPanel-Telegram.png" alt="${esc(t('about.telegramGroup'))}" style="width:140px;height:140px;object-fit:contain;background:#fff">
          </a>
          <div class="sw-about-qr-label">${esc(t('about.telegramGroup'))}</div>
        </div>
      </div>

      <div class="sw-about-community-links">
        <a class="btn btn-sm" href="https://discord.gg/U9AttmsNHh" target="_blank" rel="noopener" style="background:#5865F2;color:#fff;display:inline-flex;align-items:center;gap:4px;border:none">${icon('message-circle', 14)} ${esc(t('about.joinDiscord'))}</a>
        <a class="btn btn-primary btn-sm" href="https://t.me/+rjRE3PgVL9tmOGZk" target="_blank" rel="noopener noreferrer" data-telegram-invite="button">${icon('send', 14)} ${esc(t('about.joinTelegram'))}</a>
        <a class="btn btn-secondary btn-sm" href="https://qt.cool/c/OpenClaw" target="_blank" rel="noopener">${esc(t('about.joinQQ'))}</a>
        <a class="btn btn-secondary btn-sm" href="https://qt.cool/c/OpenClawWx" target="_blank" rel="noopener">${esc(t('about.joinWechat'))}</a>
        <a class="btn btn-secondary btn-sm" href="https://qt.cool/c/OpenClawDY" target="_blank" rel="noopener">${esc(t('about.joinDouyin'))}</a>
        <a class="btn btn-secondary btn-sm" href="https://qt.cool/c/feishu" target="_blank" rel="noopener">${esc(t('about.joinFeishu'))}</a>
        <a class="btn btn-secondary btn-sm" href="https://yb.tencent.com/gp/i/IIGXzcMcdh84" target="_blank" rel="noopener">${esc(t('about.joinYuanbao'))}</a>
      </div>
      <div style="font-size:var(--font-size-xs);color:var(--text-tertiary)">
        ${esc(t('about.communityNote'))}
      </div>
    </div>
  `
  el.querySelectorAll('[data-telegram-invite]').forEach(link => {
    link.addEventListener('click', async event => {
      if (!isTauriRuntime()) return
      event.preventDefault()
      try {
        await openExternalUrl(link.href)
      } catch (error) {
        toast(t('about.telegramOpenFailed') + ': ' + (error.message || String(error)), 'error')
      }
    })
  })
}

function getProjects() {
  return [
    {
      name: 'ClawPanel',
      desc: t('about.projectClawPanel'),
      url: 'https://github.com/qingchencloud/clawpanel',
      gitee: 'https://gitee.com/QtCodeCreators/clawpanel',
    },
    {
      name: 'OpenClaw',
      desc: t('about.projectOpenClaw'),
      url: 'https://github.com/openclaw/openclaw',
    },
    {
      name: 'OpenClaw-zh',
      desc: t('about.projectOpenClawZh'),
      url: 'https://github.com/1186258278/OpenClawChineseTranslation',
    },
    {
      name: 'ClawApp',
      desc: t('about.projectClawApp'),
      url: 'https://github.com/qingchencloud/clawapp',
    },
    {
      name: 'cftunnel',
      desc: t('about.projectCftunnel'),
      url: 'https://github.com/qingchencloud/cftunnel',
    },
  ]
}

function renderProjects(page) {
  const el = page.querySelector('#projects-list')
  el.innerHTML = getProjects().map(p => `
    <div class="service-card">
      <div class="service-info">
        <div>
          <div class="service-name">${esc(p.name)}</div>
          <div class="service-desc">${esc(p.desc)}</div>
        </div>
      </div>
      <div class="service-actions">
        <a class="btn btn-secondary btn-sm" href="${esc(p.url)}" target="_blank" rel="noopener">GitHub</a>
        ${p.gitee ? `<a class="btn btn-secondary btn-sm" href="${esc(p.gitee)}" target="_blank" rel="noopener">${esc(t('about.domesticMirror'))}</a>` : ''}
      </div>
    </div>
  `).join('')
}

function renderContribute(page) {
  const el = page.querySelector('#contribute-section')
  el.innerHTML = `
    <div style="font-size:var(--font-size-sm);color:var(--text-secondary);margin-bottom:12px">
      ${esc(t('about.contributeDesc'))}
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:8px">
      <a class="btn btn-primary btn-sm" href="https://github.com/qingchencloud/clawpanel/issues/new" target="_blank" rel="noopener">${esc(t('about.submitIssue'))}</a>
      <a class="btn btn-secondary btn-sm" href="https://github.com/qingchencloud/clawpanel/pulls" target="_blank" rel="noopener">${esc(t('about.submitPR'))}</a>
      <a class="btn btn-secondary btn-sm" href="https://github.com/qingchencloud/clawpanel/blob/main/CONTRIBUTING.md" target="_blank" rel="noopener">${esc(t('about.contributeGuide'))}</a>
      <a class="btn btn-secondary btn-sm" href="https://github.com/qingchencloud/clawpanel/issues" target="_blank" rel="noopener">${esc(t('about.viewIssues'))}</a>
    </div>
    <div style="margin-top:8px;font-size:var(--font-size-xs);color:var(--text-tertiary)">
      ${t('about.domesticMirrorHint')}
    </div>
  `
}

function renderLinks(page) {
  const links = [
    { label: t('about.linkWebsite'), url: 'https://claw.qt.cool', primary: true },
    { label: t('about.linkOpenClawZh'), url: 'https://github.com/1186258278/OpenClawChineseTranslation' },
    { label: t('about.linkClawApp'), url: 'https://clawapp.qt.cool' },
    { label: t('about.linkCftunnel'), url: 'https://cftunnel.qt.cool' },
  ]
  const el = page.querySelector('#links-list')
  el.innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:var(--space-sm)">
    ${links.map(l => `<a class="btn ${l.primary ? 'btn-primary' : 'btn-secondary'} btn-sm" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('')}
  </div>`
}

function renderCompany(page) {
  const el = page.querySelector('#company-section')
  el.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:12px">
      <div style="display:flex;align-items:center;gap:12px">
        <div class="sw-about-brand-icon is-sm">
          <img src="/images/logo.png" alt="QingchenCloud" width="24" height="24">
        </div>
        <div>
          <div style="font-weight:700;font-size:var(--font-size-md)">${esc(t('about.companyName'))}</div>
          <div style="font-size:var(--font-size-sm);color:var(--text-secondary)">QingchenCloud</div>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;font-size:var(--font-size-sm)">
        <div style="padding:12px;border-radius:var(--radius-md);border:1px solid var(--border-primary);background:var(--bg-secondary)">
          <div style="color:var(--text-tertiary);font-size:var(--font-size-xs);margin-bottom:4px">${esc(t('about.officialWebsite'))}</div>
          <a href="https://qingchencloud.com" target="_blank" rel="noopener" style="color:var(--accent)">qingchencloud.com</a>
        </div>
        <div style="padding:12px;border-radius:var(--radius-md);border:1px solid var(--border-primary);background:var(--bg-secondary)">
          <div style="color:var(--text-tertiary);font-size:var(--font-size-xs);margin-bottom:4px">${esc(t('about.productWebsite'))}</div>
          <a href="https://claw.qt.cool" target="_blank" rel="noopener" style="color:var(--accent)">claw.qt.cool</a>
        </div>
        <div style="padding:12px;border-radius:var(--radius-md);border:1px solid var(--border-primary);background:var(--bg-secondary)">
          <div style="color:var(--text-tertiary);font-size:var(--font-size-xs);margin-bottom:4px">${esc(t('about.openSourceRepo'))}</div>
          <a href="https://github.com/qingchencloud" target="_blank" rel="noopener" style="color:var(--accent)">github.com/qingchencloud</a>
        </div>
        <div style="padding:12px;border-radius:var(--radius-md);border:1px solid var(--border-primary);background:var(--bg-secondary)">
          <div style="color:var(--text-tertiary);font-size:var(--font-size-xs);margin-bottom:4px">${esc(t('about.businessCoop'))}</div>
          <a href="mailto:support@qctx.net" style="color:var(--accent)">support@qctx.net</a>
        </div>
      </div>
      <div style="font-size:var(--font-size-xs);color:var(--text-tertiary);line-height:1.6">
        ${esc(t('about.companyDesc'))}
      </div>
      ${!getLang().startsWith('zh') ? `<div style="margin-top:12px;padding:12px 14px;border-radius:var(--radius-md);border:1px dashed var(--border-primary);background:var(--bg-secondary);font-size:var(--font-size-xs);color:var(--text-tertiary)">
        <div style="display:flex;align-items:center;gap:12px">
          <img src="/images/bnbqr.jpg" alt="Sponsor QR" width="64" height="64" style="border-radius:6px;flex-shrink:0;background:#fff;padding:2px;cursor:pointer" loading="lazy" id="sponsor-qr-thumb" title="Click to enlarge">
          <div style="min-width:0">
            <div style="font-weight:600;color:var(--text-secondary);margin-bottom:4px">${esc(t('about.sponsorProject') || 'Sponsor This Project')} <span style="opacity:0.5">· USDT (BNB Smart Chain)</span></div>
            <code style="font-size:10px;background:var(--bg-tertiary);padding:2px 6px;border-radius:4px;user-select:all;word-break:break-all;display:block;line-height:1.6">0xbdd7ebdf2b30d873e556799711021c6671ffe88f</code>
            <div style="margin-top:4px;opacity:0.6">${esc(t('about.sponsorDesc') || 'Your support helps us maintain and improve this open-source project.')}</div>
          </div>
        </div>
      </div>` : ''}
    </div>
  `
  el.querySelector('#sponsor-qr-thumb')?.addEventListener('click', () => {
    if (_activeSponsorClose) {
      try { _activeSponsorClose() } catch {}
    }
    const overlay = document.createElement('div')
    overlay.id = 'sponsor-qr-overlay'
    overlay.className = 'modal-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.innerHTML = `
      <div class="modal" style="max-width:360px;text-align:center" tabindex="-1">
        <div class="modal-title">${esc(t('about.sponsorProject') || 'Sponsor This Project')}</div>
        <img src="/images/bnbqr.jpg" alt="Sponsor QR" style="width:240px;height:240px;border-radius:8px;margin:12px auto;display:block;background:#fff;padding:4px">
        <div style="font-size:var(--font-size-sm);color:var(--text-secondary);margin:8px 0">USDT · BNB Smart Chain</div>
        <code style="font-size:11px;background:var(--bg-tertiary);padding:4px 8px;border-radius:4px;user-select:all;word-break:break-all;display:block;line-height:1.6">0xbdd7ebdf2b30d873e556799711021c6671ffe88f</code>
        <div style="font-size:var(--font-size-xs);color:var(--text-tertiary);margin-top:8px">${esc(t('about.sponsorDesc') || 'Your support helps us maintain and improve this open-source project.')}</div>
        <div class="modal-actions" style="margin-top:16px">
          <button class="btn btn-secondary btn-sm" data-action="close">${esc(t('common.close'))}</button>
        </div>
      </div>
    `
    let closed = false
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        closeModal()
      }
    }
    const closeModal = () => {
      if (closed) return
      closed = true
      if (_activeSponsorClose === closeModal) _activeSponsorClose = null
      document.removeEventListener('keydown', onKeyDown)
      overlay.remove()
    }
    _activeSponsorClose = closeModal
    document.addEventListener('keydown', onKeyDown)
    document.body.appendChild(overlay)
    overlay.addEventListener('click', e => { if (e.target === overlay) closeModal() })
    overlay.querySelector('[data-action="close"]').onclick = closeModal
  })
}
