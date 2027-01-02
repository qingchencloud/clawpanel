import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createViteServer } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

// 轻量 DOM 替身：仅实现账户页与侧栏渲染、事件分发所需的最小接口，避免引入额外测试依赖。
class MockElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this._html = ''
    this._text = ''
    this.className = ''
    this.dataset = {}
    this.attributes = new Map()
    this.listeners = new Map()
    this.isConnected = true
    this.disabled = false
    this.hidden = false
    this.open = false
    this.style = {}
    this._selectors = new Map()
    this.classList = {
      set: new Set(),
      add: (...names) => names.forEach(n => this.classList.set.add(n)),
      remove: (...names) => names.forEach(n => this.classList.set.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (this.classList.set.has(name)) this.classList.set.delete(name)
          else this.classList.set.add(name)
        } else if (force) this.classList.set.add(name)
        else this.classList.set.delete(name)
      },
      contains: name => this.classList.set.has(name),
    }
  }
  set innerHTML(value) { this._html = String(value ?? '') }
  get innerHTML() { return this._html }
  set textContent(value) { this._text = String(value ?? '') }
  get textContent() { return this._text }
  setAttribute(key, value) { this.attributes.set(key, String(value)) }
  getAttribute(key) { return this.attributes.has(key) ? this.attributes.get(key) : null }
  removeAttribute(key) { this.attributes.delete(key) }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }
  removeEventListener(type, handler) {
    const list = this.listeners.get(type)
    if (list) this.listeners.set(type, list.filter(item => item !== handler))
  }
  async dispatch(type, event) {
    for (const handler of this.listeners.get(type) || []) await handler(event)
  }
  querySelector(selector) { return this._selectors.get(selector) || null }
  querySelectorAll() { return [] }
  appendChild(child) { child.parentNode = this; return child }
  replaceWith() {}
  remove() {}
  focus() {}
  contains(node) { return node === this }
  closest() { return null }
  matches() { return false }
  getBoundingClientRect() { return { width: 96, height: 28, right: 120, top: 20 } }
}

function createMockDom() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    CSS: globalThis.CSS,
    HTMLElement: globalThis.HTMLElement,
    location: globalThis.location,
  }
  const createStorage = () => {
    const map = new Map()
    return {
      getItem: key => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
      removeItem: key => map.delete(key),
      clear: () => map.clear(),
    }
  }
  const local = createStorage()
  const session = createStorage()
  const body = new MockElement('body')
  const html = new MockElement('html')
  html.lang = 'zh-CN'
  html.dataset.navLayout = 'left_rail'
  html.style.setProperty = () => {}
  html.style.getProperty = () => ''
  html.style.backgroundColor = ''
  const doc = {
    hidden: false,
    body,
    activeElement: body,
    documentElement: html,
    createElement: tag => new MockElement(tag),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const loc = {
    hash: '#/apps',
    hostname: '127.0.0.1',
    origin: 'http://127.0.0.1:1420',
    pathname: '/',
    href: 'http://127.0.0.1:1420/#/apps',
  }
  const win = {
    location: loc,
    localStorage: local,
    sessionStorage: session,
    document: doc,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }
  globalThis.CSS = { escape: value => String(value) }
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail }
  }
  globalThis.HTMLElement = MockElement
  globalThis.localStorage = local
  globalThis.sessionStorage = session
  globalThis.location = loc
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN', userAgent: 'node-test' }, configurable: true })
  globalThis.window = win
  globalThis.document = doc
  return {
    restore() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete globalThis[key]
        else if (key === 'navigator') Object.defineProperty(globalThis, 'navigator', { value, configurable: true })
        else globalThis[key] = value
      }
    },
  }
}

// 侧栏根节点：仅返回账户入口与其文案节点，供 updateSidebarAccount 校验增量更新。
function createSidebarElement() {
  const root = new MockElement('aside')
  const accountBtn = new MockElement('button')
  const titleEl = new MockElement('strong')
  const labelEl = new MockElement('small')
  accountBtn._selectors.set('.sidebar-platform-copy strong', titleEl)
  accountBtn._selectors.set('.sidebar-platform-copy small', labelEl)
  root._selectors.set('[data-platform-account]', accountBtn)
  return { root, accountBtn, titleEl, labelEl }
}

const dailyAllowance = (overrides = {}) => ({
  enabled: true,
  status: 'eligible',
  claimable: true,
  claim_enabled: true,
  binding_required: false,
  reset_mode: 'calendar_day',
  amount_micro_cny: '500000',
  streak_days: 2,
  total_claims: 1,
  valid_hours: 24,
  interval_hours: 24,
  expires_at: null,
  next_eligible_at: null,
  simulated: false,
  ...overrides,
})

const walletSummary = (available = '0') => ({ summary: { available_micro_cny: available, reserved_micro_cny: '0' } })

function baseSnapshot(overrides = {}) {
  return {
    epoch: 1,
    supported: true,
    phase: 'bound',
    member: {
      member_id: 'mem_test',
      email_masked: 'c***@qt.cool',
      plan_id: 'free',
      plan_display_name: '免费用户',
      eligible_model_ids: ['official/deepseek-flash'],
    },
    entitlements: { control_state: 'active', active_requests: 0, max_concurrent_requests: 2, remaining_daily_requests: 20 },
    trial: { status: 'not_eligible' },
    wallet: walletSummary('0'),
    grants: [],
    usage: { days: [] },
    models: { data: [] },
    pendingRequests: [],
    benefits: { status: 'unavailable' },
    dailyAllowance: dailyAllowance(),
    ...overrides,
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 25))

const state = { snapshot: null, claimResult: null, fetchCalls: [], deferRefresh: null, deferred: null }
let realFetch = null
let vite = null
let dom = null
let platformAccount = null
let accountPage = null
let sidebarMod = null

const jsonResponse = payload => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => payload,
  text: async () => JSON.stringify(payload),
})

before(async () => {
  realFetch = globalThis.fetch
  dom = createMockDom()
  vite = await createViteServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'silent',
  })
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    if (!href.startsWith('/__api/')) return realFetch(url, init)
    const cmd = href.slice('/__api/'.length).split('?')[0]
    const body = init?.body ? JSON.parse(init.body) : {}
    state.fetchCalls.push({ cmd, body })
    if (cmd === 'platform_claim_daily_allowance') {
      if (state.claimResult?.snapshot) state.snapshot = state.claimResult.snapshot
      return jsonResponse(state.claimResult || {})
    }
    // 测试可在领取前挂起一次 refresh 响应，用于验证在途旧刷新不会回滚已领取快照。
    if (cmd === 'platform_refresh' && state.deferRefresh) {
      const pending = state.deferRefresh
      state.deferRefresh = null
      state.deferred = pending
      return new Promise(resolve => {
        pending.resolve = payload => resolve(jsonResponse(payload))
      })
    }
    if (['platform_snapshot', 'platform_restore', 'platform_refresh', 'platform_login', 'platform_bind'].includes(cmd)) {
      return jsonResponse(state.snapshot)
    }
    return jsonResponse({})
  }
  await vite.ssrLoadModule('/src/lib/tauri-api.js')
  platformAccount = await vite.ssrLoadModule('/src/lib/platform-account.js')
  accountPage = await vite.ssrLoadModule('/src/pages/account.js')
  sidebarMod = await vite.ssrLoadModule('/src/components/sidebar.js')
})

after(async () => {
  if (vite) await vite.close()
  globalThis.fetch = realFetch
  dom?.restore()
})

test('dailyAllowancePresentation 归一化签到字段并回退安全默认值', () => {
  const normalized = platformAccount.dailyAllowancePresentation({
    enabled: true,
    status: 'eligible',
    claimable: true,
    claim_enabled: false,
    binding_required: true,
    reset_mode: 'calendar_day',
    amount_micro_cny: '1234500',
    streak_days: 3,
    total_claims: 7,
    valid_hours: 12,
    interval_hours: 6,
    expires_at: '2027-01-03T00:00:00Z',
    next_eligible_at: '2027-01-04T00:00:00Z',
    simulated: true,
  })
  assert.equal(normalized.enabled, true)
  assert.equal(normalized.status, 'eligible')
  assert.equal(normalized.claimable, true)
  assert.equal(normalized.claimEnabled, false)
  assert.equal(normalized.bindingRequired, true)
  assert.equal(normalized.resetMode, 'calendar_day')
  assert.equal(normalized.amount, '123.45')
  assert.equal(normalized.amountMicroCny, '1234500')
  assert.equal(normalized.streakDays, 3)
  assert.equal(normalized.totalClaims, 7)
  assert.equal(normalized.validHours, 12)
  assert.equal(normalized.intervalHours, 6)
  assert.equal(normalized.expiresAt, '2027-01-03T00:00:00Z')
  assert.equal(normalized.nextEligibleAt, '2027-01-04T00:00:00Z')
  assert.equal(normalized.simulated, true)

  const fallback = platformAccount.dailyAllowancePresentation({
    status: 'unexpected',
    reset_mode: 'weekly',
    amount_micro_cny: '',
    streak_days: -1,
    total_claims: 1.5,
    valid_hours: 0,
    interval_hours: -4,
  })
  assert.equal(fallback.enabled, false)
  assert.equal(fallback.status, 'unavailable')
  assert.equal(fallback.claimable, false)
  assert.equal(fallback.claimEnabled, true)
  assert.equal(fallback.bindingRequired, false)
  assert.equal(fallback.resetMode, 'rolling')
  assert.equal(fallback.amount, '—')
  assert.equal(fallback.amountMicroCny, '0')
  assert.equal(fallback.streakDays, 0)
  assert.equal(fallback.totalClaims, 0)
  assert.equal(fallback.validHours, 24)
  assert.equal(fallback.intervalHours, 24)
  assert.equal(fallback.expiresAt, null)
  assert.equal(fallback.nextEligibleAt, null)
  assert.equal(fallback.simulated, false)

  const empty = platformAccount.dailyAllowancePresentation(null)
  assert.equal(empty.status, 'unavailable')
  assert.equal(empty.amountMicroCny, '0')
})

test('claimDailyAllowance 使用返回快照同步更新余额、额度与全部监听器', async () => {
  state.snapshot = baseSnapshot({
    epoch: 1,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'eligible', claimable: true }),
  })
  await platformAccount.initPlatformAccount()
  const updates = []
  const off = platformAccount.onPlatformAccountChange(snapshot => updates.push(snapshot))
  const issuedSnapshot = baseSnapshot({
    epoch: 1,
    wallet: walletSummary('500000'),
    grants: [{ source: 'daily_allowance', available_micro_cny: '500000', expires_at: '2027-01-03T00:00:00Z' }],
    dailyAllowance: dailyAllowance({ status: 'issued', claimable: false, expires_at: '2027-01-03T00:00:00Z', next_eligible_at: '2027-01-04T00:00:00Z' }),
  })
  state.claimResult = { amountMicroCny: '500000', snapshot: issuedSnapshot, simulated: false }
  const result = await platformAccount.claimDailyAllowance()
  off()
  assert.equal(result.amountMicroCny, '500000')
  const current = platformAccount.getPlatformAccount()
  assert.equal(current.dailyAllowance.status, 'issued')
  assert.equal(current.wallet.summary.available_micro_cny, '500000')
  assert.deepEqual(current.grants.map(grant => grant.source), ['daily_allowance'])
  assert.equal(updates.length, 1)
  assert.equal(updates[0].dailyAllowance.status, 'issued')
  assert.equal(state.fetchCalls.at(-1).cmd, 'platform_claim_daily_allowance')
})

test('platformErrorText 在 402 余额不足但今日可签到时引导签到', async () => {
  state.snapshot = baseSnapshot({ epoch: 2, dailyAllowance: dailyAllowance({ claimable: true, amount_micro_cny: '500000' }) })
  await platformAccount.refreshPlatformAccount({ force: true })
  const guided = platformAccount.platformErrorText('insufficient_credit')
  assert.ok(guided.includes('50'), `应带出今日签到可领额度: ${guided}`)
  assert.ok(guided.includes('签到'), `应引导用户去签到: ${guided}`)
  assert.ok(guided.includes('自有 Key'), `应保留自有 Key 备选: ${guided}`)
  assert.notEqual(guided, '此模型暂无有效可用额度。')

  state.snapshot = baseSnapshot({ epoch: 3, dailyAllowance: dailyAllowance({ status: 'issued', claimable: false }) })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.equal(platformAccount.platformErrorText('insufficient_credit'), '此模型暂无有效可用额度。')

  for (const [code, needle] of [
    ['device_binding_required', '连接此客户端'],
    ['daily_allowance_already_claimed', '已领取'],
    ['daily_allowance_unavailable', '每日签到暂不可用'],
    ['daily_allowance_claim_disabled', '暂未开放'],
  ]) {
    const message = platformAccount.platformErrorText(code)
    assert.ok(message.includes(needle), `${code} 应命中专用文案: ${message}`)
    assert.ok(!message.includes(code), `${code} 不应回退为未知错误拼接: ${message}`)
  }
  assert.ok(platformAccount.platformErrorText('platform_daily_allowance_already_claimed').includes('已领取'))
})

test('account.js 每日签到卡片：CTA、领取后更新及绑定/已领/等待状态', async () => {
  state.snapshot = baseSnapshot({
    epoch: 10,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'eligible', claimable: true, amount_micro_cny: '500000', streak_days: 2 }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  window.location.hash = '#/account'
  const page = accountPage.render()
  await flush()
  const checkinHtml = () => (page.innerHTML.match(/<section class="card platform-checkin-card"[\s\S]*?<\/section>/) || [''])[0]

  assert.match(page.innerHTML, /data-platform-checkin/)
  assert.match(page.innerHTML, /data-checkin-status="eligible"/)
  assert.match(page.innerHTML, /data-platform-action="claim-daily"/)
  assert.match(page.innerHTML, /签到领取 50 积分/)
  assert.match(page.innerHTML, /已连续签到 2 天/)
  assert.match(page.innerHTML, /按自然日重置，签到积分有效 24 小时。/)
  assert.ok(!page.innerHTML.includes('data-platform-zero-balance-hint'), '今日可签到时不再重复提示余额为 0')

  const issuedSnapshot = baseSnapshot({
    epoch: 11,
    wallet: walletSummary('500000'),
    grants: [{ source: 'daily_allowance', available_micro_cny: '500000', expires_at: '2027-01-03T00:00:00Z' }],
    dailyAllowance: dailyAllowance({ status: 'issued', claimable: false, expires_at: '2027-01-03T00:00:00Z', next_eligible_at: '2027-01-04T00:00:00Z', streak_days: 2 }),
  })
  state.claimResult = { amountMicroCny: '500000', snapshot: issuedSnapshot }
  const fetchBefore = state.fetchCalls.length
  await page.dispatch('click', {
    target: {
      closest: selector => (selector === '[data-platform-action]' ? { dataset: { platformAction: 'claim-daily' } } : null),
    },
  })
  const claimCalls = state.fetchCalls.slice(fetchBefore).filter(call => call.cmd === 'platform_claim_daily_allowance')
  assert.equal(claimCalls.length, 1, '点击签到按钮必须调用平台签到命令')
  assert.match(page.innerHTML, /data-checkin-status="issued"/)
  assert.match(page.innerHTML, /今日已签到/)
  assert.match(page.innerHTML, /已领取 50 积分。/)
  assert.match(page.innerHTML, /data-platform-balance>50<small>积分/)
  assert.ok(!page.innerHTML.includes('data-platform-action="claim-daily"'), '领取后不再显示可领按钮')
  const issuedCard = checkinHtml()
  assert.ok(issuedCard.includes('下次可签到'))
  assert.ok(issuedCard.includes('到期时间'))
  assert.ok(issuedCard.includes('data-platform-open-assistant'))
  assert.ok(issuedCard.includes('data-platform-open-apps'))

  state.snapshot = baseSnapshot({
    epoch: 12,
    phase: 'logged_in',
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'eligible', claimable: false, binding_required: true, streak_days: 0 }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.match(page.innerHTML, /data-checkin-status="eligible"/)
  const bindingCard = checkinHtml()
  assert.ok(bindingCard.includes('连接此客户端后即可签到领取。'))
  assert.ok(bindingCard.includes('data-platform-action="bind"'))
  assert.ok(!bindingCard.includes('data-platform-action="claim-daily"'))
  assert.ok(page.innerHTML.includes('data-platform-zero-balance-hint'))
  assert.ok(page.innerHTML.includes('可用积分为 0'))

  state.snapshot = baseSnapshot({
    epoch: 13,
    wallet: walletSummary('500000'),
    grants: [{ source: 'daily_allowance', available_micro_cny: '500000', expires_at: '2027-01-03T00:00:00Z' }],
    dailyAllowance: dailyAllowance({ status: 'issued', claimable: false, expires_at: '2027-01-03T00:00:00Z', next_eligible_at: '2027-01-04T00:00:00Z' }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  const issuedCardAgain = checkinHtml()
  assert.ok(issuedCardAgain.includes('今日已签到'))
  assert.ok(issuedCardAgain.includes('is-ok'))
  assert.ok(issuedCardAgain.includes('下次可签到'))
  assert.ok(!issuedCardAgain.includes('到期时间: —'))

  state.snapshot = baseSnapshot({
    epoch: 14,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'waiting', claimable: false, next_eligible_at: '2027-01-04T00:00:00Z', streak_days: 0 }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  const waitingCard = checkinHtml()
  assert.ok(waitingCard.includes('等待下次签到'))
  assert.ok(waitingCard.includes('下次可签到'))
  assert.ok(!waitingCard.includes('data-platform-action="claim-daily"'))
  assert.ok(page.innerHTML.includes('data-platform-zero-balance-hint'))

  state.snapshot = baseSnapshot({
    epoch: 15,
    dailyAllowance: dailyAllowance({ status: 'unavailable', claimable: false, streak_days: 0 }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.ok(checkinHtml().includes('当前暂不可签到'))

  state.snapshot = baseSnapshot({
    epoch: 16,
    dailyAllowance: dailyAllowance({ enabled: false, status: 'unavailable', claimable: false }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.ok(!page.innerHTML.includes('data-platform-checkin'), '签到未启用时不渲染卡片')

  accountPage.cleanup()
})

test('sidebar.js 余额为 0 且可签到时提示可领并随快照切换 has-checkin', async () => {
  window.location.hash = '#/apps'
  state.snapshot = baseSnapshot({
    epoch: 20,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'eligible', claimable: true, amount_micro_cny: '500000' }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  const sidebar = createSidebarElement()
  sidebarMod.renderSidebar(sidebar.root)
  await flush()

  assert.match(sidebar.root.innerHTML, /has-checkin/)
  assert.match(sidebar.root.innerHTML, /is-bound/)
  assert.ok(sidebar.root.innerHTML.includes('签到可领 50 积分'))
  assert.equal(sidebar.accountBtn.classList.contains('has-checkin'), true)
  assert.equal(sidebar.accountBtn.classList.contains('is-bound'), true)
  assert.equal(sidebar.titleEl.textContent, 'c***@qt.cool')
  assert.equal(sidebar.labelEl.textContent, '签到可领 50 积分')

  state.snapshot = baseSnapshot({
    epoch: 21,
    wallet: walletSummary('500000'),
    dailyAllowance: dailyAllowance({ status: 'issued', claimable: false }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.equal(sidebar.accountBtn.classList.contains('has-checkin'), false, '领取后侧栏应移除可领高亮')
  assert.equal(sidebar.labelEl.textContent, '余额 50 积分')

  state.snapshot = baseSnapshot({
    epoch: 22,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'eligible', claimable: true, amount_micro_cny: '500000' }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.equal(sidebar.accountBtn.classList.contains('has-checkin'), true, '再次可领时应恢复高亮')
  assert.equal(sidebar.labelEl.textContent, '签到可领 50 积分')

  state.snapshot = baseSnapshot({
    epoch: 23,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'waiting', claimable: false }),
  })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.equal(sidebar.accountBtn.classList.contains('has-checkin'), false, '不可领取时不得显示签到高亮')
  assert.equal(sidebar.labelEl.textContent, '余额 0 积分')
})

test('claimDailyAllowance 不被领取前在途旧刷新回滚，并将数组 dailyAllowance 归一化为 null', async () => {
  const preClaim = baseSnapshot({
    epoch: 30,
    wallet: walletSummary('0'),
    dailyAllowance: dailyAllowance({ status: 'eligible', claimable: true, amount_micro_cny: '500000' }),
  })
  state.snapshot = preClaim
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.equal(platformAccount.getPlatformAccount().wallet.summary.available_micro_cny, '0')

  // 领取前后的快照必须使用同一 epoch，否则旧刷新会被 epoch 守卫直接丢弃，无法暴露 mutation 竞态。
  const issued = baseSnapshot({
    epoch: 30,
    wallet: walletSummary('500000'),
    grants: [{ source: 'daily_allowance', available_micro_cny: '500000', expires_at: '2027-01-03T00:00:00Z' }],
    dailyAllowance: dailyAllowance({ status: 'issued', claimable: false, expires_at: '2027-01-03T00:00:00Z', next_eligible_at: '2027-01-04T00:00:00Z' }),
  })
  state.claimResult = { amountMicroCny: '500000', snapshot: issued, simulated: false }

  const updates = []
  const off = platformAccount.onPlatformAccountChange(snapshot => updates.push(snapshot))
  state.deferRefresh = { payload: preClaim }
  const staleRefresh = platformAccount.refreshPlatformAccount({ force: true })
  await flush()
  assert.ok(state.deferred?.resolve, '领取前的 refresh 应处于在途挂起状态')

  const result = await platformAccount.claimDailyAllowance()
  assert.equal(result.amountMicroCny, '500000')
  assert.equal(platformAccount.getPlatformAccount().dailyAllowance.status, 'issued')
  assert.equal(platformAccount.getPlatformAccount().wallet.summary.available_micro_cny, '500000')

  // 旧刷新此刻才返回领取前的 eligible/0 快照，必须被 mutation 守卫丢弃。
  state.deferred.resolve(preClaim)
  state.deferred = null
  await staleRefresh
  off()

  const current = platformAccount.getPlatformAccount()
  assert.equal(current.dailyAllowance.status, 'issued', '在途旧刷新不得把签到状态回滚为 eligible')
  assert.equal(current.wallet.summary.available_micro_cny, '500000', '在途旧刷新不得把余额回滚为 0')
  assert.equal(updates.length, 1, '只应收到领取快照一次更新')
  assert.equal(updates.at(-1).dailyAllowance.status, 'issued')

  // 异常数组形态的 dailyAllowance 不得被当作可领取对象保留。
  state.snapshot = baseSnapshot({ epoch: 31, dailyAllowance: [{ enabled: true, claimable: true }] })
  await platformAccount.refreshPlatformAccount({ force: true })
  assert.equal(platformAccount.getPlatformAccount().dailyAllowance, null, '数组形态的 dailyAllowance 应归一化为 null')
})
