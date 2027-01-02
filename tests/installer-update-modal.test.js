/**
 * 完整安装包更新弹窗回归测试
 * 覆盖更新日志规范化、桌面端在线更新准入条件、安全清洗、布局样式修复与命令接线。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  normalizeReleaseNotesMarkdown,
  renderReleaseNotesMarkdown,
  sanitizeReleaseNotesHtml,
  canUseOnlineInstallerUpdate,
} from '../src/components/installer-update-modal.js'

const layoutCss = readFileSync(new URL('../src/style/layout.css', import.meta.url), 'utf8')
const componentSource = readFileSync(new URL('../src/components/installer-update-modal.js', import.meta.url), 'utf8')
const mainSource = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
const aboutSource = readFileSync(new URL('../src/pages/about.js', import.meta.url), 'utf8')
const tauriApiSource = readFileSync(new URL('../src/lib/tauri-api.js', import.meta.url), 'utf8')
const devApiSource = readFileSync(new URL('../scripts/dev-api.js', import.meta.url), 'utf8')

/** 读取 CSS 中某个选择器规则的声明体（按首次出现位置） */
function ruleBody(css, selectorWithBrace) {
  const idx = css.indexOf(selectorWithBrace)
  if (idx < 0) return ''
  const open = css.indexOf('{', idx)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  return ''
}

/** 极简 DOM 实现：仅覆盖 sanitizeReleaseNotesHtml 所需的节点 / 属性 API，用于验证 DOMParser 白名单分支 */
class MiniTextNode {
  constructor(text) {
    this.nodeType = 3
    this.text = text
    this.parent = null
  }
}

class MiniElement {
  constructor(tagName) {
    this.nodeType = 1
    this.tagName = String(tagName).toUpperCase()
    this.attrMap = new Map()
    this.childNodes = []
    this.parent = null
  }
  get attributes() {
    return Array.from(this.attrMap.entries()).map(([name, value]) => ({ name, value }))
  }
  get children() {
    return this.childNodes.filter(node => node.nodeType === 1)
  }
  get firstElementChild() {
    return this.children[0] || null
  }
  getAttribute(name) {
    const key = String(name).toLowerCase()
    return this.attrMap.has(key) ? this.attrMap.get(key) : null
  }
  setAttribute(name, value) {
    this.attrMap.set(String(name).toLowerCase(), String(value))
  }
  removeAttribute(name) {
    this.attrMap.delete(String(name).toLowerCase())
  }
  appendChild(node) {
    node.parent = this
    this.childNodes.push(node)
    return node
  }
  remove() {
    if (!this.parent) return
    const index = this.parent.childNodes.indexOf(this)
    if (index >= 0) this.parent.childNodes.splice(index, 1)
    this.parent = null
  }
  replaceWith(...nodes) {
    if (!this.parent) return
    const parent = this.parent
    const index = parent.childNodes.indexOf(this)
    if (index < 0) return
    for (const node of nodes) node.parent = parent
    parent.childNodes.splice(index, 1, ...nodes)
    this.parent = null
  }
  get innerHTML() {
    return this.childNodes.map(node => (node.nodeType === 3 ? node.text : serializeMiniElement(node))).join('')
  }
}

const MINI_VOID_TAGS = new Set(['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR'])

function serializeMiniElement(el) {
  const attrs = Array.from(el.attrMap.entries())
    .map(([name, value]) => ` ${name}="${String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
    .join('')
  const tag = el.tagName.toLowerCase()
  if (MINI_VOID_TAGS.has(el.tagName)) return `<${tag}${attrs}>`
  return `<${tag}${attrs}>${el.innerHTML}</${tag}>`
}

function parseMiniHtml(html) {
  const source = `<div>${html}</div>`
  const body = new MiniElement('body')
  const stack = [body]
  const tokenRe = /<[^>]+>|[^<]+/g
  let match
  while ((match = tokenRe.exec(source))) {
    const token = match[0]
    if (!token) continue
    if (token.startsWith('</')) {
      const tag = token.slice(2, -1).trim().toUpperCase()
      while (stack.length > 1) {
        const top = stack.pop()
        if (top.tagName === tag) break
      }
      continue
    }
    if (token.startsWith('<')) {
      const selfClosing = /\/>$/.test(token)
      const inner = token.slice(1, selfClosing ? -2 : -1).trim()
      if (!inner || inner.startsWith('!')) continue
      const nameMatch = inner.match(/^([^\s/>]+)/)
      if (!nameMatch) continue
      const tag = nameMatch[1].toUpperCase()
      const el = new MiniElement(tag)
      const attrSource = inner.slice(nameMatch[0].length)
      const attrRe = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
      let attrMatch
      while ((attrMatch = attrRe.exec(attrSource))) {
        if (!attrMatch[1]) continue
        el.setAttribute(attrMatch[1], attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '')
      }
      stack[stack.length - 1].appendChild(el)
      if (!selfClosing && !MINI_VOID_TAGS.has(tag)) stack.push(el)
      continue
    }
    stack[stack.length - 1].appendChild(new MiniTextNode(token))
  }
  return body
}

class MiniDOMParser {
  parseFromString(html) {
    return { body: parseMiniHtml(String(html)) }
  }
}
const baseAsset = {
  name: 'ClawPanel_1.0.2_x64-setup.exe',
  platform: 'windows',
  arch: 'x64',
  fileType: 'exe',
  size: 58 * 1024 * 1024,
  sha256: 'a'.repeat(64),
  downloadUrl: 'https://claw.qt.cool/downloads/ClawPanel_1.0.2_x64-setup.exe',
}

test('normalizeReleaseNotesMarkdown 剥离 ## [1.0.2] - 2027-01-02 并提取日期', () => {
  const notes = normalizeReleaseNotesMarkdown(
    '## [1.0.2] - 2027-01-02\n\n### 新增\n- 支持一键在线更新\n\n### 修复\n- 修复弹窗滚动遮挡',
    '1.0.2'
  )
  assert.equal(notes.releaseDate, '2027-01-02')
  assert.doesNotMatch(notes.body, /\[1\.0\.2\]/)
  assert.doesNotMatch(notes.body, /2027-01-02/)
  assert.match(notes.body, /### 新增/)
  assert.match(notes.body, /支持一键在线更新/)
  assert.match(notes.body, /修复弹窗滚动遮挡/)
})

test('normalizeReleaseNotesMarkdown 对缺少版本标题的日志保持原样', () => {
  const notes = normalizeReleaseNotesMarkdown('- 修复 A\n- 优化 B', '1.0.2')
  assert.equal(notes.releaseDate, '')
  assert.equal(notes.body, '- 修复 A\n- 优化 B')
  assert.deepEqual(normalizeReleaseNotesMarkdown('', '1.0.2'), { body: '', releaseDate: '' })
})

test('normalizeReleaseNotesMarkdown 支持 v1.0.2 标题、链接标题与独立日期行', () => {
  const vTitle = normalizeReleaseNotesMarkdown('## v1.0.2\n- 修复 A', '1.0.2')
  assert.equal(vTitle.body, '- 修复 A')
  assert.equal(vTitle.releaseDate, '')

  const linked = normalizeReleaseNotesMarkdown(
    '## [1.0.2](https://github.com/qingchencloud/clawpanel/compare/v1.0.1...v1.0.2) - 2027-01-02\n- 修复 B',
    '1.0.2'
  )
  assert.equal(linked.body, '- 修复 B')
  assert.equal(linked.releaseDate, '2027-01-02')

  const nextLineDate = normalizeReleaseNotesMarkdown('## v1.0.2\n2027-01-02\n- 修复 C', '1.0.2')
  assert.equal(nextLineDate.body, '- 修复 C')
  assert.equal(nextLineDate.releaseDate, '2027-01-02')

  // 缺少 # 前缀的裸标题与 h4 标题也应容错剥离；普通列表行不能被误判为版本标题
  const bareTitle = normalizeReleaseNotesMarkdown('[1.0.2] - 2027-01-02\n- 修复 D', '1.0.2')
  assert.equal(bareTitle.body, '- 修复 D')
  assert.equal(bareTitle.releaseDate, '2027-01-02')
  const h4Title = normalizeReleaseNotesMarkdown('#### v1.0.2\n- 修复 E', '1.0.2')
  assert.equal(h4Title.body, '- 修复 E')
  const bulletLine = normalizeReleaseNotesMarkdown('- 1.0.2\n- 修复 F', '1.0.2')
  assert.equal(bulletLine.body, '- 1.0.2\n- 修复 F')
})

test('normalizeReleaseNotesMarkdown 仅剥离当前发布段标题，保留历史版本标题', () => {
  const notes = normalizeReleaseNotesMarkdown(
    '## [1.0.2] - 2027-01-02\n- 新功能\n\n## [1.0.1] - 2026-12-20\n- 旧版本修复',
    '1.0.2'
  )
  assert.equal(notes.releaseDate, '2027-01-02')
  assert.doesNotMatch(notes.body, /^## \[1\.0\.2\]/)
  assert.match(notes.body, /- 新功能/)
  assert.match(notes.body, /## \[1\.0\.1\] - 2026-12-20/)
  assert.match(notes.body, /- 旧版本修复/)
})

test('canUseOnlineInstallerUpdate 仅在桌面端且有有效 HTTPS 安装包地址时返回 true', () => {
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: true, panelInfo: { recommendedAsset: baseAsset } }),
    true
  )
  assert.equal(
    canUseOnlineInstallerUpdate({
      isTauri: true,
      panelInfo: {
        recommendedAsset: {
          ...baseAsset,
          downloadUrl: 'https://github.com/qingchencloud/clawpanel/releases/download/v1.0.2/ClawPanel_1.0.2_x64-setup.exe',
        },
      },
    }),
    true
  )
})

test('canUseOnlineInstallerUpdate 在 Web、缺资产、空文件名、非 HTTPS 或非白名单域名时返回 false', () => {
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: false, panelInfo: { recommendedAsset: baseAsset } }),
    false
  )
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: 'true', panelInfo: { recommendedAsset: baseAsset } }),
    false
  )
  assert.equal(canUseOnlineInstallerUpdate({ isTauri: true, panelInfo: {} }), false)
  assert.equal(canUseOnlineInstallerUpdate({ isTauri: true }), false)
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: true, panelInfo: { recommendedAsset: { ...baseAsset, name: '   ' } } }),
    false
  )
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: true, panelInfo: { recommendedAsset: { ...baseAsset, downloadUrl: 'http://claw.qt.cool/a.exe' } } }),
    false
  )
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: true, panelInfo: { recommendedAsset: { ...baseAsset, downloadUrl: 'https://evil.example.com/a.exe' } } }),
    false
  )
  assert.equal(
    canUseOnlineInstallerUpdate({ isTauri: true, panelInfo: { recommendedAsset: { ...baseAsset, downloadUrl: '' } } }),
    false
  )
})

test('renderReleaseNotesMarkdown 不重复输出版本标题，并在无 DOMParser 环境下安全降级', () => {
  const html = renderReleaseNotesMarkdown(
    '## [1.0.2] - 2027-01-02\n\n### 新增\n- **一键更新** `installer`',
    '1.0.2'
  )
  assert.match(html, /一键更新/)
  assert.doesNotMatch(html, /\[1\.0\.2\]/)
  assert.doesNotMatch(html, /<h[23][^>]*>\s*\[?1\.0\.2/)
  assert.doesNotMatch(html, /<script/i)
})

test('sanitizeReleaseNotesHtml 拒绝脚本、事件属性、危险协议与内联样式', () => {
  const sanitized = sanitizeReleaseNotesHtml(
    '<img src=x onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">点我</a><div style="position:fixed">内容</div>'
  )
  assert.doesNotMatch(sanitized, /<script|<img|onerror|javascript:|style=/i)
  assert.match(sanitized, /内容/)
})


test('sanitizeReleaseNotesHtml 在 DOMParser 可用时执行标签/属性白名单并加固链接', () => {
  const prev = globalThis.DOMParser
  globalThis.DOMParser = MiniDOMParser
  try {
    const sanitized = sanitizeReleaseNotesHtml(
      '<script>alert(1)</script><img src=x onerror="alert(2)"><div style="color:red" onclick="x()">内容</div>' +
      '<a href="javascript:alert(3)">坏链</a><a href="https://github.com/clawpanel" onmouseover="x()">好链</a><iframe src="https://evil"></iframe>'
    )
    assert.doesNotMatch(sanitized, /<script|<img|<iframe|onerror|onclick|onmouseover|style=|javascript:/i)
    assert.match(sanitized, /<div>内容<\/div>/)
    assert.match(sanitized, /<a>坏链<\/a>/)
    assert.match(sanitized, /<a href="https:\/\/github\.com\/clawpanel" target="_blank" rel="noopener noreferrer">好链<\/a>/)

    const rendered = renderReleaseNotesMarkdown('## [1.0.2] - 2027-01-02\n\n### 新增\n- **一键更新** `installer`', '1.0.2')
    assert.match(rendered, /<h3>新增<\/h3>/)
    assert.match(rendered, /<strong>一键更新<\/strong>/)
    assert.match(rendered, /<code>installer<\/code>/)
    assert.doesNotMatch(rendered, /\[1\.0\.2\]/)
    assert.doesNotMatch(rendered, /<script/i)
  } finally {
    if (prev === undefined) delete globalThis.DOMParser
    else globalThis.DOMParser = prev
  }
})
test('样式修复：弹窗尺寸与滚动容器约束符合规范，release-text 无 150px 硬编码 min-height', () => {
  const modal = ruleBody(layoutCss, '.modal.installer-update-modal {')
  assert.match(modal, /width:\s*min\(600px, calc\(100vw - 32px\)\)/)
  assert.match(modal, /max-height:\s*min\(760px, calc\(100vh - 40px\)\)/)
  assert.match(modal, /padding:\s*20px 22px 18px/)
  assert.match(modal, /display:\s*flex/)
  assert.match(modal, /flex-direction:\s*column/)
  assert.match(modal, /overflow:\s*hidden/)
  assert.match(modal, /gap:\s*12px/)

  const notes = ruleBody(layoutCss, '.installer-update-notes {')
  assert.match(notes, /flex:\s*1 1 auto/)
  assert.match(notes, /min-height:\s*180px/)
  assert.match(notes, /display:\s*flex/)
  assert.match(notes, /flex-direction:\s*column/)
  assert.match(notes, /overflow:\s*hidden/)

  const releaseText = ruleBody(layoutCss, '.installer-update-release-text {')
  assert.ok(releaseText, '应存在 .installer-update-release-text 规则')
  assert.doesNotMatch(releaseText, /min-height:\s*150px/)
  assert.match(releaseText, /flex:\s*1 1 auto/)
  assert.match(releaseText, /min-height:\s*0/)
  assert.match(releaseText, /max-height:\s*none/)
  assert.match(releaseText, /overflow-y:\s*auto/)
  assert.match(releaseText, /overscroll-behavior:\s*contain/)
  assert.match(releaseText, /padding:\s*12px 14px 16px/)
  assert.doesNotMatch(layoutCss, /min-height:\s*150px/)
  assert.doesNotMatch(layoutCss, /max-height:\s*clamp\(/)
})

test('样式修复：底部操作栏去除遮挡阴影并改用主题令牌与 accent 混色', () => {
  const actions = ruleBody(layoutCss, '.installer-update-actions {')
  assert.match(actions, /border-top:\s*1px solid var\(--border-primary\)/)
  assert.match(actions, /background:\s*var\(--bg-secondary\)/)
  assert.match(actions, /box-shadow:\s*none/)
  assert.match(actions, /padding:\s*12px 22px 18px/)
  assert.match(actions, /margin:\s*0 -22px -18px/)
  assert.doesNotMatch(layoutCss, /box-shadow:\s*0 -16px/)
  assert.doesNotMatch(layoutCss, /rgba\(15,\s*23,\s*42,\s*0\.08\)/)
  assert.doesNotMatch(layoutCss, /rgba\(99,\s*102,\s*241/)
  assert.match(layoutCss, /color-mix\(in srgb, var\(--accent\) 32%, var\(--border-primary\)\)/)
  assert.match(layoutCss, /var\(--cta-bg, var\(--accent\)\)/)
  assert.match(layoutCss, /var\(--cta-fg, var\(--text-inverse, #fff\)\)/)
  assert.doesNotMatch(layoutCss, /installer-update-grid/)
})

test('样式修复：更新日志 Markdown 排版简洁且适配全部主题令牌', () => {
  const heading = ruleBody(layoutCss, '.installer-update-release-markdown h1,')
  assert.match(heading, /border-bottom:\s*1px solid var\(--border-primary\)/)
  assert.match(heading, /padding-bottom:\s*4px/)
  const list = ruleBody(layoutCss, '.installer-update-release-markdown ul,')
  assert.match(list, /padding-left:\s*18px/)
  assert.match(list, /margin:\s*6px 0 10px/)
  const code = ruleBody(layoutCss, '.installer-update-release-markdown code {')
  assert.match(code, /padding:\s*1px 5px/)
  assert.match(code, /font-size:\s*11\.5px/)
  assert.match(code, /line-height:\s*1\.35/)
  assert.match(code, /font-family:\s*var\(--font-mono\)/)
  assert.match(code, /border-radius:\s*5px/)
  assert.match(layoutCss, /\.installer-update-date-pill\s*\{/)
  assert.match(layoutCss, /\.installer-update-summary\s*\{/)
  assert.match(layoutCss, /\.installer-update-progress-bar\s*\{/)
  assert.match(layoutCss, /\.installer-update-progress-fill\s*\{/)
  assert.match(layoutCss, /\.installer-update-guide-details\s*\{/)
})

test('组件接线：17 个新增 i18n key 全部使用，并包含在线更新交互元素与清理逻辑', () => {
  const requiredKeys = [
    'about.onlineUpdateKicker',
    'about.onlineUpdateSubtitle',
    'about.updateNowInstall',
    'about.updateNowOnline',
    'about.downloadingInstaller',
    'about.verifyingInstaller',
    'about.launchingInstaller',
    'about.launchingInstallerKeepOpen',
    'about.cachedInstallerReady',
    'about.cancelDownload',
    'about.retryDownload',
    'about.openInstallerFolder',
    'about.browserDownloadFallback',
    'about.manualInstallGuideToggle',
    'about.downloadCancelled',
    'about.onlineUpdateFailed',
    'about.checksumVerified',
  ]
  for (const key of requiredKeys) {
    assert.ok(componentSource.includes("'" + key + "'"), `组件应引用 i18n key: ${key}`)
  }
  assert.match(componentSource, /<details class="installer-update-guide-details">/)
  assert.match(componentSource, /<summary>/)
  assert.match(componentSource, /<div class="installer-update-summary">/)
  assert.match(componentSource, /installer-update-date-pill/)
  assert.match(componentSource, /installer-update-release-text installer-update-release-markdown/)
  assert.match(componentSource, /id="btn-installer-online-update"/)
  assert.match(componentSource, /id="btn-installer-update-download"/)
  assert.match(componentSource, /id="btn-installer-cancel-download"/)
  assert.match(componentSource, /id="btn-installer-retry-download"/)
  assert.match(componentSource, /id="btn-installer-open-folder"/)
  assert.match(componentSource, /id="btn-installer-browser-fallback"/)
  assert.match(componentSource, /id="btn-installer-update-close"/)
  assert.match(componentSource, /id="btn-installer-update-later"/)
  assert.match(componentSource, /id="btn-installer-update-ignore"/)
  assert.match(componentSource, /id="btn-installer-update-github"/)
  assert.match(componentSource, /installer-update-sha-badge/)
  assert.match(componentSource, /t\('about\.onlineUpdateFailed', \{ reason: state\.error/)
  assert.match(componentSource, /result\.willExit === false/)
  assert.match(componentSource, /state\.phase === 'error' \|\| state\.phase === 'cancelled' \|\| state\.phase === 'ready'/)
  assert.match(componentSource, /payload\.speedBps/)
  assert.match(componentSource, /payload\.stage/)
  assert.match(componentSource, /state\.phase = 'ready'/)
  assert.match(componentSource, /fileType === 'appimage'/)
  assert.match(componentSource, /safeTauriListen\('app-installer-progress'/)
  assert.match(componentSource, /api\.downloadAppInstaller\(/)
  assert.match(componentSource, /api\.cancelAppInstallerDownload\(/)
  assert.match(componentSource, /api\.installDownloadedAppInstaller\(/)
  assert.match(componentSource, /api\.revealDownloadedInstaller\(/)
  assert.match(componentSource, /expectedHash:/)
  assert.match(componentSource, /expectedSize,/)
  assert.match(componentSource, /version: latestVersion/)
  assert.match(componentSource, /stopProgressSubscription\(\)/)
  assert.match(componentSource, /_activeInstallerModalToken/)
  assert.match(componentSource, /autoStart/)
  assert.match(componentSource, /Promise\.resolve\(\)\.then/)
  // 取消下载与启动期间锁定关闭：disposed / canDismiss 守卫
  assert.match(componentSource, /function canDismiss\(\)/)
  assert.match(componentSource, /state\.phase === 'launching' && state\.launchLocked/)
  assert.match(componentSource, /if \(disposed\) return/)
})

test('命令接线：tauri-api 与 dev-api 均实现 4 个在线更新命令及兜底', () => {
  for (const name of ['downloadAppInstaller', 'cancelAppInstallerDownload', 'installDownloadedAppInstaller', 'revealDownloadedInstaller']) {
    assert.match(tauriApiSource, new RegExp(name + ':'))
  }
  for (const cmd of ['download_app_installer', 'cancel_app_installer_download', 'install_downloaded_app_installer', 'reveal_downloaded_installer']) {
    assert.ok(tauriApiSource.includes("'" + cmd + "'"), `tauri-api 应调用命令 ${cmd}`)
    assert.ok(devApiSource.includes(cmd + '() {'), `dev-api 应提供命令 stub ${cmd}`)
  }
  assert.match(tauriApiSource, /expectedHash: expectedHash \?\? null/)
  assert.match(tauriApiSource, /expectedSize: expectedSize \?\? null/)
  assert.match(tauriApiSource, /version: version \?\? null/)
  assert.match(tauriApiSource, /install_downloaded_app_installer', \{ path, autoExit \}/)
  assert.match(tauriApiSource, /reveal_downloaded_installer', \{ path \}/)
  assert.match(tauriApiSource, /function installerInvoke\(/)
  assert.match(tauriApiSource, /function mockInvoke\(cmd\)/)
  assert.match(tauriApiSource, /WEB_INSTALLER_UNSUPPORTED_MESSAGE/)
  assert.match(devApiSource, /Web 模式不支持客户端覆盖安装，请从浏览器下载完整安装包或使用服务端更新脚本/)
  assert.match(devApiSource, /download_app_installer\(\) \{\s*return \{[\s\S]*?supported: false,[\s\S]*?cancelled: false/)
  assert.match(devApiSource, /cancel_app_installer_download\(\) \{\s*return \{[\s\S]*?cancelled: false/)
})

test('主入口接线：main.js 改为导入组件并透传 autoStart，about.js 提供立即在线更新按钮', () => {
  assert.match(mainSource, /import \{ showInstallerUpdateModal \} from '\.\/components\/installer-update-modal\.js'/)
  assert.doesNotMatch(mainSource, /function showInstallerUpdateModal\(/)
  assert.doesNotMatch(mainSource, /function sanitizeReleaseNotesHtml\(/)
  assert.doesNotMatch(mainSource, /function renderReleaseNotesMarkdown\(/)
  assert.match(mainSource, /autoStart: Boolean\(options\.autoStart\)/)
  assert.match(mainSource, /titleHtml: escapeHtml\(t\('about\.versionAvailable', \{ version: latest \}\)\)/)
  assert.match(mainSource, /_cleanupInstallerUpdateModal/)
  assert.match(mainSource, /window\.addEventListener\('clawpanel:show-installer-update'/)

  assert.match(aboutSource, /data-panel-update-online/)
  assert.match(aboutSource, /detail: \{ \.\.\.detail, force: true, autoStart: true \}/)
  assert.match(aboutSource, /isTauriRuntime\(\) && !!recommendedAsset\?\.downloadUrl/)
  assert.match(aboutSource, /t\('about\.updateNowOnline'\)/)
  assert.match(aboutSource, /t\('about\.browserDownloadFallback'\)/)
})
