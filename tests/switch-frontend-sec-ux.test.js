import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// 仅在测试进程内 stub 静态资源扩展名（.svg/.png/.css），不依赖 node_modules 也可直接跑纯 Node 测试
if (typeof registerHooks === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      if (/\.(svg|png|jpe?g|webp|css)(?:$|\?)/i.test(url)) {
        return { format: 'module', shortCircuit: true, source: 'export default ""' }
      }
      return nextLoad(url, context)
    },
  })
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')

const readSrc = rel => readFileSync(resolve(ROOT, rel), 'utf8')

function createMiniStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
  }
}

function createFakeElement(tagName, { id = '', textContent = '', children = [], dataset = {}, attrs = {} } = {}) {
  const el = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    id,
    textContent,
    innerHTML: '',
    children: [...children],
    dataset: { ...dataset },
    disabled: false,
    hidden: false,
    isConnected: true,
    style: { minWidth: '', display: '' },
    _attrs: new Map(Object.entries(attrs)),
    _classes: new Set(),
    parentNode: null,
    classList: {
      add: c => el._classes.add(c),
      remove: c => el._classes.delete(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (el._classes.has(c)) el._classes.delete(c)
          else el._classes.add(c)
        } else if (force) el._classes.add(c)
        else el._classes.delete(c)
      },
      contains: c => el._classes.has(c),
    },
    getAttribute: k => (el._attrs.has(k) ? el._attrs.get(k) : null),
    setAttribute: (k, v) => el._attrs.set(k, String(v)),
    removeAttribute: k => el._attrs.delete(k),
    addEventListener: () => {},
    removeEventListener: () => {},
    getBoundingClientRect: () => ({ width: 96, height: 28 }),
    querySelector: sel => el.querySelectorAll(sel)[0] || null,
    querySelectorAll: sel => {
      const out = []
      const walk = node => {
        for (const ch of node.children || []) {
          if (sel === 'input' && ch.tagName === 'INPUT') out.push(ch)
          else if (sel === 'input[type="file"]' && ch.tagName === 'INPUT' && ch.type === 'file') out.push(ch)
          else if (sel === '[data-sw-btn-label]' && ch.dataset?.swBtnLabel !== undefined) out.push(ch)
          else if (sel === 'button' && ch.tagName === 'BUTTON') out.push(ch)
          walk(ch)
        }
      }
      walk(el)
      return out
    },
    insertAdjacentElement: (pos, node) => {
      node.parentNode = el
      if (pos === 'afterbegin') el.children.unshift(node)
      else el.children.push(node)
      return node
    },
    appendChild: node => {
      node.parentNode = el
      el.children.push(node)
      return node
    },
    remove: () => {
      if (!el.parentNode) return
      const idx = el.parentNode.children.indexOf(el)
      if (idx >= 0) el.parentNode.children.splice(idx, 1)
      el.parentNode = null
    },
  }
  for (const ch of el.children) ch.parentNode = el
  return el
}

test('markdown.js XSS 红队测试：代码块全语种、单行围栏、实体完整性与禁止外链/事件注入', async () => {
  const { renderMarkdown, escapeHtml } = await import('../src/lib/markdown.js')

  assert.equal(escapeHtml(`& < > " '`), '&amp; &lt; &gt; &quot; &#39;')

  // 1. 含特殊字符的语言标识（c++ / ts-node）与 CRLF 代码块不得透传裸标签
  const multiLang = renderMarkdown("```c++\r\n<img src=x onerror=alert(1)>\r\n```\n\n```ts-node\n<script>alert(1)</script>\n```")
  assert.ok(!multiLang.includes('<script>'), '代码块内 script 必须被转义')
  assert.ok(!/<img[^>]+onerror/i.test(multiLang), '代码块内 img onerror 必须被转义')
  assert.ok(multiLang.includes('&lt;script&gt;'), 'script 标签应转为实体')

  // 2. 单行围栏代码块 & 未闭合围栏
  const singleLine = renderMarkdown('```<script>alert(1)</script>``` ```<img src=x onerror=alert(1)>```')
  assert.ok(!singleLine.includes('<script>'))
  assert.ok(!/<img\b/i.test(singleLine))

  const unclosedFence = renderMarkdown('```html\n<script>alert(1)</script>')
  assert.ok(!unclosedFence.includes('<script>'))
  assert.ok(unclosedFence.includes('&lt;script&gt;'))

  // 3. 单引号实体 &#39; 在高亮数字正则后不得被拆毁为 &#<span>39</span>;
  const quotedCode = renderMarkdown("```js\nconst msg = 'hello 42'\n```")
  assert.ok(quotedCode.includes('&#39;'), '&#39; 实体必须完整保留')
  assert.ok(!quotedCode.includes('&#<span'), '数字正则不得误拆 &#39;')

  // 4. 图片/链接属性逃逸与危险协议拦截
  const vectors = [
    '![x" onerror="alert(1)](https://example.com/a.png)',
    "![a](x'+eval(1)+')",
    '![svg](data:image/svg+xml,<svg onload=alert(1)></svg>)',
    '![html](data:text/html,<script>alert(1)</script>)',
    '[click](javascript:alert(1))',
    '[vb](vbscript:msgbox(1))',
    '[hover](https://example.com" onmouseover="alert(1))',
    '<svg onload=alert(1)>',
    '" onclick="alert(1)',
  ]
  for (const vec of vectors) {
    const html = renderMarkdown(vec)
    // 剥离每个 HTML 标签内部完整双引号/单引号属性值后，不得残留任何裸事件属性（on*=）
    const tags = html.match(/<[^>]+>/g) || []
    for (const tag of tags) {
      const strippedAttrs = tag.replace(/\s[\w:-]+="[^"]*"/g, '').replace(/\s[\w:-]+='[^']*'/g, '')
      assert.ok(!/\son[a-z]+\s*=/i.test(strippedAttrs), `标签发生属性逃逸: ${vec} => ${tag}`)
    }
    assert.ok(!/<script|<svg\b/i.test(html), `禁止渲染危险标签: ${vec}`)
    assert.ok(!/href="(?:javascript|vbscript):/i.test(html), `禁止渲染危险 href: ${vec}`)
  }

  // 5. allowRemoteImages: false 默认用于历史会话，外链图片降级为安全文本链接而非 <img>
  const remoteBlocked = renderMarkdown('![logo](https://tracker.example.com/pixel.png)', { allowRemoteImages: false })
  assert.ok(!/<img\b/i.test(remoteBlocked), 'allowRemoteImages: false 不应生成 <img> 标签')
  assert.ok(remoteBlocked.includes('[外链图片: logo]'))
  assert.ok(remoteBlocked.includes('href="https://tracker.example.com/pixel.png"'))

  // 6. 合法位图 data URL 与普通 Markdown 保留正常渲染
  const okImg = renderMarkdown('![dot](data:image/png;base64,iVBORw0KGgo=)')
  assert.ok(okImg.includes('<img src="data:image/png;base64,iVBORw0KGgo="'))
})

test('tauri-api.js 状态机测试：_cacheGen 丢弃过期在途回填、远程节点 credentials: omit 与启动守卫、Skills installMode 透传', async tCtx => {
  const prevWindow = globalThis.window
  const prevLocalStorage = globalThis.localStorage
  const prevFetch = globalThis.fetch
  const prevDocument = globalThis.document

  const listeners = new Map()
  const fetchCalls = []
  let resolveSlowFetch = null
  let fetchMode = 'fast'

  const localStorageMock = createMiniStorage()
  globalThis.localStorage = localStorageMock
  globalThis.window = {
    location: { hostname: 'localhost' },
    localStorage: localStorageMock,
    addEventListener: (ev, cb) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(cb)
    },
    removeEventListener: (ev, cb) => listeners.get(ev)?.delete(cb),
    dispatchEvent: ev => {
      for (const cb of listeners.get(ev.type) || []) cb(ev)
    },
  }
  globalThis.document = {
    createElement: () => createFakeElement('div'),
  }
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : null })
    const jsonHeaders = { get: h => (String(h).toLowerCase() === 'content-type' ? 'application/json' : null) }
    if (fetchMode === 'slow-once') {
      fetchMode = 'fast'
      return await new Promise(resolve => {
        resolveSlowFetch = payload => resolve({ ok: true, status: 200, headers: jsonHeaders, json: async () => payload })
      })
    }
    return {
      ok: true,
      status: 200,
      headers: jsonHeaders,
      json: async () => ({ ok: true, apps: [{ id: 'fresh-app' }], seq: fetchCalls.length }),
    }
  }

  tCtx.after(() => {
    globalThis.window = prevWindow
    globalThis.localStorage = prevLocalStorage
    globalThis.fetch = prevFetch
    globalThis.document = prevDocument
  })

  const { api, getCacheGeneration, setActiveSwitchNode, saveSwitchRemoteNode, deleteSwitchRemoteNode } = await import('../src/lib/tauri-api.js')

  // 1. 飞行中读在写变更（invalidate）后才返回，绝不可回填脏缓存
  const gen0 = getCacheGeneration()
  fetchMode = 'slow-once'
  const staleReadPromise = api.switchAppsStatus()
  await api.switchProviderSave({ id: 'p1', name: 'Test', baseUrl: 'https://api.example.com/v1', protocol: 'openai-completions' })
  const gen1 = getCacheGeneration()
  assert.ok(gen1 > gen0, `写操作后 _cacheGen 应单调递增: ${gen0} -> ${gen1}`)

  // 慢请求此刻带着旧数据回来
  resolveSlowFetch({ ok: true, apps: [{ id: 'stale-ghost' }] })
  await staleReadPromise

  // 再次读取应重新发起请求获取 fresh-app，而非命中 stale-ghost
  const beforeCount = fetchCalls.length
  const freshRes = await api.switchAppsStatus()
  assert.equal(fetchCalls.length, beforeCount + 1, '过期在途回填被丢弃后，下一次读取必须重查后端')
  assert.equal(freshRes.apps[0].id, 'fresh-app')

  // 2. Skills installMode 透传
  await api.switchSkillsScanImport({ sourcePath: '/tmp/s', sourceAppId: 'codex', installMode: 'copy' })
  const scanCall = fetchCalls.at(-1)
  assert.equal(scanCall.body.installMode, 'copy')

  await api.switchSkillsToggle({ slug: 'demo', enabledApps: ['codex'], installMode: 'symlink' })
  const toggleCall = fetchCalls.at(-1)
  assert.equal(toggleCall.body.installMode, 'symlink')

  // 3. 远程节点强制 credentials: 'omit'，且禁止拉起本地应用进程
  const remoteNode = saveSwitchRemoteNode({ name: 'Server A', url: 'https://remote.example.com:3000', token: 'secret-tok' })
  setActiveSwitchNode(remoteNode.id)
  try {
    await api.switchAppsStatus()
    const remoteCall = fetchCalls.at(-1)
    assert.equal(remoteCall.opts.credentials, 'omit', '远程节点请求不得携带凭据 Cookie')
    assert.equal(remoteCall.opts.headers.Authorization, 'Bearer secret-tok')

    await assert.rejects(() => api.switchAppLaunch('claude-code'), err => err instanceof Error && err.message.length > 0)
  } finally {
    setActiveSwitchNode('local')
    deleteSwitchRemoteNode(remoteNode.id)
  }
})

test('sw-loading.js 保护 <label><input type="file"> 不被 innerHTML 销毁', async tCtx => {
  const prevDoc = globalThis.document
  globalThis.document = {
    createElement: tag => createFakeElement(tag),
  }
  tCtx.after(() => { globalThis.document = prevDoc })

  const { withButtonLoading } = await import('../src/lib/sw-loading.js')

  const spanLabel = createFakeElement('span', { textContent: '导入 ZIP Skill', dataset: { swBtnLabel: '' } })
  const fileInput = createFakeElement('input', { id: 'sk-zip-file' })
  fileInput.type = 'file'
  const label = createFakeElement('label', { children: [spanLabel, fileInput] })

  let seenDisabledDuringRun = false
  let seenSameInputDuringRun = false
  await withButtonLoading(label, async () => {
    seenDisabledDuringRun = fileInput.disabled === true
    seenSameInputDuringRun = label.querySelector('input[type="file"]') === fileInput
  }, { silentProgress: true })

  assert.ok(seenDisabledDuringRun, '异步导入过程中内部 file input 应被禁用防重复触发')
  assert.ok(seenSameInputDuringRun, '加载态不得重建或卸载内部 <input type="file">')
  assert.equal(label.querySelector('input[type="file"]'), fileInput)
  assert.equal(fileInput.disabled, false, '完成后内部 file input 必须恢复可用')
  assert.equal(spanLabel.style.display, '', '完成后按钮文案应恢复显示')
})

test('sw-progress-tray.js 支持清除已结束任务卡片 (clearFinished)', async tCtx => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const bodyEl = createFakeElement('body')
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  }
  const byId = new Map()
  globalThis.document = {
    body: bodyEl,
    createElement: tag => createFakeElement(tag),
    getElementById: id => byId.get(id) || bodyEl.children.find(c => c.id === id) || null,
    querySelectorAll: () => [],
  }
  tCtx.after(() => {
    globalThis.window = prevWin
    globalThis.document = prevDoc
  })

  const { swProgress } = await import('../src/components/sw-progress-tray.js')
  const t1 = swProgress.trackAction({ title: 'Finished Action', showImmediately: true })
  t1.done()
  const dockEl = bodyEl.children.find(c => c.id === 'sw-progress-dock')
  assert.ok(dockEl && dockEl.innerHTML.includes('data-pt-clear-finished'), '有已完成任务时悬浮进度窗应渲染清除记录按钮')
  swProgress.clearFinished()
  assert.ok(!dockEl.innerHTML.includes('Finished Action'), '调用 clearFinished() 后已完成任务卡片应被清空')
  const traySrc = readSrc('src/components/sw-progress-tray.js')
  assert.match(traySrc, /clearFinishedTasks/)
  assert.match(traySrc, /data-pt-clear-finished/)
  assert.match(traySrc, /sw\.clearProgressRecords/)
})

test('安全红线与 Escape/清理契约验证：零 window.open 绕过、Modal/Drawer Escape 不穿透、页面 cleanup() 全覆盖', () => {
  // 1. 严禁 openExternalUrl(...).catch(() => window.open(...)) 绕过协议限制
  for (const file of [
    'src/pages/apps.js',
    'src/components/app-config-drawer.js',
    'src/engines/xintian/pages/landing.js',
  ]) {
    const src = readSrc(file)
    assert.ok(!/\.catch\(\(\)\s*=>\s*window\.open/.test(src), `${file} 仍残留 window.open 绕过`)
  }

  // 2. settings.js XSS 与 Tauri 运行时判断规范
  const settingsSrc = readSrc('src/pages/settings.js')
  assert.ok(!settingsSrc.includes('window.__TAURI_INTERNALS__'), 'settings.js 应统一调用 isTauriRuntime()')
  assert.match(settingsSrc, /escapeHtml\(/)
  assert.match(settingsSrc, /reloadCurrentRoute\(\)/)

  // 3. channels.js 暗色适配禁止硬编码 #000 标题
  const channelsSrc = readSrc('src/pages/channels.js')
  assert.ok(!channelsSrc.includes('color:#000'), 'channels.js 扫码标题不得硬编码 color:#000')
  assert.match(channelsSrc, /color:var\(--text-primary\)/)

  // 4. about.js 赞助弹窗静音区 + Escape + 保持 tests/about-telegram.test.js 单一 export 契约
  const aboutSrc = readSrc('src/pages/about.js')
  assert.match(aboutSrc, /background:#fff;padding:4px/)
  assert.match(aboutSrc, /stopImmediatePropagation\(\)/)
  assert.match(aboutSrc, /hashchange/)
  assert.equal((aboutSrc.match(/\bexport\s+/g) || []).length, 1, 'about.js 必须保留单一 export 兼容 about-telegram.test.js')

  // 5. Escape 栈隔离与重入清理
  for (const file of [
    'src/components/config-diff-modal.js',
    'src/components/deeplink-import-modal.js',
    'src/pages/assets.js',
    'src/pages/activity.js',
  ]) {
    assert.match(readSrc(file), /stopImmediatePropagation\(\)/, `${file} 弹窗 Escape 必须 stopImmediatePropagation`)
  }
  const drawerSrc = readSrc('src/components/app-config-drawer.js')
  assert.match(drawerSrc, /document\.querySelector\(['"]\.modal-overlay['"]\)/, '抽屉 Escape 需在弹窗覆盖时让位')

  // 6. 核心页面全部导出 cleanup()、防竞态 seq、并响应托盘热切事件 clawpanel:switch-updated
  for (const file of ['src/pages/apps.js', 'src/pages/router.js', 'src/pages/assets.js', 'src/pages/activity.js']) {
    const src = readSrc(file)
    assert.match(src, /export function cleanup\(\)/, `${file} 必须导出 cleanup()`)
    assert.match(src, /clawpanel:switch-updated/, `${file} 必须监听 clawpanel:switch-updated`)
    assert.match(src, /isConnected/, `${file} 必须检查 page.isConnected 防止异步过期写 DOM`)
  }
  const appsSrc = readSrc('src/pages/apps.js')
  assert.match(appsSrc, /clearTimeout\(freshTimer\)/, 'apps.js cleanup() 必须清理 freshTimer')
  assert.match(appsSrc, /closeActiveAppConfigDrawer\(\)/, 'apps.js cleanup() 必须关闭残留配置抽屉')
})

test('tauri-api.js 缓存失效全覆盖、全局托盘监听与命令契约核对', () => {
  const apiSrc = readSrc('src/lib/tauri-api.js')
  assert.match(apiSrc, /switch:\/\/tray-updated/)
  assert.match(apiSrc, /reqGen === _cacheGen/)
  assert.match(apiSrc, /credentials:\s*'omit'/)
  // 检查新增或补齐的跨模块缓存失效关联键
  for (const key of [
    "'switch_prompts_list'",
    "'switch_apps_status'",
    "'switch_env_scan'",
    "'switch_accounts_list'",
    "'switch_skills_list'",
    "'switch_get_common_config'",
    "'switch_snapshots_list'",
    "'read_model_channels'",
    "'switch_providers_list'",
    "'switch_mcp_list'",
  ]) {
    assert.ok(apiSrc.includes(key), `tauri-api.js 应包含失效键 ${key}`)
  }
  assert.match(apiSrc, /invalidate\('switch_providers_list',\s*'read_model_channels',\s*'switch_apps_status',\s*'switch_traffic_query',\s*'switch_traffic_analytics'\)/)
  assert.match(apiSrc, /invalidate\('switch_pricing_list',\s*'switch_traffic_analytics',\s*'switch_traffic_query'\)/)
})

test('第一性原理 UX 契约校验（Router / Apps / Assets / Activity / Drawer / Sync / Landing）', () => {
  const appsSrc = readSrc('src/pages/apps.js')
  assert.match(appsSrc, /sw\.proxyStopConfirmTitle/)
  assert.match(appsSrc, /sw\.proxyStopConfirmMsg/)
  assert.match(appsSrc, /sw\.proxyStoppedCardBadge/)
  assert.match(appsSrc, /sw\.proxyStoppedRecoverBtn/)
  assert.match(appsSrc, /sw\.officialLoginRequiredHint/)
  assert.match(appsSrc, /sw\.remoteSwitchDisabledLaunch/)
  assert.match(appsSrc, /wslSubdirForApp/)

  const routerSrc = readSrc('src/pages/router.js')
  assert.match(routerSrc, /addEventListener\('paste'/)
  assert.match(routerSrc, /applySmartPasteToDraft/)
  assert.match(routerSrc, /defaultTargetAppsForNewProvider/)
  assert.match(routerSrc, /sw\.proxyStopConfirmTitle/)
  assert.match(routerSrc, /sw\.portChangedRewriteHint/)
  assert.match(routerSrc, /sw\.officialLoginRequiredHint/)
  assert.match(routerSrc, /<details class="sw-smart-paste"/)

  const drawerSrc = readSrc('src/components/app-config-drawer.js')
  assert.match(drawerSrc, /flushPendingSideEdits/)
  assert.match(drawerSrc, /dr-go-routing-tab/)
  assert.match(drawerSrc, /guardOfficialAccount/)
  assert.match(drawerSrc, /sw\.installSource_/)
  assert.match(drawerSrc, /sw\.compatCheck_/)
  // 确保 WSL 路径映射在 app-config-drawer.js 唯一定义并被 apps.js 复用，避免双处维护漂移
  assert.match(appsSrc, /import \{[^}]*wslSubdirForApp[^}]*\} from ['"]\.\.\/components\/app-config-drawer\.js['"]/)
  for (const id of ['claude-code', 'codex', 'devin-desktop', 'codebuddy', 'roo-code', 'deepseek-harness', 'pi', 'aider']) {
    assert.ok(drawerSrc.includes(`'${id}'`) || drawerSrc.includes(`${id}:`), `app-config-drawer.js 应配置 ${id} 的 WSL 映射`)
  }

  const assetsSrc = readSrc('src/pages/assets.js')
  assert.match(assetsSrc, /api\.switchMcpSave\(payload,\s*true\)/)
  assert.match(assetsSrc, /api\.switchMcpSave\(\{\s*\.\.\.srv,\s*enabledApps:\s*updatedApps\s*\},\s*true\)/)
  assert.match(assetsSrc, /confirmPromptOverwrite/)
  assert.match(assetsSrc, /sw\.promptsOverwriteConfirmTitle/)
  assert.match(assetsSrc, /presetId:\s*''/)
  assert.match(assetsSrc, /sw\.promptsDeactivateBtn/)
  assert.match(assetsSrc, /sw\.promptsDeactivated/)
  assert.match(assetsSrc, /data-sw-btn-label/)
  assert.match(assetsSrc, /renderRemoteNodeBar/)

  const syncSrc = readSrc('src/components/switch-sync-panel.js')
  assert.match(syncSrc, /data-sw-btn-label/)
  assert.match(syncSrc, /await api\.switchWebdavConfigSave\(readWebdavForm\(\)\)/)

  const actSrc = readSrc('src/pages/activity.js')
  assert.ok(!actSrc.includes("navigate('/assistant')"), 'activity.js 诊断不得强跳离开当前页面')
  assert.match(actSrc, /allowRemoteImages:\s*false/)
  assert.match(actSrc, /escapeCsvCell/)
  assert.ok(actSrc.includes('/^[=+\\-@\\t\\r]/'), 'activity.js CSV 导出必须中和 = + - @ 公式注入前缀')
  assert.match(actSrc, /sw\.sessionsSearchEnterHint/)
  assert.match(actSrc, /resetNodeScopedState/)
  assert.match(actSrc, /renderRemoteNodeBar/)

  const landingSrc = readSrc('src/engines/xintian/pages/landing.js')
  assert.match(landingSrc, /back-hub/)
  assert.match(landingSrc, /onThemeChange/)
})
