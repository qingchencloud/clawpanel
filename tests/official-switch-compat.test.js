/**
 * 官方通道 Switch/Web 兼容回归测试
 * 覆盖：sanitizeOfficialChatBody 归一化规则、LocalRouter 官方直连严格上游契约、OpenClaw 官方通道应用计划与模型白名单同步。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { createPlatformWebRuntime, sanitizeOfficialChatBody } from '../scripts/platform-web.js'
import { openSwitchStore } from '../scripts/switch/db.js'
import { LocalRouter } from '../scripts/switch/router.js'
import { applyAppPlan, planAppApply } from '../scripts/switch/adapters.js'

const OFFICIAL_MODELS = [
  { id: 'official/deepseek-flash', object: 'model', display_name: 'DeepSeek Flash', context_tokens: 128000, max_output_tokens: 2048, capabilities: { tool_calls: true } },
  { id: 'official/claude-sonnet-4', object: 'model', display_name: 'Claude Sonnet 4', context_tokens: 200000, max_output_tokens: 8192, capabilities: { tool_calls: false } },
]

// 严格上游契约白名单：明确排除 max_completion_tokens（归一化后必须改写为 max_tokens）
const STRICT_TOP_LEVEL_KEYS = new Set([
  'model', 'messages', 'stream', 'stream_options', 'max_tokens', 'temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'n', 'parallel_tool_calls',
])
const STRICT_MESSAGE_DISALLOWED_KEYS = [
  'cache_control', 'reasoning_content', 'reasoning', 'timestamp', '__openclaw', 'annotations', 'refusal', 'provider_specific_fields',
]

/** 按 claw.qt.cool 严格契约列出违规项；任何一项非空即由 mock 上游返回 400 invalid_request */
function strictOfficialViolations(body) {
  const violations = []
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ['body_not_object']
  for (const key of Object.keys(body)) {
    if (key === 'max_completion_tokens') { violations.push('max_completion_tokens'); continue }
    if (!STRICT_TOP_LEVEL_KEYS.has(key)) violations.push(`disallowed_key:${key}`)
  }
  if (typeof body.model !== 'string' || !body.model) violations.push('model_invalid')
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    violations.push('messages_invalid')
  } else {
    let leadingSystems = 0
    let reachedNonSystem = false
    for (const msg of body.messages) {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { violations.push('message_not_object'); continue }
      for (const key of STRICT_MESSAGE_DISALLOWED_KEYS) {
        if (Object.hasOwn(msg, key)) violations.push(`message_disallowed_key:${key}`)
      }
      if (!['system', 'user', 'assistant', 'tool'].includes(msg.role)) violations.push(`message_role:${msg.role}`)
      if (msg.role === 'system' && !reachedNonSystem) leadingSystems += 1
      else reachedNonSystem = true
      if (Array.isArray(msg.content)) violations.push('message_content_array')
      else if (msg.content === null) {
        if (!(msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)) violations.push('message_content_null')
      } else if (typeof msg.content !== 'string') {
        violations.push('message_content_invalid')
      }
      if (msg.tool_calls !== undefined && (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0)) {
        violations.push('message_tool_calls_empty')
      }
    }
    if (leadingSystems > 1) violations.push('leading_system_not_merged')
  }
  if (body.n !== undefined && body.n !== 1) violations.push('n_invalid')
  if (body.stream !== undefined && typeof body.stream !== 'boolean') violations.push('stream_invalid')
  if (body.stream_options !== undefined) {
    if (body.stream !== true) violations.push('stream_options_without_stream')
    else if (!body.stream_options || typeof body.stream_options !== 'object' || Array.isArray(body.stream_options)) violations.push('stream_options_invalid')
    else {
      for (const key of Object.keys(body.stream_options)) {
        if (key !== 'include_usage') violations.push(`stream_options_key:${key}`)
      }
      if (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== 'boolean') {
        violations.push('stream_options_include_usage_invalid')
      }
    }
  }
  if (body.max_tokens !== undefined) {
    if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1) violations.push('max_tokens_invalid')
    else if (body.max_tokens > 2048) violations.push(`max_tokens_over_2048:${body.max_tokens}`)
  }
  if (body.parallel_tool_calls !== undefined) {
    if (body.parallel_tool_calls !== false) violations.push('parallel_tool_calls_true')
    if (!Array.isArray(body.tools) || body.tools.length === 0) violations.push('parallel_tool_calls_without_tools')
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) violations.push('tools_empty')
    else {
      if (body.tools.length > 32) violations.push(`tools_over_32:${body.tools.length}`)
      for (const tool of body.tools) {
        if (!tool || typeof tool !== 'object' || Array.isArray(tool)) { violations.push('tool_invalid'); continue }
        if (Object.hasOwn(tool, 'cache_control')) violations.push('tool_cache_control')
        if (tool.function && typeof tool.function === 'object' && Object.hasOwn(tool.function, 'cache_control')) violations.push('tool_function_cache_control')
      }
    }
  }
  if (body.tool_choice !== undefined) {
    const name = body.tool_choice?.function?.name
    if (!Array.isArray(body.tools) || !body.tools.length) violations.push('tool_choice_without_tools')
    else if (typeof name !== 'string' || !body.tools.some(t => t?.function?.name === name)) violations.push('tool_choice_unknown')
  }
  return violations
}

/** 启动严格模拟官方平台/模型网关：同时承担 OneConnect 登录、DPoP 校验、模型目录与严格对话契约 */
async function startStrictOfficialMockServer() {
  const nonces = new Set(['nonce-init-1'])
  const connections = new Map()
  const authCodes = new Map()
  const accessTokens = new Map()
  const modelTokens = new Map()
  const chatBodies = []
  const strictRejections = []
  const stats = { modelsFetchCount: 0, modelSessionsCount: 0 }
  let seq = 0
  let chatFailure = null

  const nextNonce = () => {
    const n = `nonce-${++seq}-${crypto.randomBytes(6).toString('hex')}`
    nonces.add(n)
    return n
  }

  // 与既有官方通道测试一致的 DPoP ES256 校验模式
  const verifyDpop = (req, expectedUrl, { expectedToken = null, requireNonce = false } = {}) => {
    const raw = req.headers.dpop
    assert.ok(typeof raw === 'string' && raw.split('.').length === 3, 'missing valid DPoP header')
    const [hB64, pB64, sB64] = raw.split('.')
    const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'))
    const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'))
    const sig = Buffer.from(sB64, 'base64url')
    assert.equal(header.typ, 'dpop+jwt')
    assert.equal(header.alg, 'ES256')
    assert.ok(header.jwk && header.jwk.kty === 'EC' && header.jwk.crv === 'P-256')
    const pubKey = crypto.createPublicKey({ key: header.jwk, format: 'jwk' })
    const ok = crypto.verify('sha256', Buffer.from(`${hB64}.${pB64}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, sig)
    assert.equal(ok, true, 'DPoP ES256 signature must verify')
    assert.equal(payload.htm, req.method)
    assert.equal(payload.htu, expectedUrl)
    if (expectedToken) {
      const ath = crypto.createHash('sha256').update(expectedToken).digest('base64url')
      assert.equal(payload.ath, ath, 'DPoP ath must match token')
    }
    const thumb = crypto.createHash('sha256').update(JSON.stringify({
      crv: header.jwk.crv, kty: header.jwk.kty, x: header.jwk.x, y: header.jwk.y,
    })).digest('base64url')
    if (requireNonce && (!payload.nonce || !nonces.has(payload.nonce))) {
      return { needNonce: true, thumb, payload, header }
    }
    return { needNonce: false, thumb, payload, header }
  }

  const srv = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const url = new URL(req.url, origin)
    const htuUrl = `${origin}${url.pathname}`
    const sendJson = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(data))
    }

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      sendJson(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        dpop_signing_alg_values_supported: ['ES256'],
        authorization_response_iss_parameter_supported: true,
        x_clawpanel_desktop_connect_v1: true,
        x_clawpanel_desktop_connection_endpoint: `${origin}/api/v1/desktop-connections`,
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/desktop-connections') {
      const dpop = verifyDpop(req, htuUrl, { requireNonce: true })
      if (dpop.needNonce) {
        sendJson(400, { error: 'use_dpop_nonce' }, { 'dpop-nonce': nextNonce(), 'cache-control': 'no-store' })
        return
      }
      const reqJson = JSON.parse(rawBody)
      const connId = `connect_${crypto.randomBytes(12).toString('hex')}`
      const expiresAt = new Date(Date.now() + 180_000).toISOString()
      connections.set(connId, {
        connId, expiresAt, redirectUri: reqJson.redirect_uri, state: reqJson.state,
        codeChallenge: reqJson.code_challenge, thumb: dpop.thumb, status: 'pending', scope: reqJson.scope,
      })
      sendJson(201, {
        connection_id: connId, status: 'pending', expires_at: expiresAt, poll_interval_seconds: 5,
        browser_authorization_uri: `${origin}/oauth/connect?connection_id=${connId}`,
      }, { 'cache-control': 'no-store' })
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/v1/desktop-connections/')) {
      const id = url.pathname.split('/').pop()
      const conn = connections.get(id)
      if (!conn) { sendJson(404, { error: 'connection_not_found' }, { 'cache-control': 'no-store' }); return }
      sendJson(200, { connection_id: conn.connId, status: conn.status, expires_at: conn.expiresAt }, { 'cache-control': 'no-store' })
      return
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/v1/desktop-connections/')) {
      const id = url.pathname.split('/').pop()
      const conn = connections.get(id)
      if (conn) conn.status = 'cancelled'
      sendJson(200, { cancelled: true }, { 'cache-control': 'no-store' })
      return
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const dpop = verifyDpop(req, htuUrl, { requireNonce: false })
      const params = new URLSearchParams(rawBody)
      if (params.get('grant_type') === 'authorization_code') {
        const code = params.get('code')
        const entry = authCodes.get(code)
        assert.ok(entry, 'unknown authorization code')
        const expectedChallenge = crypto.createHash('sha256').update(params.get('code_verifier') || '').digest('base64url')
        assert.equal(expectedChallenge, entry.codeChallenge, 'PKCE code_verifier mismatch')
        assert.equal(dpop.thumb, entry.thumb, 'DPoP key mismatch')
        authCodes.delete(code)
        const sid = `sess_${crypto.randomBytes(8).toString('hex')}`
        const access = `at_${crypto.randomBytes(12).toString('hex')}`
        const refresh = `rt_${crypto.randomBytes(12).toString('hex')}`
        const rec = { access, refresh, sessionId: sid, deviceId: entry.deviceId ?? null, scope: entry.scope, thumb: dpop.thumb }
        accessTokens.set(access, rec)
        sendJson(200, {
          token_type: 'DPoP', audience: 'clawpanel-platform', expires_in: 300, device_id: rec.deviceId,
          access_token: access, refresh_token: refresh,
          refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(), scope: rec.scope, session_id: sid,
        }, { 'cache-control': 'no-store', pragma: 'no-cache' })
        return
      }
      sendJson(400, { error: 'unsupported_grant_type' })
      return
    }

    const requireAuth = () => {
      const auth = String(req.headers.authorization || '')
      assert.ok(auth.startsWith('DPoP '), 'expected DPoP Authorization header')
      const token = auth.slice(5).trim()
      const session = accessTokens.get(token)
      assert.ok(session, 'unknown access token')
      const dpop = verifyDpop(req, htuUrl, { expectedToken: token, requireNonce: false })
      assert.equal(dpop.thumb, session.thumb)
      return { session, dpop }
    }
    const eligibleModelIds = OFFICIAL_MODELS.map(m => m.id)

    if (req.method === 'GET' && url.pathname === '/api/v1/member/me') {
      const { session } = requireAuth()
      sendJson(200, {
        member_id: 'mem_strict_tester_01', status: 'active', email_verified: true, email_masked: 's***@example.com',
        binding_required: !session.deviceId, device_id: session.deviceId,
        granted_scopes: session.scope.split(/\s+/), server_time: new Date().toISOString(),
        eligible_model_ids: eligibleModelIds, plan_id: 'pro', plan_display_name: 'Pro Member', plan_revision_id: 'rev_1',
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/entitlements') {
      requireAuth()
      sendJson(200, {
        plan_id: 'pro', plan_display_name: 'Pro Member', plan_revision_id: 'rev_1', entitlement_version: 2,
        effective_at: new Date().toISOString(), server_time: new Date().toISOString(),
        allowed_model_ids: eligibleModelIds, max_concurrent_requests: 5, active_requests: 0, rate_limit_rpm: 60,
        max_output_tokens: 8192, daily_request_limit: 500, remaining_daily_requests: 499, control_state: 'active',
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/registration-trial') {
      requireAuth()
      sendJson(200, { status: 'issued', amount_micro_cny: '100000', expires_at: new Date(Date.now() + 86400_000).toISOString() })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/wallet') {
      requireAuth()
      sendJson(200, {
        currency: 'CNY', units_per_cny: 1000000, credits_per_cny: 100,
        summary: { available_micro_cny: '250000', reserved_micro_cny: '0' }, as_of: new Date().toISOString(), simulated: false,
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/wallet/grants') {
      requireAuth()
      sendJson(200, { items: [], next_cursor: null, first_page_only: true })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/usage') {
      requireAuth()
      sendJson(200, { from_date: '2026-12-25', to_date: '2027-01-02', timezone: 'UTC', as_of: new Date().toISOString(), days: [] })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/platform/status') {
      requireAuth()
      sendJson(200, { fixture_mode: false, real_upstream_enabled: true, referral_rewards_enabled: true })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/campaigns/current') {
      requireAuth()
      sendJson(200, { campaign: null })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/referrals') {
      requireAuth()
      sendJson(200, {
        invite_code: 'REF123', invite_url: `${origin}/i/REF123`, reward_delivery_enabled: true, simulation: false,
        participation: { qualification_status: 'qualified' },
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/invitation-copy') {
      requireAuth()
      sendJson(200, { title_zh: '邀请有礼', title_en: 'Invite Friends' })
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const auth = String(req.headers.authorization || '')
      assert.ok(auth.startsWith('DPoP '))
      const token = auth.slice(5).trim()
      const sess = modelTokens.get(token) || accessTokens.get(token)
      assert.ok(sess, 'unknown token for /v1/models')
      const dpop = verifyDpop(req, htuUrl, { expectedToken: token, requireNonce: false })
      assert.equal(dpop.thumb, sess.thumb)
      stats.modelsFetchCount += 1
      sendJson(200, { data: OFFICIAL_MODELS })
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/model-sessions') {
      const { session } = requireAuth()
      const reqBody = JSON.parse(rawBody)
      const requested = Array.isArray(reqBody.requested_model_ids) ? reqBody.requested_model_ids : []
      const allowed = requested.length ? requested.filter(id => eligibleModelIds.includes(id)) : eligibleModelIds
      assert.ok(allowed.length > 0, 'model session must allow at least one model')
      const mToken = `ms_${crypto.randomBytes(12).toString('hex')}`
      modelTokens.set(mToken, { thumb: session.thumb, models: allowed })
      stats.modelSessionsCount += 1
      sendJson(200, {
        token_type: 'DPoP', audience: 'clawpanel-model-gateway', expires_in: 300, gateway_base_url: origin,
        device_id: session.deviceId, allowed_model_ids: allowed, access_token: mToken,
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const auth = String(req.headers.authorization || '')
      assert.ok(auth.startsWith('DPoP '))
      const token = auth.slice(5).trim()
      const mSess = modelTokens.get(token)
      assert.ok(mSess, 'unknown model session token')
      const dpop = verifyDpop(req, htuUrl, { expectedToken: token, requireNonce: true })
      if (dpop.needNonce) {
        sendJson(401, { error: 'use_dpop_nonce' }, { 'dpop-nonce': nextNonce() })
        return
      }
      assert.equal(dpop.thumb, mSess.thumb)
      const body = JSON.parse(rawBody)
      const violations = strictOfficialViolations(body)
      if (violations.length) {
        strictRejections.push({ violations, body })
        sendJson(400, { error: { code: 'invalid_request', message: 'invalid_request', type: 'official_model_error' } })
        return
      }
      if (chatFailure) {
        const failure = chatFailure
        chatFailure = null
        sendJson(failure.status, failure.body)
        return
      }
      chatBodies.push(body)
      sendJson(200, {
        id: 'chatcmpl_strict_ok', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'strict upstream ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
      })
      return
    }

    sendJson(404, { error: 'not_found', path: url.pathname })
  })

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${srv.address().port}`

  const approveOneConnect = async (connId, { lang = 'zh-CN', deviceId = 'dev_strict_01' } = {}) => {
    const conn = connections.get(connId)
    assert.ok(conn, `missing connection ${connId}`)
    conn.status = 'approved'
    const code = `code_${crypto.randomBytes(10).toString('hex')}`
    authCodes.set(code, { codeChallenge: conn.codeChallenge, thumb: conn.thumb, scope: conn.scope, deviceId })
    const cbUrl = new URL(conn.redirectUri)
    cbUrl.searchParams.set('code', code)
    cbUrl.searchParams.set('state', conn.state)
    cbUrl.searchParams.set('iss', origin)
    const resp = await fetch(cbUrl.toString(), { headers: { Origin: origin, 'Accept-Language': lang } })
    return { status: resp.status, headers: resp.headers, html: await resp.text() }
  }

  return {
    origin,
    stats,
    chatBodies,
    strictRejections,
    setNextChatFailure: failure => { chatFailure = failure },
    approveOneConnect,
    close: () => new Promise(resolve => {
      srv.closeAllConnections?.()
      srv.close(resolve)
    }),
  }
}

async function waitForPhase(fn, targetPhase, timeoutMs = 4000) {
  const predicate = typeof targetPhase === 'function' ? targetPhase : (snap => snap?.phase === targetPhase)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = fn()
    if (predicate(snap)) return snap
    await new Promise(r => setTimeout(r, 25))
  }
  return fn()
}

test('官方通道端到端：OpenClaw 请求经 LocalRouter 与 sanitize 后严格上游仅收到合规载荷，400/402 原样透传并落库', async () => {
  const mock = await startStrictOfficialMockServer()
  const openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-official-compat-e2e-'))
  fs.mkdirSync(path.join(openclawDir, 'clawpanel'), { recursive: true })
  const store = await openSwitchStore(openclawDir)
  const loginRuntime = createPlatformWebRuntime({
    getOpenclawDir: () => openclawDir,
    origin: mock.origin,
    vaultSecret: 'test-vault-secret',
  })
  let restoredRuntime = null
  let router = null
  try {
    const startSnap = await loginRuntime.dispatch('login', { deviceName: 'Strict E2E Tester', language: 'zh' })
    assert.equal(startSnap.phase, 'authorizing')
    assert.ok(startSnap.connection?.connection_id)
    const cb = await mock.approveOneConnect(startSnap.connection.connection_id, { lang: 'zh-CN' })
    assert.equal(cb.status, 200)
    const boundSnap = await waitForPhase(
      () => loginRuntime.snapshot(),
      snap => snap.phase === 'bound' && Boolean(snap.wallet?.summary?.available_micro_cny)
    )
    assert.equal(boundSnap.phase, 'bound')
    // 登录态已加密落盘；释放登录运行时后新建实例恢复，模拟服务重启后的冷启动（模型目录为空）
    loginRuntime.dispose()
    restoredRuntime = createPlatformWebRuntime({
      getOpenclawDir: () => openclawDir,
      origin: mock.origin,
      vaultSecret: 'test-vault-secret',
    })
    const restored = await restoredRuntime.restore()
    assert.equal(restored.phase, 'bound')
    assert.deepEqual(restored.models, { data: [] })
    store.upsertAppBinding({
      appId: 'openclaw',
      routeMode: 'router',
      activeProviderId: 'clawpanel-official',
      activeModelId: 'official/deepseek-flash',
      failoverEnabled: true,
      failoverChain: [],
      officialFallback: false,
    })
    mock.stats.modelsFetchCount = 0
    router = new LocalRouter(store, { platformWeb: restoredRuntime })
    const status = await router.start(0)
    const routerToken = store.getRouterSettings().token

    const fillerTools = Array.from({ length: 32 }, (_, i) => ({
      type: 'function',
      function: { name: `filler_${i}`, description: `填充工具 ${i}`, parameters: { type: 'object', properties: {} } },
    }))
    const cleanTool = (name, description) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties: {} } } })
    const rawTools = [
      ...fillerTools,
      { type: 'function', cache_control: { type: 'ephemeral' }, function: { name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } } },
      { type: 'function', function: { name: 'history_tool', description: '历史工具', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'chosen_tool', description: '被指定工具', parameters: { type: 'object', properties: {} } } },
    ]
    // 入选工具按原始顺序输出：保留前 29 个填充工具 + 历史引用工具 + tool_choice 指定工具
    const expectedTools = [
      ...fillerTools.slice(0, 29),
      cleanTool('read_file', '读取文件'),
      cleanTool('history_tool', '历史工具'),
      cleanTool('chosen_tool', '被指定工具'),
    ]

    const openClawPayload = {
      model: 'official/deepseek-flash',
      messages: [
        {
          role: 'system',
          content: '系统规则',
          cache_control: { type: 'ephemeral' },
          timestamp: 1700000000000,
          __openclaw: { sessionId: 'sess_1' },
        },
        {
          role: 'developer',
          content: '开发者规则',
          reasoning_content: '不应外泄',
          reasoning: '不应外泄',
          annotations: [],
          refusal: null,
          provider_specific_fields: { trace: 'x' },
          timestamp: 1700000000001,
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '第一段', cache_control: { type: 'ephemeral' } },
            { type: 'input_text', text: '第二段' },
          ],
          timestamp: 1700000000002,
        },
        {
          role: 'assistant',
          content: null,
          reasoning_content: '内部思考',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
            { id: 'call_2', type: 'function', function: { name: 'history_tool', arguments: '{}' } },
          ],
          timestamp: 1700000000003,
        },
        { role: 'tool', tool_call_id: 'call_1', content: '文件内容' },
        { role: 'assistant', content: '普通回答', tool_calls: [], timestamp: 1700000000004 },
      ],
      stream: false,
      stream_options: { include_usage: true },
      max_completion_tokens: 4096,
      store: false,
      prompt_cache_key: 'pcache_1',
      prompt_cache_retention: '24h',
      reasoning_effort: 'high',
      reasoning: { effort: 'high' },
      thinking: { type: 'enabled' },
      enable_thinking: true,
      chat_template_kwargs: { thinking: true },
      metadata: { source: 'openclaw' },
      user: 'user_1',
      tool_stream: true,
      service_tier: 'auto',
      n: null,
      temperature: 0.2,
      top_p: 0.9,
      tools: rawTools,
      tool_choice: { type: 'function', function: { name: 'chosen_tool' } },
      parallel_tool_calls: true,
    }

    const expectedUpstreamPayload = {
      model: 'official/deepseek-flash',
      messages: [
        { role: 'system', content: '系统规则\n\n开发者规则' },
        { role: 'user', content: '第一段第二段' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
            { id: 'call_2', type: 'function', function: { name: 'history_tool', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '文件内容' },
        { role: 'assistant', content: '普通回答' },
      ],
      stream: false,
      max_tokens: 2048,
      temperature: 0.2,
      top_p: 0.9,
      tools: expectedTools,
      tool_choice: { type: 'function', function: { name: 'chosen_tool' } },
    }

    const chatRes = await fetch(`${status.baseUrl}/app/openclaw/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${routerToken}` },
      body: JSON.stringify(openClawPayload),
    })
    assert.equal(chatRes.status, 200)
    const chatJson = await chatRes.json()
    assert.equal(chatJson.choices?.[0]?.message?.content, 'strict upstream ok')
    assert.ok(mock.stats.modelsFetchCount >= 1, '冷启动应自动拉取 /v1/models 缓存模型目录')
    assert.equal(mock.strictRejections.length, 0)
    assert.equal(mock.chatBodies.length, 1)
    assert.deepEqual(mock.chatBodies[0], expectedUpstreamPayload)

    // 目录声明 capabilities.tool_calls=false 时，工具与并行开关必须整体剥离
    const toolDisabledRes = await fetch(`${status.baseUrl}/app/openclaw/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${routerToken}` },
      body: JSON.stringify({
        model: 'official/claude-sonnet-4',
        messages: [{ role: 'user', content: '工具禁用测试' }],
        stream: false,
        tools: [{ type: 'function', function: { name: 'demo_tool', description: 'x', parameters: { type: 'object', properties: {} } } }],
        tool_choice: { type: 'function', function: { name: 'demo_tool' } },
        parallel_tool_calls: false,
        n: null,
        store: false,
      }),
    })
    assert.equal(toolDisabledRes.status, 200)
    assert.equal(mock.strictRejections.length, 0)
    assert.equal(mock.chatBodies.length, 2)
    assert.deepEqual(mock.chatBodies[1], {
      model: 'official/claude-sonnet-4',
      messages: [{ role: 'user', content: '工具禁用测试' }],
      stream: false,
    })

    // 上游 400 invalid_request 必须原样透传（不能因非 2xx 被替换为 503），并落库精确状态与错误码
    mock.setNextChatFailure({
      status: 400,
      body: { error: { code: 'invalid_request', message: 'invalid_request', type: 'official_model_error' } },
    })
    const badRes = await fetch(`${status.baseUrl}/app/openclaw/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${routerToken}` },
      body: JSON.stringify({ model: 'official/deepseek-flash', messages: [{ role: 'user', content: '触发 400' }], stream: false, store: false }),
    })
    assert.equal(badRes.status, 400)
    const badJson = await badRes.json()
    assert.equal(badJson.error?.code, 'invalid_request')
    let logs = store.queryTraffic({ appId: 'openclaw', limit: 10 }).items
    assert.equal(logs[0].statusCode, 400)
    assert.equal(logs[0].errorCode, 'http_400')
    assert.match(logs[0].errorSummary, /invalid_request/)

    // 上游 402 insufficient_credit 同样原样透传并落库，不能被折叠成 503
    mock.setNextChatFailure({
      status: 402,
      body: { error: { code: 'insufficient_credit', message: 'insufficient_credit', type: 'official_model_error' } },
    })
    const creditRes = await fetch(`${status.baseUrl}/app/openclaw/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${routerToken}` },
      body: JSON.stringify({ model: 'official/deepseek-flash', messages: [{ role: 'user', content: '触发 402' }], stream: false, store: false }),
    })
    assert.equal(creditRes.status, 402)
    const creditJson = await creditRes.json()
    assert.equal(creditJson.error?.code, 'insufficient_credit')
    logs = store.queryTraffic({ appId: 'openclaw', limit: 10 }).items
    assert.equal(logs[0].statusCode, 402)
    assert.equal(logs[0].errorCode, 'http_402')
    assert.match(logs[0].errorSummary, /insufficient_credit/)
    assert.equal(mock.strictRejections.length, 0)
    assert.equal(mock.chatBodies.length, 2)
  } finally {
    await router?.stop?.()
    store?.close?.()
    restoredRuntime?.dispose?.()
    loginRuntime.dispose()
    await mock.close()
    fs.rmSync(openclawDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})

test('sanitizeOfficialChatBody：顶层白名单、token 上限、stream_options 与 n 归一化', () => {
  const catalog = [
    { id: 'official/small', max_output_tokens: 2048, capabilities: { tool_calls: true } },
    { id: 'official/large', max_output_tokens: 20000, capabilities: { tool_calls: true } },
  ]
  const raw = {
    model: 'official/small',
    messages: [{ role: 'user', content: '你好' }],
    stream: false,
    stream_options: { include_usage: true },
    max_completion_tokens: 4096,
    temperature: 0.3,
    top_p: 0.8,
    stop: ['END'],
    n: null,
    store: false,
    prompt_cache_key: 'k',
    prompt_cache_retention: '24h',
    reasoning_effort: 'high',
    reasoning: { effort: 'high' },
    thinking: { type: 'enabled' },
    enable_thinking: true,
    chat_template_kwargs: { x: 1 },
    metadata: { a: 1 },
    user: 'u',
    tool_stream: true,
    service_tier: 'default',
  }
  const original = structuredClone(raw)
  const out = sanitizeOfficialChatBody(raw, catalog)
  assert.deepEqual(raw, original, '不得修改调用方对象')
  assert.notEqual(out, raw, '必须返回深拷贝')
  assert.deepEqual(
    Object.keys(out).sort(),
    ['max_tokens', 'messages', 'model', 'stop', 'stream', 'temperature', 'top_p'].sort()
  )
  assert.equal(out.max_tokens, 2048, 'max_completion_tokens 应按目录上限钳制到 2048')
  assert.equal('max_completion_tokens' in out, false)
  assert.equal('stream_options' in out, false, '非流式请求必须剔除 stream_options')
  assert.equal('n' in out, false, 'n: null 必须剔除')
  assert.equal(out.temperature, 0.3)
  assert.equal(out.top_p, 0.8)
  assert.deepEqual(out.stop, ['END'])
  assert.equal(out.messages.length, 1)

  // 非普通对象必须原样返回
  const arr = [{ role: 'user', content: 'x' }]
  assert.equal(sanitizeOfficialChatBody(arr, catalog), arr)
  assert.equal(sanitizeOfficialChatBody(null, catalog), null)
  assert.equal(sanitizeOfficialChatBody('text', catalog), 'text')

  // 目录既支持数组也支持 { data: [...] }；上限统一钳制到 8192
  const large = sanitizeOfficialChatBody(
    { model: 'official/large', messages: [{ role: 'user', content: 'x' }], max_completion_tokens: 50000 },
    { data: catalog }
  )
  assert.equal(large.max_tokens, 8192)
  assert.equal('max_completion_tokens' in large, false)
  const unknown = sanitizeOfficialChatBody(
    { model: 'official/unknown', messages: [{ role: 'user', content: 'x' }], max_completion_tokens: 99999 },
    catalog
  )
  assert.equal(unknown.max_tokens, 8192, '未知模型回退 8192 上限')

  // max_tokens 优先于 max_completion_tokens；非法 max_tokens 回退到合法 max_completion_tokens
  const preferred = sanitizeOfficialChatBody(
    { model: 'official/small', messages: [{ role: 'user', content: 'x' }], max_tokens: 1000, max_completion_tokens: 5000 },
    catalog
  )
  assert.equal(preferred.max_tokens, 1000)
  assert.equal('max_completion_tokens' in preferred, false)
  const fallback = sanitizeOfficialChatBody(
    { model: 'official/large', messages: [{ role: 'user', content: 'x' }], max_tokens: 0, max_completion_tokens: 3000 },
    catalog
  )
  assert.equal(fallback.max_tokens, 3000)
  for (const bad of [
    { max_tokens: 0 }, { max_tokens: null }, { max_tokens: -5 }, { max_tokens: 1.5 },
    { max_completion_tokens: null }, { max_completion_tokens: 2.5 },
  ]) {
    const res = sanitizeOfficialChatBody({ model: 'official/small', messages: [{ role: 'user', content: 'x' }], ...bad }, catalog)
    assert.equal('max_tokens' in res, false, JSON.stringify(bad))
    assert.equal('max_completion_tokens' in res, false, JSON.stringify(bad))
  }

  // stream_options：流式时仅保留布尔型 include_usage，其余形态移除
  const streamed = sanitizeOfficialChatBody(
    { model: 'official/small', messages: [{ role: 'user', content: 'x' }], stream: true, stream_options: { include_usage: true, extra: 'drop' }, max_tokens: 1 },
    catalog
  )
  assert.deepEqual(streamed.stream_options, { include_usage: true })
  assert.equal(streamed.max_tokens, 1, '合法 max_tokens 下限 1 应保留')
  const invalidUsage = sanitizeOfficialChatBody(
    { model: 'official/small', messages: [{ role: 'user', content: 'x' }], stream: true, stream_options: { include_usage: 'yes' } },
    catalog
  )
  assert.equal('stream_options' in invalidUsage, false)
  const emptyOpts = sanitizeOfficialChatBody(
    { model: 'official/small', messages: [{ role: 'user', content: 'x' }], stream: true, stream_options: {} },
    catalog
  )
  assert.equal('stream_options' in emptyOpts, false)
  const rawOpts = sanitizeOfficialChatBody(
    { model: 'official/small', messages: [{ role: 'user', content: 'x' }], stream: true, stream_options: 'raw' },
    catalog
  )
  assert.equal('stream_options' in rawOpts, false)
  const falseUsage = sanitizeOfficialChatBody(
    { model: 'official/small', messages: [{ role: 'user', content: 'x' }], stream: true, stream_options: { include_usage: false, extra: 'drop' } },
    catalog
  )
  assert.deepEqual(falseUsage.stream_options, { include_usage: false })

  // n: null 剔除，但不得擅自改写 n: 2 等非空非法值
  const nTwo = sanitizeOfficialChatBody({ model: 'official/small', messages: [{ role: 'user', content: 'x' }], n: 2 }, catalog)
  assert.equal(nTwo.n, 2)
  const nOne = sanitizeOfficialChatBody({ model: 'official/small', messages: [{ role: 'user', content: 'x' }], n: 1 }, catalog)
  assert.equal(nOne.n, 1)
})

test('sanitizeOfficialChatBody：developer 合并、文本分片、私有字段清理、空内容与多模态保留', () => {
  const catalog = [{ id: 'official/small', max_output_tokens: 2048, capabilities: { tool_calls: true } }]
  const raw = {
    model: 'official/small',
    messages: [
      { role: 'system', content: '规则一', cache_control: { type: 'ephemeral' }, timestamp: 1, __openclaw: { x: 1 } },
      { role: 'developer', content: '规则二', reasoning_content: 'r1', reasoning: 'r2', annotations: [], refusal: null, provider_specific_fields: { y: 1 }, timestamp: 2 },
      { role: 'user', content: [{ type: 'text', text: 'A', cache_control: { type: 'ephemeral' } }, { type: 'input_text', text: 'B' }], timestamp: 3 },
      { role: 'assistant', content: [{ type: 'output_text', text: 'C' }], tool_calls: [], timestamp: 4 },
      { role: 'user', content: [] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
      { role: 'assistant', content: null },
    ],
  }
  const original = structuredClone(raw)
  const out = sanitizeOfficialChatBody(raw, catalog)
  assert.deepEqual(raw, original)
  assert.deepEqual(out.messages, [
    { role: 'system', content: '规则一\n\n规则二' },
    { role: 'user', content: 'AB' },
    { role: 'assistant', content: 'C' },
    { role: 'user', content: '' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
    { role: 'assistant', content: '' },
  ])
  for (const msg of out.messages) {
    for (const key of ['cache_control', 'reasoning_content', 'reasoning', 'timestamp', '__openclaw', 'annotations', 'refusal', 'provider_specific_fields']) {
      assert.equal(key in msg, false, `消息不应残留 ${key}`)
    }
  }

  // 全部为空的开头 system 消息合并为单个空字符串 system
  const emptySys = sanitizeOfficialChatBody({
    model: 'official/small',
    messages: [{ role: 'system', content: '' }, { role: 'system', content: '' }, { role: 'user', content: 'u' }],
  }, catalog)
  assert.deepEqual(emptySys.messages, [{ role: 'system', content: '' }, { role: 'user', content: 'u' }])

  // 遇到非字符串内容必须停止合并（多模态 system 内容保留数组）
  const stopped = sanitizeOfficialChatBody({
    model: 'official/small',
    messages: [
      { role: 'system', content: 'S1' },
      { role: 'system', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
      { role: 'system', content: 'S3' },
      { role: 'user', content: 'U' },
    ],
  }, catalog)
  assert.equal(stopped.messages.length, 4)
  assert.equal(stopped.messages[0].content, 'S1')
  assert.equal(Array.isArray(stopped.messages[1].content), true)
  assert.equal(stopped.messages[2].content, 'S3')

  // 遇到第一个非 system 消息后不再合并后面的 system
  const stoppedByRole = sanitizeOfficialChatBody({
    model: 'official/small',
    messages: [
      { role: 'system', content: 'S1' },
      { role: 'user', content: 'U' },
      { role: 'system', content: 'S2' },
    ],
  }, catalog)
  assert.equal(stoppedByRole.messages.length, 3)
  assert.equal(stoppedByRole.messages[0].content, 'S1')
  assert.equal(stoppedByRole.messages[2].content, 'S2')
})

test('sanitizeOfficialChatBody：工具裁剪优先级、tool_choice 清理、cache_control 剥离与能力禁用', () => {
  const fillerTools = Array.from({ length: 32 }, (_, i) => ({
    type: 'function',
    function: { name: `filler_${i}`, description: `filler ${i}`, parameters: { type: 'object', properties: {} } },
  }))
  const cleanTool = (name, description) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties: {} } } })
  const rawTools = [
    ...fillerTools,
    { type: 'function', cache_control: { type: 'ephemeral' }, function: { name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } } },
    cleanTool('history_tool', '历史工具'),
    cleanTool('chosen_tool', '被指定工具'),
  ]
  const catalog = [{ id: 'official/tools', max_output_tokens: 2048, capabilities: { tool_calls: true } }]
  const out = sanitizeOfficialChatBody({
    model: 'official/tools',
    messages: [
      { role: 'user', content: '先读文件' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'history_tool', arguments: '{}' } }, { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'user', content: '继续' },
    ],
    tools: rawTools,
    tool_choice: { type: 'function', function: { name: 'chosen_tool' } },
    parallel_tool_calls: true,
  }, catalog)
  // 优先保住 tool_choice 工具与历史引用工具，再按原顺序补足 32 个，最终输出保持工具原始顺序
  const expectedTools = [
    ...fillerTools.slice(0, 29),
    cleanTool('read_file', '读取文件'),
    cleanTool('history_tool', '历史工具'),
    cleanTool('chosen_tool', '被指定工具'),
  ]
  assert.equal(out.tools.length, 32)
  assert.deepEqual(out.tools, expectedTools)
  assert.equal('parallel_tool_calls' in out, false, 'parallel_tool_calls: true 必须剔除')
  assert.deepEqual(out.tool_choice, { type: 'function', function: { name: 'chosen_tool' } })
  for (const tool of out.tools) {
    assert.equal('cache_control' in tool, false)
    assert.equal('cache_control' in tool.function, false)
  }

  // 裁剪后 tool_choice 指向不存在工具时必须移除
  const missingChoice = sanitizeOfficialChatBody({
    model: 'official/tools',
    messages: [{ role: 'user', content: 'x' }],
    tools: fillerTools.concat([cleanTool('tool_32', '超出上限')]),
    tool_choice: { type: 'function', function: { name: 'not_exists' } },
  }, catalog)
  assert.equal(missingChoice.tools.length, 32)
  assert.equal(missingChoice.tools.some(t => t.function.name === 'tool_32'), false)
  assert.equal('tool_choice' in missingChoice, false)

  // 即使携带 tools，空字符串 tool_choice.function.name 也无法指向有效工具，必须移除
  const emptyChoiceName = sanitizeOfficialChatBody({
    model: 'official/tools',
    messages: [{ role: 'user', content: 'x' }],
    tools: [cleanTool('lookup', 'lookup')],
    tool_choice: { type: 'function', function: { name: '' } },
  }, catalog)
  assert.equal(emptyChoiceName.tools.length, 1)
  assert.equal('tool_choice' in emptyChoiceName, false, '空字符串函数名必须视为悬空 tool_choice')

  // 未携带 tools 时，对象形态与字符串形态的 tool_choice 都必须移除
  for (const toolChoice of [
    { type: 'function', function: { name: 'lookup' } },
    'auto',
  ]) {
    const noToolsChoice = sanitizeOfficialChatBody({
      model: 'official/tools',
      messages: [{ role: 'user', content: 'x' }],
      tool_choice: toolChoice,
    }, catalog)
    assert.equal('tools' in noToolsChoice, false)
    assert.equal('tool_choice' in noToolsChoice, false, `缺失 tools 时必须移除 tool_choice=${JSON.stringify(toolChoice)}`)
  }

  // parallel_tool_calls: false 在有工具时保留，无工具时剔除
  const parallelFalse = sanitizeOfficialChatBody({
    model: 'official/tools',
    messages: [{ role: 'user', content: 'x' }],
    tools: [cleanTool('a', 'a')],
    parallel_tool_calls: false,
  }, catalog)
  assert.equal(parallelFalse.parallel_tool_calls, false)
  assert.equal(parallelFalse.tools.length, 1)
  const noToolsParallel = sanitizeOfficialChatBody({
    model: 'official/tools',
    messages: [{ role: 'user', content: 'x' }],
    parallel_tool_calls: false,
  }, catalog)
  assert.equal('parallel_tool_calls' in noToolsParallel, false)

  // 空数组或 null 工具列表连同 tool_choice / parallel_tool_calls 一并移除
  for (const tools of [[], null]) {
    const stripped = sanitizeOfficialChatBody({
      model: 'official/tools',
      messages: [{ role: 'user', content: 'x' }],
      tools,
      tool_choice: { type: 'function', function: { name: 'a' } },
      parallel_tool_calls: false,
    }, catalog)
    assert.equal('tools' in stripped, false)
    assert.equal('tool_choice' in stripped, false)
    assert.equal('parallel_tool_calls' in stripped, false)
  }

  // capabilities.tool_calls=false 时无条件剥离工具相关字段
  const disabled = sanitizeOfficialChatBody({
    model: 'official/no-tools',
    messages: [{ role: 'user', content: 'x' }],
    tools: [cleanTool('a', 'a')],
    tool_choice: { type: 'function', function: { name: 'a' } },
    parallel_tool_calls: false,
  }, [{ id: 'official/no-tools', max_output_tokens: 2048, capabilities: { tool_calls: false } }])
  for (const key of ['tools', 'tool_choice', 'parallel_tool_calls']) {
    assert.equal(key in disabled, false, `能力禁用后不得保留 ${key}`)
  }
})

test('planAppApply/applyAppPlan：OpenClaw 官方通道补齐 compat、复用真实上下文，并同步 agents.defaults.models 与 modelPolicy', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-official-openclaw-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const configPath = path.join(openclawDir, 'openclaw.json')
  const store = await openSwitchStore(openclawDir)
  try {
    const beforeDoc = {
      models: {
        providers: {
          'clawpanel-official': {
            baseUrl: 'https://claw.qt.cool/v1',
            api: 'openai-completions',
            models: [
              { id: 'official/deepseek-flash', name: 'DeepSeek Flash', contextWindow: 128000, maxTokens: 4096 },
              { id: 'official/claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200000, maxTokens: 16384 },
            ],
          },
        },
      },
      agents: {
        defaults: {
          models: { 'qtcool/gpt-5.5': {} },
          modelPolicy: { allow: ['qtcool/gpt-5.5'], deny: ['legacy/model'] },
        },
      },
    }
    const beforeText = JSON.stringify(beforeDoc, null, 2) + '\n'
    fs.writeFileSync(configPath, beforeText, 'utf8')
    const intent = {
      appId: 'openclaw',
      routeMode: 'router',
      providerId: 'clawpanel-official',
      modelId: 'official/deepseek-flash',
    }
    const plan = planAppApply(store, intent, { homeDir, openclawDir, activeRouterPort: 18799 })
    assert.equal(plan.files.length, 1)
    assert.equal(plan.files[0].changed, true)
    assert.equal(fs.readFileSync(configPath, 'utf8'), beforeText, 'planAppApply 必须零磁盘副作用')
    const planned = JSON.parse(plan.files[0].after)
    const routerProvider = planned.models.providers['clawpanel-router']
    assert.equal(routerProvider.baseUrl, 'http://127.0.0.1:18799/app/openclaw/v1')
    assert.equal(routerProvider.api, 'openai-completions')
    assert.equal(routerProvider.models.length, 1)
    const plannedModel = routerProvider.models[0]
    assert.equal(plannedModel.id, 'official/deepseek-flash')
    assert.equal(plannedModel.contextWindow, 128000, '应复用 clawpanel-official 的真实上下文窗口')
    assert.equal(plannedModel.maxTokens, 4096, '应复用 clawpanel-official 的真实输出上限')
    assert.equal(plannedModel.reasoning, false)
    assert.deepEqual(plannedModel.input, ['text'])
    assert.deepEqual(plannedModel.compat, {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsPromptCacheKey: false,
      maxTokensField: 'max_tokens',
    })
    const primary = 'clawpanel-router/official/deepseek-flash'
    assert.equal(planned.agents.defaults.model.primary, primary)
    assert.deepEqual(planned.agents.defaults.models, { 'qtcool/gpt-5.5': {}, [primary]: {} })
    assert.deepEqual(planned.agents.defaults.modelPolicy, { allow: ['qtcool/gpt-5.5', primary], deny: ['legacy/model'] })

    // apply 落盘后再次核对，原声明与策略其它字段均保留
    const receipt = applyAppPlan(store, intent, { homeDir, openclawDir, activeRouterPort: 18799 })
    assert.equal(receipt.ok, true)
    assert.equal(receipt.filesWritten.includes(configPath), true)
    const applied = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    assert.deepEqual(applied, planned)
    assert.deepEqual(applied.agents.defaults.models['qtcool/gpt-5.5'], {})
    assert.deepEqual(applied.agents.defaults.modelPolicy.deny, ['legacy/model'])
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('planAppApply：OpenClaw 官方通道缺失元数据时回退默认值、maxTokens 上限 8192，且不创建 agents.defaults.models', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-official-openclaw-default-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const configPath = path.join(openclawDir, 'openclaw.json')
  const store = await openSwitchStore(openclawDir)
  try {
    // 1) 完全没有官方元数据：contextWindow/maxTokens 回退 200000/2048，且不新建 agents.defaults.models
    const missingDoc = {
      models: { providers: {} },
      agents: { defaults: { model: { primary: 'old/model' } } },
    }
    fs.writeFileSync(configPath, JSON.stringify(missingDoc, null, 2) + '\n', 'utf8')
    const planMissing = planAppApply(store, {
      appId: 'openclaw',
      routeMode: 'router',
      providerId: 'clawpanel-official',
      modelId: 'official/deepseek-flash',
    }, { homeDir, openclawDir, activeRouterPort: 18799 })
    const missing = JSON.parse(planMissing.files[0].after)
    const missingModel = missing.models.providers['clawpanel-router'].models[0]
    assert.equal(missingModel.contextWindow, 200000)
    assert.equal(missingModel.maxTokens, 2048)
    assert.equal(missingModel.reasoning, false)
    assert.deepEqual(missingModel.input, ['text'])
    assert.equal('models' in missing.agents.defaults, false, '原本不存在 agents.defaults.models 时不得新建')
    assert.equal(missing.agents.defaults.model.primary, 'clawpanel-router/official/deepseek-flash')
    assert.equal('modelPolicy' in missing.agents.defaults, false)

    // 2) 官方元数据 maxTokens 超过 8192 时钳制到 8192
    const cappedDoc = {
      models: {
        providers: {
          'clawpanel-official': {
            models: [{ id: 'official/claude-sonnet-4', contextWindow: 200000, maxTokens: 16384 }],
          },
        },
      },
    }
    fs.writeFileSync(configPath, JSON.stringify(cappedDoc, null, 2) + '\n', 'utf8')
    const planCapped = planAppApply(store, {
      appId: 'openclaw',
      routeMode: 'router',
      providerId: 'clawpanel-official',
      modelId: 'official/claude-sonnet-4',
    }, { homeDir, openclawDir, activeRouterPort: 18799 })
    const capped = JSON.parse(planCapped.files[0].after)
    const cappedModel = capped.models.providers['clawpanel-router'].models[0]
    assert.equal(cappedModel.contextWindow, 200000)
    assert.equal(cappedModel.maxTokens, 8192)
    assert.equal('models' in capped.agents.defaults, false)

    // 3) 空的 agents.defaults.models 不得被补入主模型
    const emptyModelsDoc = {
      models: { providers: {} },
      agents: { defaults: { models: {} } },
    }
    fs.writeFileSync(configPath, JSON.stringify(emptyModelsDoc, null, 2) + '\n', 'utf8')
    const planEmpty = planAppApply(store, {
      appId: 'openclaw',
      routeMode: 'router',
      providerId: 'clawpanel-official',
      modelId: 'official/deepseek-flash',
    }, { homeDir, openclawDir, activeRouterPort: 18799 })
    const empty = JSON.parse(planEmpty.files[0].after)
    assert.deepEqual(empty.agents.defaults.models, {})
    assert.equal('clawpanel-router/official/deepseek-flash' in empty.agents.defaults.models, false)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})
