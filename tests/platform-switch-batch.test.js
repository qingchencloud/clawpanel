import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer } from 'vite'
import { SUPPORTED_LANGS } from '../src/locales/helper.js'
import platformLocale from '../src/locales/modules/platform.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function createMockDom() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    CustomEvent: globalThis.CustomEvent,
    HTMLElement: globalThis.HTMLElement,
    location: globalThis.location,
  }

  const mkStorage = () => {
    const map = new Map()
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
      clear: () => map.clear(),
    }
  }
  const ls = mkStorage()
  const ss = mkStorage()

  class MockElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase()
      this._html = ''
      this.className = ''
      this.dataset = {}
      this.attributes = new Map()
      this.listeners = new Map()
      this.isConnected = true
      this.disabled = false
      this.hidden = false
      this.open = false
      this.style = {}
      this.classList = {
        set: new Set(),
        add: (...names) => names.forEach(n => this.classList.set.add(n)),
        remove: (...names) => names.forEach(n => this.classList.set.delete(n)),
        toggle: (name, force) => {
          if (force === undefined) {
            this.classList.set.has(name) ? this.classList.set.delete(name) : this.classList.set.add(name)
          } else if (force) this.classList.set.add(name)
          else this.classList.set.delete(name)
        },
        contains: name => this.classList.set.has(name),
      }
    }
    set innerHTML(v) { this._html = String(v ?? '') }
    get innerHTML() { return this._html }
    setAttribute(k, v) { this.attributes.set(k, String(v)) }
    getAttribute(k) { return this.attributes.get(k) }
    removeAttribute(k) { this.attributes.delete(k) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type)
      if (list) this.listeners.set(type, list.filter(f => f !== fn))
    }
    dispatch(type, event) {
      const list = this.listeners.get(type) || []
      for (const fn of list) fn(event)
    }
    querySelector() { return null }
    querySelectorAll() { return [] }
    appendChild(child) { return child }
    remove() {}
    focus() {}
    contains() { return false }
    closest() { return null }
  }

  const bodyEl = new MockElement('body')
  const loc = { hash: '#/account', origin: 'http://127.0.0.1:1420', pathname: '/', href: 'http://127.0.0.1:1420/#/account' }

  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail }
  }
  globalThis.HTMLElement = MockElement
  globalThis.localStorage = ls
  globalThis.sessionStorage = ss
  globalThis.location = loc
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'zh-CN', userAgent: 'node-test' },
    configurable: true,
  })
  globalThis.window = {
    location: loc,
    localStorage: ls,
    sessionStorage: ss,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }
  globalThis.document = {
    hidden: false,
    body: bodyEl,
    activeElement: bodyEl,
    documentElement: new MockElement('html'),
    createElement: tag => new MockElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  return {
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k]
        else if (k === 'navigator') Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true })
        else globalThis[k] = v
      }
    },
  }
}

test('account.js 布局契约：批量接入卡片位于首屏，旧引擎原生配置折叠包裹且保留全部契约钩子', () => {
  const accountSrc = fs.readFileSync(path.join(ROOT, 'src/pages/account.js'), 'utf8')
  const batchIdx = accountSrc.indexOf('data-platform-switch-batch-slot')
  const legacyIdx = accountSrc.indexOf('data-platform-legacy-engines')
  const officialIdx = accountSrc.indexOf('data-platform-official-provider-slot')
  const engineIdx = accountSrc.indexOf('data-platform-engine-access-slot')

  assert.ok(batchIdx > 0, 'missing data-platform-switch-batch-slot')
  assert.ok(legacyIdx > batchIdx, 'legacy engines details must appear below batch card')
  assert.ok(officialIdx > legacyIdx && engineIdx > legacyIdx, 'both legacy slots must stay inside legacy details')
  assert.match(accountSrc, /class="card platform-section sw-advanced-details platform-legacy-engines"/)
  assert.match(accountSrc, /createPlatformSwitchBatchCard/)
  assert.match(accountSrc, /createOfficialProviderCard/)
  assert.match(accountSrc, /createPlatformEngineAccessCard/)
})

test('platform.js 11 语言完整覆盖 batch 与 legacyEngines 文案', () => {
  for (const key of ['legacyEnginesTitle', 'legacyEnginesBadge', 'legacyEnginesDesc']) {
    const entry = platformLocale[key]
    assert.ok(entry && typeof entry === 'object', `missing platform.${key}`)
    for (const lang of SUPPORTED_LANGS) {
      assert.ok(typeof entry[lang] === 'string' && entry[lang].trim().length > 0, `empty platform.${key}[${lang}]`)
    }
  }
  const batch = platformLocale.batch
  assert.ok(batch && typeof batch === 'object', 'missing platform.batch')
  for (const [k, entry] of Object.entries(batch)) {
    for (const lang of SUPPORTED_LANGS) {
      assert.ok(typeof entry[lang] === 'string' && entry[lang].trim().length > 0, `empty platform.batch.${k}[${lang}]`)
    }
  }
})

test('platform-switch-batch-card 纯函数与批量接入 / 模型同步 / 部分失败透出', async () => {
  const dom = createMockDom()
  const vite = await createViteServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'silent',
  })

  try {
    const applyCalls = []
    let failCodex = true
    let appInventory = [
      {
        id: 'claude-code',
        name: 'Claude Code',
        glyph: 'CC',
        version: '1.0.20',
        installed: true,
        capabilities: { provider: true },
        liveMode: 'router',
        binding: { activeProviderId: 'clawpanel-official', activeModelId: 'official/deepseek-flash' },
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        glyph: 'CX',
        version: '0.40.0',
        installed: true,
        capabilities: { provider: true },
        liveMode: 'direct',
        detectedBaseUrl: 'https://api.openai.com/v1',
        binding: {},
      },
      {
        id: 'gemini-cli',
        name: 'Gemini CLI',
        glyph: 'GM',
        version: '0.9.1',
        installed: true,
        capabilities: { provider: true },
        liveMode: 'unmanaged',
        binding: {},
      },
      {
        id: 'aider',
        name: 'Aider',
        glyph: 'AD',
        installed: false,
        capabilities: { provider: true },
        liveMode: 'unmanaged',
        binding: {},
      },
      {
        id: 'claude-desktop',
        name: 'Claude Desktop',
        glyph: 'CD',
        installed: true,
        capabilities: { provider: false, mcp: true },
        liveMode: 'unmanaged',
        binding: {},
      },
    ]

    globalThis.fetch = async (url, init) => {
      const cmd = String(url).split('/__api/').pop()
      const body = init?.body ? JSON.parse(init.body) : {}
      let payload = {}
      if (cmd === 'platform_snapshot' || cmd === 'platform_restore') {
        payload = {
          supported: true,
          epoch: 5,
          phase: 'bound',
          member: {
            member_id: 'mem_batch_1',
            email_masked: 'b***@qt.cool',
            eligible_model_ids: ['official/deepseek-flash', 'official/claude-sonnet-4'],
          },
          models: {
            data: [
              { id: 'official/deepseek-flash', display_name: 'DeepSeek Flash' },
              { id: 'official/claude-sonnet-4', display_name: 'Claude Sonnet 4' },
            ],
          },
          pendingRequests: [],
        }
      } else if (cmd === 'switch_apps_status') {
        payload = {
          apps: appInventory.map(a => ({ ...a, binding: { ...(a.binding || {}) } })),
          router: { running: true, port: 18799 },
        }
      } else if (cmd === 'switch_app_apply') {
        applyCalls.push(body)
        if (body.appId === 'codex' && failCodex) {
          return {
            ok: false,
            status: 500,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({ error: 'config.toml permission denied' }),
            text: async () => JSON.stringify({ error: 'config.toml permission denied' }),
          }
        }
        const target = appInventory.find(a => a.id === body.appId)
        if (target) {
          target.liveMode = 'router'
          target.binding = {
            activeProviderId: body.providerId,
            activeModelId: body.modelId,
          }
        }
        payload = { ok: true }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      }
    }

    const batchMod = await vite.ssrLoadModule('/src/components/platform-switch-batch-card.js')
    const accountLib = await vite.ssrLoadModule('/src/lib/platform-account.js')

    // 1. 纯函数校验
    const extracted = batchMod.extractOfficialModels({
      member: { eligible_model_ids: ['official/a', 'official/b'] },
      models: { data: [{ id: 'official/b', display_name: 'Model B' }, { id: 'official/c', display_name: 'Model C' }] },
    })
    assert.deepEqual(extracted.map(m => m.id), ['official/a', 'official/b', 'official/c'])
    assert.equal(extracted[1].displayName, 'Model B')

    assert.equal(batchMod.classifyBatchAppStatus(appInventory[0]).kind, 'official')
    assert.equal(batchMod.classifyBatchAppStatus(appInventory[1]).kind, 'third-party')
    assert.equal(batchMod.classifyBatchAppStatus(appInventory[1]).detail, 'api.openai.com/v1')
    assert.equal(batchMod.classifyBatchAppStatus(appInventory[2]).kind, 'unbound')
    assert.equal(batchMod.classifyBatchAppStatus(appInventory[3]).kind, 'uninstalled')

    // 2. 挂载并验证 bound 状态自动加载 & 过滤掉非 provider 工具（Claude Desktop）
    await accountLib.initPlatformAccount()
    const card = batchMod.createPlatformSwitchBatchCard()
    await new Promise(r => setTimeout(r, 40))

    assert.equal(card.element.hidden, false)
    assert.match(card.element.innerHTML, /id="batch-official-model"/)
    assert.match(card.element.innerHTML, /Claude Code/)
    assert.match(card.element.innerHTML, /Codex CLI/)
    assert.match(card.element.innerHTML, /Gemini CLI/)
    assert.doesNotMatch(card.element.innerHTML, /Claude Desktop/)
    // 默认未安装工具收起
    assert.doesNotMatch(card.element.innerHTML, /data-batch-app-row="aider"/)
    // 默认勾选未接入的 2 款（Codex CLI + Gemini CLI）
    assert.match(card.element.innerHTML, /一键批量接入所选工具 \(2\)/)

    // 3. 点击批量接入：Gemini 成功、Codex 失败，均被准确汇报，绝不静默吞错
    card.element.dispatch('click', {
      target: {
        closest: sel => (sel === '[data-batch-action]' ? { dataset: { batchAction: 'apply-selected' } } : null),
      },
    })
    await new Promise(r => setTimeout(r, 80))

    assert.equal(applyCalls.length, 2)
    assert.deepEqual(applyCalls[0], {
      appId: 'codex',
      routeMode: 'router',
      providerId: 'clawpanel-official',
      modelId: 'official/deepseek-flash',
      officialFallback: false,
    })
    assert.equal(applyCalls[1].appId, 'gemini-cli')
    assert.match(card.element.innerHTML, /成功 1 款，失败 1 款/)
    assert.match(card.element.innerHTML, /config\.toml permission denied/)

    // 4. 切换官方模型并执行「一键切换全部已接入工具的模型」
    failCodex = false
    card.element.dispatch('change', {
      target: {
        closest: sel => (sel === '[data-batch-model-select]' ? { value: 'official/claude-sonnet-4' } : null),
      },
    })
    card.element.dispatch('click', {
      target: {
        closest: sel => (sel === '[data-batch-action]' ? { dataset: { batchAction: 'sync-connected-model' } } : null),
      },
    })
    await new Promise(r => setTimeout(r, 80))

    const syncCalls = applyCalls.slice(2)
    assert.equal(syncCalls.length, 2)
    assert.deepEqual(syncCalls.map(c => c.appId), ['claude-code', 'gemini-cli'])
    assert.ok(syncCalls.every(c => c.modelId === 'official/claude-sonnet-4' && c.providerId === 'clawpanel-official'))
    assert.match(card.element.innerHTML, /已成功为 2 款工具切换官方模型/)

    card.destroy()
  } finally {
    await vite.close()
    dom.restore()
  }
})
