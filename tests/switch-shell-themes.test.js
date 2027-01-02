import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)) },
    removeItem: k => { map.delete(k) },
    clear: () => { map.clear() },
  }
}

function createFakeDom({ hash = '#/apps', darkOs = false, lang = 'zh-CN' } = {}) {
  const styleProps = new Map()
  const htmlEl = {
    lang,
    dataset: {},
    style: {
      backgroundColor: '',
      setProperty: (k, v) => styleProps.set(k, String(v)),
      getProperty: k => styleProps.get(k),
    },
    setAttribute(name, val) {
      if (name === 'lang') this.lang = String(val)
    },
  }
  const bodyEl = {
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {} },
  }
  const docEl = {
    documentElement: htmlEl,
    body: bodyEl,
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({
      className: '',
      style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {},
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      appendChild() {},
      remove() {},
    }),
  }
  const winEl = {
    location: { hash },
    matchMedia: query => ({
      matches: darkOs && query.includes('prefers-color-scheme: dark'),
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    CustomEvent: class CustomEvent {
      constructor(name, opts = {}) {
        this.type = name
        this.detail = opts.detail
      }
    },
  }
  return { htmlEl, bodyEl, docEl, winEl, styleProps }
}

test('resolveEngineIdByRoute 纯函数与 Hub 路由对齐：全部多引擎前缀与 Hub/深度路由正确映射', async () => {
  const { resolveEngineIdByRoute } = await import('../src/lib/engine-manager.js')

  assert.equal(resolveEngineIdByRoute('/h/setup'), 'hermes')
  assert.equal(resolveEngineIdByRoute('#/h/dashboard?tab=1'), 'hermes')
  assert.equal(resolveEngineIdByRoute('/h/group-chat'), 'hermes')
  assert.equal(resolveEngineIdByRoute('/dsh/dashboard'), 'deepseek-harness')
  assert.equal(resolveEngineIdByRoute('/dsh/workspace'), 'deepseek-harness')
  assert.equal(resolveEngineIdByRoute('/opencode/dashboard'), 'opencode')
  assert.equal(resolveEngineIdByRoute('/opencode/workspace'), 'opencode')
  assert.equal(resolveEngineIdByRoute('/pi/dashboard'), 'pi')
  assert.equal(resolveEngineIdByRoute('/pi/workspace'), 'pi')

  for (const ocRoute of [
    '/dashboard', '/services', '/models', '/gateway', '/chat', '/agents',
    '/memory', '/cron', '/logs', '/channels', '/security', '/skills',
    '/dreaming', '/communication', '/setup', '/config', '/instances',
  ]) {
    assert.equal(resolveEngineIdByRoute(ocRoute), 'openclaw', `应推导为 openclaw: ${ocRoute}`)
  }

  for (const hubRoute of [
    '/apps', '/router', '/assets', '/activity', '/settings',
    '/settings?section=appearance', '/account', '/about', '/x/landing',
    '/assistant', '/media', '/model-channels', '/engine-select', '/glossary',
    '', '/', '#/',
  ]) {
    assert.equal(resolveEngineIdByRoute(hubRoute), null, `Hub/共享路由应推导为 null: ${hubRoute}`)
  }
})

test('多引擎状态机：URL 驱动冷启动直达、前后台往返、禁止篡改 defaultRoute 与禁止写盘 clawpanel.json', async () => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevStorage = globalThis.localStorage
  const { docEl, winEl } = createFakeDom({ hash: '#/h/setup' })
  globalThis.window = winEl
  globalThis.document = docEl
  globalThis.localStorage = createMemoryStorage()

  try {
    const engineMgr = await import(`../src/lib/engine-manager.js?t=${Date.now()}`)
    const router = await import('../src/router.js')
    const { api } = await import('../src/lib/tauri-api.js')

    let writeCalls = 0
    const origWrite = api.writePanelConfig
    const origRead = api.readPanelConfig
    api.readPanelConfig = async () => ({ engineMode: 'openclaw', engineSetupChoice: 'openclaw' })
    api.writePanelConfig = async () => { writeCalls++ }

    let ocCleanups = 0
    let hermesBoots = 0
    let piBoots = 0
    engineMgr.registerEngine({
      id: 'openclaw',
      name: 'OpenClaw',
      getRoutes: () => [{ path: '/dashboard', loader: async () => ({}) }],
      getDefaultRoute: () => '/dashboard',
      boot: async () => {},
      cleanup: () => { ocCleanups++ },
    })
    engineMgr.registerEngine({
      id: 'hermes',
      name: 'Hermes Agent',
      getRoutes: () => [{ path: '/h/setup', loader: async () => ({}) }, { path: '/h/dashboard', loader: async () => ({}) }],
      getDefaultRoute: () => '/h/dashboard',
      boot: async () => { hermesBoots++ },
      cleanup: () => {},
    })
    engineMgr.registerEngine({
      id: 'pi',
      name: 'Pi',
      getRoutes: () => [{ path: '/pi/workspace', loader: async () => ({}) }],
      getDefaultRoute: () => '/pi/dashboard',
      boot: async () => { piBoots++ },
      cleanup: () => {},
    })

    router.setDefaultRoute('/apps')

    // 1. 即使配置为 openclaw，F5 刷新直达 #/h/setup 必须直接激活 hermes
    await engineMgr.initEngineManager('/h/setup')
    assert.equal(engineMgr.getActiveEngineId(), 'hermes')
    assert.equal(docEl.body.dataset.activeEngine, 'hermes')
    assert.equal(writeCalls, 0, 'initEngineManager 不得写盘')
    winEl.location.hash = ''
    assert.equal(router.getCurrentRoute(), '/apps', 'activateEngine 不得篡改全局 defaultRoute')

    // 2. 切入 Switch Hub（/apps）时，body[data-active-engine] 应切换为 hub 隔离引擎专属侧栏样式
    engineMgr.syncEngineByRoute('/apps')
    assert.equal(docEl.body.dataset.activeEngine, 'hub')
    assert.equal(engineMgr.getActiveEngineId(), 'hermes')

    // 3. 浏览器后退/前进切往 /pi/workspace，再切往 /dashboard，再回 /h/setup
    engineMgr.syncEngineByRoute('/pi/workspace')
    assert.equal(engineMgr.getActiveEngineId(), 'pi')
    assert.equal(docEl.body.dataset.activeEngine, 'pi')

    engineMgr.syncEngineByRoute('/dashboard')
    assert.equal(engineMgr.getActiveEngineId(), 'openclaw')
    assert.equal(docEl.body.dataset.activeEngine, 'openclaw')

    await engineMgr.switchEngine('hermes')
    assert.equal(engineMgr.getActiveEngineId(), 'hermes')
    assert.equal(ocCleanups, 1, '切出 OpenClaw 应执行一次 cleanup')
    assert.equal(writeCalls, 0, 'switchEngine 进入深度视图绝不能写盘 clawpanel.json')

    winEl.location.hash = ''
    assert.equal(router.getCurrentRoute(), '/apps', 'switchEngine 绝不能覆盖全局 defaultRoute')
    assert.ok(piBoots >= 1 && hermesBoots >= 1)

    api.readPanelConfig = origRead
    api.writePanelConfig = origWrite
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.localStorage = prevStorage
  }
})

test('router.js 原型链免疫与无内联 onclick', () => {
  const src = read('src/router.js')
  assert.match(src, /const routes = Object\.create\(null\)/)
  assert.match(src, /const _moduleCache = Object\.create\(null\)/)
  assert.doesNotMatch(src, /onclick=/)
  assert.match(src, /setBeforeRoute/)
})

test('main.js XSS 转义、tray-updated 增量事件、Web mustChangePassword 流程与深链接契约', () => {
  const src = read('src/main.js')
  // escapeHtml 覆盖单引号
  assert.match(src, /replace\(\/'\/g,\s*'&#39;'\)/)
  // 更新弹窗 & backendDown & 登录默认密码框转义 + 监听器清理
  assert.match(src, /escapeHtml\(t\('about\.versionAvailable',\s*\{\s*version:\s*latest\s*\}\)\)/)
  assert.match(src, /const title = escapeHtml\(versionMismatch/)
  assert.match(src, /value="\$\{hasDefault \? escapeHtml\(defaultPw\) : ''\}"/)
  assert.match(src, /_cleanupInstallerUpdateModal/)
  // tray-updated 不再粗暴 reloadCurrentRoute()，改为派发 clawpanel:switch-updated
  assert.match(src, /CustomEvent\('clawpanel:switch-updated'/)
  assert.doesNotMatch(src, /reloadCurrentRoute/)
  // 保留冷启动 takePendingDeeplinks
  assert.match(src, /takePendingDeeplinks\(\)/)
  // Web mustChangePassword 改密流与去掉硬编码黑字/内联 onclick
  assert.match(src, /enterForceChangeStep/)
  assert.match(src, /\/__api\/auth_change_password/)
  assert.doesNotMatch(src, /color:#18181b/)
  assert.doesNotMatch(src, /onclick="location\.reload\(\)"/)
  // 保留 Switch-First 路由注册契约
  for (const r of ['/apps', '/router', '/assets', '/activity', '/settings', '/account', '/x/landing']) {
    if (r !== '/settings' && r !== '/about') {
      assert.ok(src.includes(`registerRoute('${r}'`), `main.js 缺少 registerRoute('${r}')`)
    }
  }
})

test('.clawtheme.json 颜色解析器支持全格式 RGBA、拒绝透明文字背景、WCAG 4.5:1 门禁与纯字体白名单', async () => {
  const packs = await import('../src/lib/theme-packs.js')

  // 1. 颜色解析与 suggestReadableInk（不再对 rgb/hsl/#RRGGBBAA 失灵）
  assert.deepEqual(packs.parseCssColorToRgba('#fff'), { r: 255, g: 255, b: 255, a: 1 })
  assert.equal(packs.normalizeColor('#abc'), '#AABBCC')
  assert.equal(packs.normalizeColor('rgb(255, 255, 255)'), '#FFFFFF')
  assert.equal(packs.normalizeColor('hsl(0 0% 100%)'), '#FFFFFF')
  assert.equal(packs.suggestReadableInk('rgb(255, 255, 255)'), '#111113')
  assert.equal(packs.suggestReadableInk('hsl(0, 0%, 100%)'), '#111113')
  assert.equal(packs.suggestReadableInk('#FFFFFFFF'), '#111113')
  assert.equal(packs.suggestReadableInk('rgb(16, 17, 19)'), '#FFFFFF')

  // 2. 所有 8 套内置主题均严格满足 contrast >= 4.5 且 brand 与 suggestReadableInk(brand) 对比度充足
  assert.equal(packs.BUILTIN_THEME_PACKS.length, 8)
  for (const pack of packs.BUILTIN_THEME_PACKS) {
    for (const mode of ['light', 'dark']) {
      const pal = pack[mode]
      const ratio = packs.computeContrastRatio(pal.canvas, pal.ink1)
      assert.ok(ratio >= 4.5, `${pack.id}.${mode} canvas/ink1 对比度过低: ${ratio}`)
      const brandInk = packs.suggestReadableInk(pal.brand)
      const brandRatio = packs.computeContrastRatio(pal.brand, brandInk)
      assert.ok(brandRatio >= 4.5, `${pack.id}.${mode} brand/text-inverse 对比度过低: ${brandRatio}`)
    }
  }

  // 3. 拒绝透明颜色绕过门禁
  const makePack = (overrides = {}) => ({
    schema: 'claw-ui-pack-v1',
    id: 'test_custom_pack',
    name: 'Test Pack',
    defaultMode: 'light',
    light: {
      sidebar: '#F4F4F5',
      canvas: '#FFFFFF',
      elevated: '#FFFFFF',
      subtle: '#ECECEF',
      hairline: '#E4E4E7',
      ink1: '#141413',
      ink2: '#4A4945',
      ink3: '#7A776F',
      brand: '#CC6A3D',
      ctaMode: 'accent',
    },
    dark: {
      sidebar: '#101113',
      canvas: '#141517',
      elevated: '#1B1D20',
      subtle: '#222429',
      hairline: '#2A2D33',
      ink1: '#F7F8F8',
      ink2: '#B8C0CC',
      ink3: '#727883',
      brand: '#7582E8',
      ctaMode: 'ink',
    },
    ...overrides,
  })

  const resTrans = packs.validateThemePack(makePack({
    light: { ...makePack().light, ink1: '#FFFFFF00' },
  }))
  assert.equal(resTrans.ok, false, '应拒绝全透明 #FFFFFF00 文字色')

  const resTransRgba = packs.validateThemePack(makePack({
    light: { ...makePack().light, canvas: 'rgba(255, 255, 255, 0.1)' },
  }))
  assert.equal(resTransRgba.ok, false, '应拒绝透明背景色')

  // 4. rgb() 低对比度应触发 WCAG 4.5:1 自动纠正，而非跳过
  const resLowContrast = packs.validateThemePack(makePack({
    light: { ...makePack().light, canvas: 'rgb(255, 255, 255)', ink1: 'rgb(235, 235, 235)' },
  }))
  assert.equal(resLowContrast.ok, true)
  assert.ok(resLowContrast.warnings.length >= 1, 'rgb() 同亮色应触发对比度纠正警告')
  assert.equal(resLowContrast.pack.light.ink1, '#111113')

  // 5. 字体白名单阻断 var() / image-set() / url()
  for (const unsafeFont of ['var(--evil)', 'image-set("a.png" 1x)', 'Inter; color: red']) {
    const resFont = packs.validateThemePack(makePack({
      typography: { uiFont: unsafeFont },
    }))
    assert.equal(resFont.ok, false, `应拒绝不安全字体表达式: ${unsafeFont}`)
  }

  // 6. 8 套主题包 ID 国际化元数据映射与兜底
  const seenIds = packs.BUILTIN_THEME_PACKS.map(p => p.id)
  assert.deepEqual(seenIds, [
    'paper_ink', 'linear_precision', 'apple_clarity', 'raycast_cockpit',
    'forest_sage', 'swiss_poster', 'indigo_atelier', 'warm_atelier',
  ])
  const mockT = k => (k === 'sw.themePack_swiss_poster_name' ? 'Swiss Poster' : k)
  const mapped = packs.getLocalizedThemePackMeta(packs.BUILTIN_THEME_PACKS[5], mockT)
  assert.equal(mapped.name, 'Swiss Poster')
  assert.equal(mapped.tag, '顶部导航')
})

test('theme.js 深色系统首帧防白屏对齐 + index.html 11 语启动屏与预渲染脚本验证', async () => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevStorage = globalThis.localStorage
  const { htmlEl, docEl, winEl, styleProps } = createFakeDom({ darkOs: true })
  globalThis.window = winEl
  globalThis.document = docEl
  globalThis.localStorage = createMemoryStorage()

  try {
    const themeMod = await import(`../src/lib/theme.js?t=${Date.now()}`)
    themeMod.initTheme()
    assert.equal(themeMod.getActivePackId(), 'linear_precision', '深色系统新装默认对齐深色包 linear_precision')
    assert.equal(themeMod.getTheme(), 'dark')

    // 手动切换明暗后，点选主题包复位 mode='auto'
    themeMod.toggleTheme()
    assert.equal(themeMod.getThemeModePreference(), 'light')
    themeMod.setThemePack('raycast_cockpit', { mode: 'auto', animate: false })
    assert.equal(themeMod.getThemeModePreference(), 'auto')
    assert.equal(themeMod.getTheme(), 'dark')
    assert.equal(styleProps.get('--text-inverse'), '#111113')

    // 验证 swiss_poster 暗色模式 --text-inverse 必须为深色，避免白底白字
    themeMod.setThemePack('swiss_poster', { mode: 'auto', animate: false })
    assert.equal(themeMod.getTheme(), 'light')
    themeMod.setThemeModePreference('dark', { animate: false })
    assert.equal(styleProps.get('--accent'), '#FFFFFF')
    assert.equal(styleProps.get('--text-inverse'), '#111113')
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.localStorage = prevStorage
  }

  // 验证 index.html 头部防闪屏脚本执行：system 模式、布局恢复、11 语与非 zh-CN 回退 en
  const htmlSrc = read('index.html')
  const headScriptMatch = htmlSrc.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)
  assert.ok(headScriptMatch, 'index.html 缺少 head 内联防闪屏脚本')
  const { htmlEl: h2, docEl: d2, winEl: w2, styleProps: sp2 } = createFakeDom({ darkOs: true })
  const ls2 = createMemoryStorage()
  ls2.setItem('clawpanel-theme-pack', 'warm_atelier')
  ls2.setItem('clawpanel-theme-mode-pref', 'system')
  vm.runInNewContext(headScriptMatch[1], { window: w2, document: d2, localStorage: ls2 })
  assert.equal(h2.dataset.theme, 'dark', 'system 模式应跟随系统深色')
  assert.equal(h2.dataset.themePack, 'warm_atelier')
  assert.equal(h2.dataset.navLayout, 'compact_dock')
  assert.equal(sp2.get('--splash-bg'), '#1A1512')

  // 验证启动屏支持 11 语言且未知非中文语言回退 en
  for (const lang of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'vi', 'es', 'pt', 'ru', 'fr', 'de']) {
    assert.ok(htmlSrc.includes(`'${lang}':`), `index.html 启动屏缺少语言: ${lang}`)
  }
  assert.match(htmlSrc, /return saved\.toLowerCase\(\)\.indexOf\('zh'\) === 0 \? 'zh-CN' : 'en'/)
})

test('4 套导航布局、全局 z-index、对比度 var(--text-inverse)、debug 作用域与组件 i18n 检查', () => {
  const themePacksCss = read('src/style/theme-packs.css')
  const switchCss = read('src/style/switch.css')
  const layoutCss = read('src/style/layout.css')
  const aiDrawerCss = read('src/style/ai-drawer.css')
  const componentsCss = read('src/style/components.css')
  const debugCss = read('src/style/debug.css')
  const siteMsgCss = read('src/style/site-message-center.css')
  const chatCss = read('src/style/chat.css')
  const pagesCss = read('src/style/pages.css')
  const assistantCss = read('src/style/assistant.css')
  const piCss = read('src/style/pi.css')
  const platformAccountCss = read('src/style/platform-account.css')
  const sidebarJs = read('src/components/sidebar.js')
  const aiDrawerJs = read('src/components/ai-drawer.js')
  const appearanceJs = read('src/components/appearance-panel.js')
  const modelPickerJs = read('src/components/model-picker.js')

  // 1. top_bar 修复负滚动左裁切 & 恢复邀请与余额 & min-width: 0
  assert.doesNotMatch(themePacksCss, /html\[data-nav-layout="top_bar"\]\s+#sidebar\s+\.sidebar-nav\s*\{[^}]*justify-content:\s*center/)
  assert.match(themePacksCss, /html\[data-nav-layout="top_bar"\]\s+#sidebar\s+\.sidebar-nav\s*>\s*\.nav-section:first-child\s*\{[^}]*margin-left:\s*auto/)
  assert.match(themePacksCss, /html\[data-nav-layout="top_bar"\]\s+#sidebar\s+\.sidebar-platform-copy small\s*\{[^}]*display:\s*block/)
  assert.match(platformAccountCss, /\.sidebar-platform-copy\s*\{[^}]*min-width:\s*0/)

  // 2. 4 处 z-index 层叠规范
  assert.match(themePacksCss, /html\[data-nav-layout="top_bar"\]\s+#sidebar\s*\{[^}]*z-index:\s*400/)
  assert.match(switchCss, /\.sw-progress-dock\s*\{[^}]*z-index:\s*1150/)
  assert.match(aiDrawerCss, /\.ai-fab\s*\{[^}]*z-index:\s*880/)
  assert.doesNotMatch(aiDrawerCss, /rgba\(99,\s*102,\s*241/)
  for (const hiddenRoute of ['/chat', '/h/chat', '/h/group-chat', '/dsh/workspace', '/opencode/workspace', '/pi/workspace']) {
    assert.ok(aiDrawerJs.includes(`'${hiddenRoute}'`), `ai-drawer.js 应隐藏 FAB 于 ${hiddenRoute}`)
  }
  assert.match(layoutCss, /@media\s*\(max-width:\s*768px\)\s*\{[\s\S]*?body\.has-password-change-banner\s*\{[\s\S]*?flex-direction:\s*column/)
  assert.match(layoutCss, /@media\s*\(max-width:\s*768px\)\s*\{[\s\S]*?\.password-change-banner\s*\{[\s\S]*?position:\s*relative/)

  // 3. debug.css 作用域隔离
  assert.match(debugCss, /\.debug-page\s+\.config-section\s*\{/)
  assert.doesNotMatch(debugCss, /^\.config-section\s*\{/m)

  // 4. --accent 背景统一改用 var(--text-inverse)
  assert.match(switchCss, /\.sw-drawer\s+\.btn-accent\s*\{[^}]*var\(--text-inverse/)
  assert.match(aiDrawerCss, /\.ai-fab\s*\{[^}]*var\(--text-inverse/)
  assert.match(componentsCss, /\.login-card\s+\.login-btn\s*\{[^}]*var\(--text-inverse/)
  assert.match(siteMsgCss, /\.site-message-tab\.active small\s*\{[^}]*var\(--text-inverse/)
  assert.match(chatCss, /\.msg-user\s+\.msg-bubble\s*\{[^}]*var\(--text-inverse/)
  assert.match(chatCss, /\.chat-send-btn\s*\{[^}]*var\(--text-inverse/)
  assert.match(pagesCss, /\.upgrade-task-bar\s*\{[^}]*var\(--text-inverse/)
  assert.match(pagesCss, /\.gw-option-card\.selected\s+\.gw-option-icon\s*\{[^}]*var\(--text-inverse/)
  assert.match(pagesCss, /\.hermes-phase\.active\s+\.hermes-phase-dot\s*\{[^}]*var\(--text-inverse/)
  assert.match(pagesCss, /\.hermes-chat-bubble\.user\s*\{[^}]*var\(--text-inverse/)
  assert.match(assistantCss, /\.ast-send-btn\s*\{[^}]*var\(--text-inverse/)
  assert.match(assistantCss, /\.ast-guide-badge\s*\{[^}]*var\(--text-inverse/)
  assert.match(piCss, /\.pi-send\s*\{[^}]*var\(--text-inverse/)

  // 5. sidebar.js 返回图标拆分、升级卡 tooltip、滚轮横向滚动与折叠按钮
  assert.match(sidebarJs, /sidebar-back-icon/)
  assert.match(sidebarJs, /id="kernel-upgrade-hint"[^>]*data-tooltip=/)
  assert.match(sidebarJs, /addEventListener\('wheel'/)
  assert.match(sidebarJs, /btn-sidebar-collapse/)

  // 6. appearance-panel.js 点击卡片复位 mode:'auto' + 安全 style 过滤 + themePack i18n
  assert.match(appearanceJs, /setThemePack\(id,\s*\{[\s\S]*?mode:\s*'auto'/)
  assert.match(appearanceJs, /getLocalizedThemePackMeta/)
  assert.match(appearanceJs, /safeCssColor/)

  // 7. model-picker.js 使用 sw.modelPicker* 键且无冻结中文标签
  for (const k of [
    'sw.modelPickerAll',
    'sw.modelPickerFavorites',
    'sw.modelPickerOther',
    'sw.modelPickerReasoning',
    'sw.modelPickerUnfavorite',
    'sw.modelPickerFavorite',
  ]) {
    assert.ok(modelPickerJs.includes(k), `model-picker.js 缺少国际化键: ${k}`)
  }
  assert.doesNotMatch(modelPickerJs, /label:\s*'全部'|label:\s*'★ 常用'|label:\s*'其他'|is-reason">推理</)
})
