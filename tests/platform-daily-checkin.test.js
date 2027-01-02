import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { createPlatformWebRuntime } from '../scripts/platform-web.js'

// 每日签到 E2E 使用固定时间戳，确保快照投影断言稳定可复现。
const SERVER_TIME = '2027-01-02T08:00:00.000Z'
const NEXT_ELIGIBLE_AT = '2027-01-03T00:00:00.000Z'
const GRANT_EXPIRES_AT = '2027-01-03T08:00:00.000Z'
const GRANT_ID = 'grt_daily_checkin_01'

// 与 Rust / Node 实现保持一致的 16 个每日签到公开投影字段。
const DAILY_ALLOWANCE_FIELDS = [
  'enabled', 'status', 'claimable', 'claim_enabled', 'binding_required', 'reset_mode',
  'amount_micro_cny', 'interval_hours', 'valid_hours', 'simulated',
  'last_granted_at', 'next_eligible_at', 'expires_at', 'streak_days', 'total_claims', 'server_time',
]

function eligibleDailyAllowance() {
  return {
    enabled: true,
    status: 'eligible',
    claimable: true,
    claim_enabled: true,
    binding_required: false,
    reset_mode: 'calendar_day',
    amount_micro_cny: '50000',
    interval_hours: 24,
    valid_hours: 24,
    simulated: false,
    last_granted_at: null,
    next_eligible_at: NEXT_ELIGIBLE_AT,
    expires_at: null,
    streak_days: 0,
    total_claims: 0,
    server_time: SERVER_TIME,
  }
}

function issuedDailyAllowance() {
  return {
    ...eligibleDailyAllowance(),
    status: 'issued',
    claimable: false,
    last_granted_at: SERVER_TIME,
    expires_at: GRANT_EXPIRES_AT,
    streak_days: 1,
    total_claims: 1,
  }
}

// 注入会员身份、令牌、私钥和内部诊断字段，验证投影只保留 16 个公开字段。
function withPrivateExtras(allowance) {
  return {
    ...allowance,
    member_id: 'mem_daily_checkin_01',
    access_token: 'at_daily_secret_token',
    refresh_token: 'rt_daily_secret_token',
    private_key: 'daily_secret_private_key',
    internal_debug: { note: 'must-not-leak' },
    secret_extra: 'strip-me',
  }
}

async function startDailyAllowanceMockServer({ dailyAllowanceAvailable = true, failWalletAfterClaim = false } = {}) {
  const nonces = new Set(['nonce-init-1'])
  const connections = new Map()
  const authCodes = new Map()
  const refreshTokens = new Map()
  const accessTokens = new Map()
  const claimRequests = []
  let dailyAllowanceGetCount = 0
  let seq = 0
  let claimed = false
  let walletAvailableMicroCny = '0'
  // 领取成功后首次刷新钱包时返回 503，用于验证客户端回执兜底。
  let walletFailurePending = false
  let wallet503Count = 0

  const nextNonce = () => {
    const n = `nonce-${++seq}-${crypto.randomBytes(6).toString('hex')}`
    nonces.add(n)
    return n
  }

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
      crv: header.jwk.crv,
      kty: header.jwk.kty,
      x: header.jwk.x,
      y: header.jwk.y,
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

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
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
      }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/desktop-connections') {
      const dpop = verifyDpop(req, htuUrl, { requireNonce: true })
      if (dpop.needNonce) {
        const fresh = nextNonce()
        res.writeHead(400, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'dpop-nonce': fresh,
        })
        res.end(JSON.stringify({ error: 'use_dpop_nonce' }))
        return
      }
      const reqJson = JSON.parse(rawBody)
      const connId = `connect_${crypto.randomBytes(12).toString('hex')}`
      const expiresAt = new Date(Date.now() + 180_000).toISOString()
      connections.set(connId, {
        connId,
        expiresAt,
        redirectUri: reqJson.redirect_uri,
        state: reqJson.state,
        codeChallenge: reqJson.code_challenge,
        thumb: dpop.thumb,
        status: 'pending',
        scope: reqJson.scope,
      })
      res.writeHead(201, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({
        connection_id: connId,
        status: 'pending',
        expires_at: expiresAt,
        poll_interval_seconds: 5,
        browser_authorization_uri: `${origin}/oauth/connect?connection_id=${connId}`,
      }))
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/v1/desktop-connections/')) {
      const id = url.pathname.split('/').pop()
      const conn = connections.get(id)
      if (!conn) {
        res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'connection_not_found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({
        connection_id: conn.connId,
        status: conn.status,
        expires_at: conn.expiresAt,
      }))
      return
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/v1/desktop-connections/')) {
      const id = url.pathname.split('/').pop()
      const conn = connections.get(id)
      if (conn) conn.status = 'cancelled'
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ cancelled: true }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const dpop = verifyDpop(req, htuUrl, { requireNonce: false })
      const params = new URLSearchParams(rawBody)
      const grantType = params.get('grant_type')
      if (grantType === 'authorization_code') {
        const code = params.get('code')
        const entry = authCodes.get(code)
        assert.ok(entry, 'unknown authorization code')
        const expectedChallenge = crypto.createHash('sha256').update(params.get('code_verifier') || '').digest('base64url')
        assert.equal(expectedChallenge, entry.codeChallenge, 'PKCE code_verifier mismatch')
        assert.equal(dpop.thumb, entry.thumb, 'DPoP key mismatch')
        authCodes.delete(code)

        const sid = entry.sessionId || `sess_${crypto.randomBytes(8).toString('hex')}`
        const access = `at_${crypto.randomBytes(12).toString('hex')}`
        const refresh = `rt_${crypto.randomBytes(12).toString('hex')}`
        const rec = {
          access,
          refresh,
          sessionId: sid,
          deviceId: entry.deviceId ?? null,
          scope: entry.scope,
          thumb: dpop.thumb,
        }
        accessTokens.set(access, rec)
        refreshTokens.set(refresh, rec)
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          pragma: 'no-cache',
        })
        res.end(JSON.stringify({
          token_type: 'DPoP',
          audience: 'clawpanel-platform',
          expires_in: 300,
          device_id: rec.deviceId,
          access_token: access,
          refresh_token: refresh,
          refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
          scope: rec.scope,
          session_id: sid,
        }))
        return
      }
      if (grantType === 'refresh_token') {
        const old = refreshTokens.get(params.get('refresh_token'))
        assert.ok(old, 'invalid refresh token')
        const nextAccess = `at_${crypto.randomBytes(12).toString('hex')}`
        const nextRefresh = `rt_${crypto.randomBytes(12).toString('hex')}`
        const nextRec = { ...old, access: nextAccess, refresh: nextRefresh }
        accessTokens.set(nextAccess, nextRec)
        refreshTokens.set(nextRefresh, nextRec)
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          pragma: 'no-cache',
        })
        res.end(JSON.stringify({
          token_type: 'DPoP',
          audience: 'clawpanel-platform',
          expires_in: 300,
          device_id: nextRec.deviceId,
          access_token: nextAccess,
          refresh_token: nextRefresh,
          refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
          scope: nextRec.scope,
          session_id: nextRec.sessionId,
        }))
        return
      }
    }

    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      verifyDpop(req, htuUrl, { requireNonce: false })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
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

    if (req.method === 'GET' && url.pathname === '/api/v1/member/me') {
      const { session } = requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        member_id: 'mem_daily_checkin_01',
        status: 'active',
        email_verified: true,
        email_masked: 'd***@example.com',
        binding_required: !session.deviceId,
        device_id: session.deviceId,
        granted_scopes: session.scope.split(/\s+/),
        server_time: SERVER_TIME,
        eligible_model_ids: ['official/claude-sonnet-4'],
        plan_id: 'pro',
        plan_display_name: 'Pro Member',
        plan_revision_id: 'rev_1',
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/entitlements') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        plan_id: 'pro',
        plan_display_name: 'Pro Member',
        plan_revision_id: 'rev_1',
        entitlement_version: 2,
        effective_at: SERVER_TIME,
        server_time: SERVER_TIME,
        allowed_model_ids: ['official/claude-sonnet-4'],
        max_concurrent_requests: 5,
        active_requests: 0,
        rate_limit_rpm: 60,
        max_output_tokens: 8192,
        daily_request_limit: 500,
        remaining_daily_requests: 499,
        control_state: 'active',
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/registration-trial') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        status: 'issued',
        amount_micro_cny: '100000',
        expires_at: GRANT_EXPIRES_AT,
        simulated: false,
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/daily-allowance') {
      requireAuth()
      dailyAllowanceGetCount += 1
      if (!dailyAllowanceAvailable) {
        // 模拟尚未上线每日签到能力的旧服务端。
        res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      const allowance = claimed ? issuedDailyAllowance() : eligibleDailyAllowance()
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(withPrivateExtras(allowance)))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/member/daily-allowance/claim') {
      const { session, dpop } = requireAuth()
      const idem = req.headers['idempotency-key']
      const contentType = String(req.headers['content-type'] || '')
      claimRequests.push({
        method: req.method,
        path: url.pathname,
        body: rawBody,
        contentType,
        idempotencyKey: typeof idem === 'string' ? idem : null,
        authHeader: String(req.headers.authorization || ''),
        accessToken: session.access,
        dpopVerified: dpop.needNonce === false,
        dpopHtm: dpop.payload.htm,
        dpopHtu: dpop.payload.htu,
      })
      // 服务端严格校验幂等键与 JSON 空对象正文，确保客户端按协议发送。
      if (rawBody !== '{}') {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'invalid_request' }))
        return
      }
      if (typeof idem !== 'string' || idem.length < 8) {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'idempotency_key_required' }))
        return
      }
      if (claimed) {
        res.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'daily_allowance_already_claimed' }))
        return
      }
      claimed = true
      walletAvailableMicroCny = '50000'
      if (failWalletAfterClaim) walletFailurePending = true
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({
        claimed: true,
        grant_id: GRANT_ID,
        amount_micro_cny: '50000',
        expires_at: GRANT_EXPIRES_AT,
        available_micro_cny: '50000',
        // 新服务端在回执内附带签到状态，供领取后的刷新失败时兜底。
        daily_allowance: withPrivateExtras(issuedDailyAllowance()),
        // 回执里的内部字段同样不允许进入快照或返回值。
        access_token: 'at_daily_secret_token',
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/wallet') {
      requireAuth()
      if (walletFailurePending) {
        walletFailurePending = false
        wallet503Count += 1
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: 'upstream_unavailable' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        currency: 'CNY',
        units_per_cny: 1000000,
        credits_per_cny: 100,
        summary: { available_micro_cny: walletAvailableMicroCny, reserved_micro_cny: '0' },
        as_of: SERVER_TIME,
        simulated: false,
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/wallet/grants') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ items: [], next_cursor: null, first_page_only: true }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/usage') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        from_date: '2026-12-25',
        to_date: '2027-01-02',
        timezone: 'UTC',
        as_of: SERVER_TIME,
        days: [],
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/platform/status') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ fixture_mode: false, real_upstream_enabled: true, referral_rewards_enabled: true }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/campaigns/current') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ campaign: null }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/referrals') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        invite_code: 'REF123',
        invite_url: `${origin}/i/REF123`,
        reward_delivery_enabled: true,
        simulation: false,
        participation: { qualification_status: 'qualified' },
      }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/invitation-copy') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ title_zh: '邀请有礼', title_en: 'Invite Friends' }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found', path: url.pathname }))
  })

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${srv.address().port}`

  const approveOneConnect = async (connId, { lang = 'zh-CN', deviceId = 'dev_daily_checkin_01' } = {}) => {
    const conn = connections.get(connId)
    assert.ok(conn, `missing connection ${connId}`)
    conn.status = 'approved'
    const code = `code_${crypto.randomBytes(10).toString('hex')}`
    authCodes.set(code, {
      codeChallenge: conn.codeChallenge,
      thumb: conn.thumb,
      scope: conn.scope,
      deviceId,
    })
    const cbUrl = new URL(conn.redirectUri)
    cbUrl.searchParams.set('code', code)
    cbUrl.searchParams.set('state', conn.state)
    cbUrl.searchParams.set('iss', origin)
    const resp = await fetch(cbUrl.toString(), {
      headers: { Origin: origin, 'Accept-Language': lang },
    })
    return { status: resp.status, headers: resp.headers, html: await resp.text() }
  }

  return {
    origin,
    claimRequests,
    revocations: [],
    get dailyAllowanceGetCount() { return dailyAllowanceGetCount },
    get wallet503Count() { return wallet503Count },
    approveOneConnect,
    close: () => new Promise(resolve => {
      srv.closeAllConnections?.()
      srv.close(resolve)
    }),
  }
}

async function waitForBound(runtime, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = runtime.snapshot()
    if (snap.phase === 'bound' && Boolean(snap.wallet) && Boolean(snap.updatedAt)) return snap
    await new Promise(r => setTimeout(r, 25))
  }
  return runtime.snapshot()
}

async function startRuntime(mock, prefix) {
  const openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const runtime = createPlatformWebRuntime({
    getOpenclawDir: () => openclawDir,
    origin: mock.origin,
    vaultSecret: 'daily-checkin-test-secret',
  })
  return { runtime, openclawDir }
}

async function loginBound(runtime, mock) {
  const startSnap = await runtime.dispatch('login', { deviceName: 'Daily Check-in Web', language: 'zh' })
  assert.equal(startSnap.phase, 'authorizing')
  const connId = startSnap.connection?.connection_id
  assert.ok(connId, 'login must start a OneConnect connection')
  const cb = await mock.approveOneConnect(connId)
  assert.equal(cb.status, 200)
  const bound = await waitForBound(runtime)
  assert.equal(bound.phase, 'bound')
  return bound
}

async function cleanup(runtime, mock, openclawDir) {
  try { runtime?.dispose() } catch {}
  try { await mock?.close() } catch {}
  try {
    fs.rmSync(openclawDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  } catch {}
}

test('每日签到：已绑定 refreshSnapshot 填充 dailyAllowance 并剥离内部/额外字段', async () => {
  const mock = await startDailyAllowanceMockServer()
  const { runtime, openclawDir } = await startRuntime(mock, 'cp-daily-refresh-')
  try {
    await loginBound(runtime, mock)
    const snap = await runtime.dispatch('refresh', {})
    assert.equal(snap.phase, 'bound')
    assert.ok(mock.dailyAllowanceGetCount >= 1, 'refreshSnapshot 必须请求每日签到接口')

    assert.deepEqual(snap.dailyAllowance, eligibleDailyAllowance())
    assert.equal(Object.keys(snap.dailyAllowance).length, 16)
    assert.deepEqual(Object.keys(snap.dailyAllowance).sort(), [...DAILY_ALLOWANCE_FIELDS].sort())

    for (const field of ['member_id', 'access_token', 'refresh_token', 'private_key', 'internal_debug', 'secret_extra']) {
      assert.equal(Object.hasOwn(snap.dailyAllowance, field), false, `dailyAllowance 不得包含内部字段 ${field}`)
    }
    assert.doesNotMatch(
      JSON.stringify(snap.dailyAllowance),
      /access_token|refresh_token|private_key|internal_debug|secret_extra|daily_secret/,
    )

    // 新增签到投影不得影响钱包、会员等既有快照字段。
    assert.equal(snap.wallet?.summary?.available_micro_cny, '0')
    assert.equal(snap.member?.member_id, 'mem_daily_checkin_01')
    assert.equal(runtime.snapshot().dailyAllowance.status, 'eligible')
  } finally {
    await cleanup(runtime, mock, openclawDir)
  }
})

test('每日签到：platform_claim_daily_allowance 带 DPoP 与 Idempotency-Key 领取并刷新钱包和签到状态', async () => {
  const mock = await startDailyAllowanceMockServer()
  const { runtime, openclawDir } = await startRuntime(mock, 'cp-daily-claim-')
  try {
    await loginBound(runtime, mock)
    const before = runtime.snapshot()
    assert.equal(before.wallet?.summary?.available_micro_cny, '0')
    assert.equal(before.dailyAllowance?.status, 'eligible')

    const result = await runtime.handlers.platform_claim_daily_allowance()

    // 服务端必须收到一次合法的 DPoP 认证 POST，携带幂等键和空对象正文。
    assert.equal(mock.claimRequests.length, 1)
    const [claimReq] = mock.claimRequests
    assert.equal(claimReq.method, 'POST')
    assert.equal(claimReq.path, '/api/v1/member/daily-allowance/claim')
    assert.equal(claimReq.body, '{}')
    assert.match(claimReq.contentType, /^application\/json/)
    assert.equal(claimReq.dpopVerified, true)
    assert.equal(claimReq.dpopHtm, 'POST')
    assert.equal(claimReq.dpopHtu, `${mock.origin}/api/v1/member/daily-allowance/claim`)
    assert.match(claimReq.authHeader, /^DPoP at_/)
    assert.ok(claimReq.accessToken?.startsWith('at_'))
    assert.match(claimReq.idempotencyKey, /^[A-Za-z0-9_-]{32,}$/)

    // 回执字段与最新签到状态。
    assert.equal(result.claimed, true)
    assert.equal(result.grantId, GRANT_ID)
    assert.equal(result.amountMicroCny, '50000')
    assert.equal(result.expiresAt, GRANT_EXPIRES_AT)
    assert.equal(result.availableMicroCny, '50000')
    assert.deepEqual(result.dailyAllowance, issuedDailyAllowance())
    assert.equal(result.snapshot.wallet?.summary?.available_micro_cny, '50000')
    assert.deepEqual(result.snapshot.dailyAllowance, issuedDailyAllowance())

    // 钱包 0 -> 50000 micro-CNY，签到状态 eligible -> issued / streak 1。
    const after = runtime.snapshot()
    assert.equal(after.wallet?.summary?.available_micro_cny, '50000')
    assert.equal(after.dailyAllowance?.status, 'issued')
    assert.equal(after.dailyAllowance?.claimable, false)
    assert.equal(after.dailyAllowance?.streak_days, 1)
    assert.equal(after.dailyAllowance?.total_claims, 1)
    assert.deepEqual(after.dailyAllowance, issuedDailyAllowance())
  } finally {
    await cleanup(runtime, mock, openclawDir)
  }
})

test('每日签到：同周期重复领取返回 daily_allowance_already_claimed 且快照不被破坏', async () => {
  const mock = await startDailyAllowanceMockServer()
  const { runtime, openclawDir } = await startRuntime(mock, 'cp-daily-reclaim-')
  try {
    await loginBound(runtime, mock)
    const first = await runtime.handlers.platform_claim_daily_allowance()
    assert.equal(first.claimed, true)
    const healthySnap = JSON.parse(JSON.stringify(runtime.snapshot()))
    assert.equal(healthySnap.wallet?.summary?.available_micro_cny, '50000')
    assert.equal(healthySnap.dailyAllowance?.status, 'issued')
    assert.equal(healthySnap.dailyAllowance?.total_claims, 1)

    await assert.rejects(
      () => runtime.handlers.platform_claim_daily_allowance(),
      err => {
        assert.equal(err.message, 'daily_allowance_already_claimed')
        return true
      },
    )

    // 第二次请求同样合法（新幂等键），但服务端以 409 业务错误拒绝。
    assert.equal(mock.claimRequests.length, 2)
    assert.match(mock.claimRequests[1].idempotencyKey, /^[A-Za-z0-9_-]{32,}$/)
    assert.notEqual(mock.claimRequests[1].idempotencyKey, mock.claimRequests[0].idempotencyKey)

    // 领取失败不得改动钱包、签到状态、更新时间或其它快照字段。
    const after = runtime.snapshot()
    assert.deepEqual(after, healthySnap)
    assert.equal(after.wallet?.summary?.available_micro_cny, '50000')
    assert.equal(after.dailyAllowance?.total_claims, 1)
    assert.deepEqual(after.dailyAllowance, issuedDailyAllowance())
  } finally {
    await cleanup(runtime, mock, openclawDir)
  }
})

test('每日签到：未绑定时 claim_daily_allowance 以 platform_binding_required 拒绝', async () => {
  const mock = await startDailyAllowanceMockServer()
  const { runtime, openclawDir } = await startRuntime(mock, 'cp-daily-unbound-')
  try {
    assert.equal(runtime.snapshot().phase, 'guest')
    assert.equal(runtime.snapshot().dailyAllowance, null)

    await assert.rejects(
      () => runtime.dispatch('claim_daily_allowance', {}),
      err => {
        assert.equal(err.message, 'platform_binding_required')
        return true
      },
    )
    await assert.rejects(
      () => runtime.handlers.platform_claim_daily_allowance(),
      err => {
        assert.equal(err.message, 'platform_binding_required')
        return true
      },
    )

    // 未绑定不得发起任何领取请求，也不得污染快照。
    assert.equal(mock.claimRequests.length, 0)
    assert.equal(runtime.snapshot().phase, 'guest')
    assert.equal(runtime.snapshot().dailyAllowance, null)
  } finally {
    await cleanup(runtime, mock, openclawDir)
  }
})

test('每日签到：旧服务端 404 /api/v1/member/daily-allowance 不阻断 refreshSnapshot', async () => {
  const mock = await startDailyAllowanceMockServer({ dailyAllowanceAvailable: false })
  const { runtime, openclawDir } = await startRuntime(mock, 'cp-daily-oldserver-')
  try {
    const bound = await loginBound(runtime, mock)
    assert.equal(bound.phase, 'bound')
    assert.equal(bound.dailyAllowance, null)
    assert.equal(bound.wallet?.summary?.available_micro_cny, '0')
    assert.ok(mock.dailyAllowanceGetCount >= 1, '登录后的刷新必须尝试请求每日签到接口')

    const snap = await runtime.dispatch('refresh', {})
    assert.equal(snap.phase, 'bound')
    assert.equal(snap.dailyAllowance, null)
    assert.equal(snap.error, null)
    assert.equal(snap.wallet?.summary?.available_micro_cny, '0')
    assert.equal(snap.member?.member_id, 'mem_daily_checkin_01')
    assert.equal(runtime.snapshot().dailyAllowance, null)
  } finally {
    await cleanup(runtime, mock, openclawDir)
  }
})

test('每日签到：全新 runtime 冷启动直接 platform_claim_daily_allowance 会加载已绑定 Vault 并领取成功', async () => {
  const mock = await startDailyAllowanceMockServer()
  const first = await startRuntime(mock, 'cp-daily-coldstart-')
  let coldRuntime = null
  try {
    await loginBound(first.runtime, mock)
    first.runtime.dispose()

    coldRuntime = createPlatformWebRuntime({
      getOpenclawDir: () => first.openclawDir,
      origin: mock.origin,
      vaultSecret: 'daily-checkin-test-secret',
    })
    // 关键：新实例在调用任何 snapshot()/restore() 之前直接领取，此时 state.loaded 仍为 false。
    assert.equal(mock.claimRequests.length, 0)

    const result = await coldRuntime.handlers.platform_claim_daily_allowance()

    // claimDailyAllowance 必须先 load(false) 恢复已绑定 Vault，再发送领取请求；
    // 领取成功且快照进入 bound，证明冷启动路径确实完成了加载。
    assert.equal(mock.claimRequests.length, 1)
    assert.equal(mock.claimRequests[0].body, '{}')
    assert.equal(result.claimed, true)
    assert.equal(result.grantId, GRANT_ID)
    assert.equal(result.availableMicroCny, '50000')
    assert.equal(result.snapshot.phase, 'bound')
    assert.equal(result.snapshot.wallet?.summary?.available_micro_cny, '50000')
    assert.equal(result.snapshot.dailyAllowance?.status, 'issued')
    assert.equal(result.snapshot.dailyAllowance?.claimable, false)
    assert.equal(result.snapshot.dailyAllowance?.streak_days, 1)
    assert.deepEqual(result.snapshot.dailyAllowance, issuedDailyAllowance())
    assert.equal(coldRuntime.snapshot().phase, 'bound')
    assert.deepEqual(coldRuntime.snapshot().dailyAllowance, issuedDailyAllowance())
  } finally {
    try { coldRuntime?.dispose() } catch {}
    await cleanup(null, mock, first.openclawDir)
  }
})

test('每日签到：领取成功后刷新遇 503 临时故障仍以回执兜底成功返回', async () => {
  const mock = await startDailyAllowanceMockServer({ failWalletAfterClaim: true })
  const { runtime, openclawDir } = await startRuntime(mock, 'cp-daily-fallback-')
  try {
    await loginBound(runtime, mock)
    assert.equal(runtime.snapshot().wallet?.summary?.available_micro_cny, '0')

    const result = await runtime.handlers.platform_claim_daily_allowance()

    // 服务端已受理领取且 200 返回，但紧随其后的刷新在钱包接口遇到 503。
    assert.equal(mock.claimRequests.length, 1)
    assert.equal(mock.wallet503Count, 1, '领取后的刷新必须实际遇到一次 503')
    assert.equal(result.claimed, true)
    assert.equal(result.grantId, GRANT_ID)
    assert.equal(result.amountMicroCny, '50000')
    assert.equal(result.availableMicroCny, '50000')
    // 回执兜底：签到状态来自 receipt.daily_allowance 的 16 字段投影，余额来自 available_micro_cny。
    assert.deepEqual(result.dailyAllowance, issuedDailyAllowance())
    assert.equal(result.snapshot.wallet?.summary?.available_micro_cny, '50000')
    assert.deepEqual(result.snapshot.dailyAllowance, issuedDailyAllowance())

    const after = runtime.snapshot()
    assert.equal(after.phase, 'bound')
    assert.equal(after.error, null)
    assert.equal(after.wallet?.summary?.available_micro_cny, '50000')
    assert.deepEqual(after.dailyAllowance, issuedDailyAllowance())
    // 兜底路径同样不得把回执中的内部字段带入快照。
    assert.doesNotMatch(
      JSON.stringify(after.dailyAllowance),
      /access_token|refresh_token|private_key|secret_extra|internal_debug/,
    )
  } finally {
    await cleanup(runtime, mock, openclawDir)
  }
})
