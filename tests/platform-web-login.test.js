import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer as createViteServer } from 'vite'

import {
  createPlatformWebRuntime,
  deriveMachineVaultKey,
  encryptVaultPayload,
  decryptVaultPayload,
} from '../scripts/platform-web.js'
import { openSwitchStore } from '../scripts/switch/db.js'
import { LocalRouter } from '../scripts/switch/router.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

async function startMockPlatformServer({ oneConnect = true } = {}) {
  const nonces = new Set(['nonce-init-1'])
  const connections = new Map()
  const intents = new Map()
  const authCodes = new Map()
  const refreshTokens = new Map()
  const accessTokens = new Map()
  const modelTokens = new Map()
  const revocations = []
  let seq = 0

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
      const meta = {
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
        ...(oneConnect ? {
          x_clawpanel_desktop_connect_v1: true,
          x_clawpanel_desktop_connection_endpoint: `${origin}/api/v1/desktop-connections`,
        } : {}),
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(meta))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/registration-offer') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        status: 'offered',
        registration_rewards_enabled: true,
        simulation: false,
        server_time: new Date().toISOString(),
        offer: {
          amount_micro_cny: '100000',
          valid_hours: 72,
          models: [{ id: 'official/claude-sonnet-4', display_name: 'Claude Sonnet 4' }],
        },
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
      const params = new URLSearchParams(rawBody)
      revocations.push({ token: params.get('token'), hint: params.get('token_type_hint') })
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

    if (req.method === 'POST' && url.pathname === '/api/v1/devices/binding-intents') {
      const { session, dpop } = requireAuth()
      const body = JSON.parse(rawBody)
      const intentId = `intent_${crypto.randomBytes(8).toString('hex')}`
      const devId = `dev_${crypto.randomBytes(8).toString('hex')}`
      const intent = {
        intent_id: intentId,
        status: 'pending',
        display_code: 'ABCD-1234',
        expires_at: new Date(Date.now() + 120_000).toISOString(),
        poll_interval_seconds: 1,
        jwk_thumbprint: dpop.thumb,
        device_name: body.device_name,
        platform: body.platform,
        instance_kind: body.instance_kind,
        device_id: devId,
        verification_uri: `${origin}/member?binding_intent=${intentId}`,
        pollCount: 0,
        session,
      }
      intents.set(intentId, intent)
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify(intent))
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/v1/devices/binding-intents/')) {
      requireAuth()
      const id = url.pathname.split('/').pop()
      const intent = intents.get(id)
      assert.ok(intent)
      intent.pollCount += 1
      if (intent.pollCount >= 1) {
        intent.status = 'approved'
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(intent))
      return
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/v1/devices/')) {
      const { session } = requireAuth()
      session.deviceId = null
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ revoked: true }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/member/me') {
      const { session } = requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        member_id: 'mem_web_tester_01',
        status: 'active',
        email_verified: true,
        email_masked: 'u***@example.com',
        binding_required: !session.deviceId,
        device_id: session.deviceId,
        granted_scopes: session.scope.split(/\s+/),
        server_time: new Date().toISOString(),
        eligible_model_ids: ['official/claude-sonnet-4', 'official/gpt-5-mini'],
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
        effective_at: new Date().toISOString(),
        server_time: new Date().toISOString(),
        allowed_model_ids: ['official/claude-sonnet-4', 'official/gpt-5-mini'],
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
      res.end(JSON.stringify({ status: 'issued', amount_micro_cny: '100000', expires_at: new Date(Date.now() + 86400_000).toISOString() }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/wallet') {
      requireAuth()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        currency: 'CNY',
        units_per_cny: 1000000,
        credits_per_cny: 100,
        summary: { available_micro_cny: '250000', reserved_micro_cny: '0' },
        as_of: new Date().toISOString(),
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
      res.end(JSON.stringify({ from_date: '2026-12-25', to_date: '2027-01-02', timezone: 'UTC', as_of: new Date().toISOString(), days: [] }))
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

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const auth = String(req.headers.authorization || '')
      assert.ok(auth.startsWith('DPoP '))
      const token = auth.slice(5).trim()
      const sess = modelTokens.get(token) || accessTokens.get(token)
      assert.ok(sess, 'unknown token for /v1/models')
      const dpop = verifyDpop(req, htuUrl, { expectedToken: token, requireNonce: false })
      assert.equal(dpop.thumb, sess.thumb)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { id: 'official/claude-sonnet-4', display_name: 'Claude Sonnet 4', object: 'model' },
          { id: 'official/gpt-5-mini', display_name: 'GPT-5 Mini', object: 'model' },
        ],
      }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/v1/model-sessions') {
      const { session } = requireAuth()
      const reqBody = JSON.parse(rawBody)
      const mToken = `ms_${crypto.randomBytes(12).toString('hex')}`
      const allowed = Array.isArray(reqBody.requested_model_ids) && reqBody.requested_model_ids.length
        ? reqBody.requested_model_ids
        : ['official/claude-sonnet-4']
      modelTokens.set(mToken, { thumb: session.thumb, models: allowed })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        token_type: 'DPoP',
        audience: 'clawpanel-model-gateway',
        expires_in: 300,
        gateway_base_url: origin,
        device_id: session.deviceId,
        allowed_model_ids: allowed,
        access_token: mToken,
      }))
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
        const fresh = nextNonce()
        res.writeHead(401, { 'content-type': 'application/json', 'dpop-nonce': fresh })
        res.end(JSON.stringify({ error: 'use_dpop_nonce' }))
        return
      }
      assert.equal(dpop.thumb, mSess.thumb)
      const body = JSON.parse(rawBody)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl_official_1',
        object: 'chat.completion',
        model: body.model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: `Official Web reply via ${body.model}` },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
      }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found', path: url.pathname }))
  })

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${srv.address().port}`

  const approveOneConnect = async (connId, { lang = 'zh-CN', deviceId = 'dev_oneconnect_01' } = {}) => {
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

  const issueLegacyCode = (authUrlStr, { deviceId = null } = {}) => {
    const parsed = new URL(authUrlStr)
    const code = `legacy_${crypto.randomBytes(10).toString('hex')}`
    authCodes.set(code, {
      codeChallenge: parsed.searchParams.get('code_challenge'),
      thumb: parsed.searchParams.get('dpop_jkt'),
      scope: parsed.searchParams.get('scope'),
      deviceId,
    })
    const cbUrl = new URL(parsed.searchParams.get('redirect_uri'))
    cbUrl.searchParams.set('code', code)
    cbUrl.searchParams.set('state', parsed.searchParams.get('state'))
    cbUrl.searchParams.set('iss', origin)
    return cbUrl.toString()
  }

  return {
    origin,
    connections,
    revocations,
    approveOneConnect,
    issueLegacyCode,
    close: () => new Promise(resolve => {
      srv.closeAllConnections?.()
      srv.close(resolve)
    }),
  }
}

async function waitForPhase(fn, targetPhase, timeoutMs = 4000) {
  const predicate = typeof targetPhase === 'function'
    ? targetPhase
    : (snap => snap?.phase === targetPhase)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = fn()
    if (predicate(snap)) return snap
    await new Promise(r => setTimeout(r, 25))
  }
  return fn()
}

test('platform-web.js Vault 加密防篡改 + 密钥隔离 + 快照零秘密脱敏', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-pw-vault-'))
  try {
    const key1 = deriveMachineVaultKey(tmpDir, 'machine-secret-A')
    const key2 = deriveMachineVaultKey(tmpDir, 'machine-secret-B')
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const secretVault = {
      private_key_jwk: privateKey.export({ format: 'jwk' }),
      epoch: 3,
      member_id: 'mem_1',
      bound_device: 'dev_1',
      eligible_model_ids: ['official/claude-sonnet-4'],
      credential: {
        access_token: 'super-secret-access-token',
        refresh_token: 'super-secret-refresh-token',
        session_id: 'sess_1',
        expires_at: 9999999999,
      },
    }

    const encrypted = encryptVaultPayload(secretVault, key1)
    assert.equal(encrypted.alg, 'aes-256-gcm')
    assert.ok(!JSON.stringify(encrypted).includes('super-secret-access-token'))
    assert.ok(!JSON.stringify(encrypted).includes('super-secret-refresh-token'))

    const decrypted = decryptVaultPayload(encrypted, key1)
    assert.equal(decrypted.credential.access_token, 'super-secret-access-token')
    assert.throws(() => decryptVaultPayload(encrypted, key2), /platform_storage_corrupt/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('platform-web.js 完整 OneConnect PKCE 登录 -> DPoP 回环回调 -> Vault 重载 -> LocalRouter 官方直连 -> 登出', async () => {
  const mock = await startMockPlatformServer({ oneConnect: true })
  const openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-pw-one-'))
  fs.mkdirSync(path.join(openclawDir, 'clawpanel'), { recursive: true })
  const store = await openSwitchStore(openclawDir)
  const runtime = createPlatformWebRuntime({
    getOpenclawDir: () => openclawDir,
    origin: mock.origin,
    vaultSecret: 'test-vault-secret',
  })
  let router = null

  try {
    const startSnap = await runtime.dispatch('login', { deviceName: 'Web Tester', language: 'zh' })
    assert.equal(startSnap.supported, true)
    assert.equal(startSnap.phase, 'authorizing')
    assert.ok(startSnap.authorizeUrl.startsWith(`${mock.origin}/oauth/connect?connection_id=connect_`))
    assert.ok(startSnap.connection?.connection_id)

    const cb = await mock.approveOneConnect(startSnap.connection.connection_id, { lang: 'en-US' })
    assert.equal(cb.status, 200)
    assert.match(cb.headers.get('content-security-policy') || '', /sha256-/)
    assert.match(cb.html, /Authorization received/)
    assert.match(cb.html, /Return to ClawPanel to continue/)

    const boundSnap = await waitForPhase(
      () => runtime.snapshot(),
      snap => snap.phase === 'bound' && Boolean(snap.wallet?.summary?.available_micro_cny),
    )
    assert.equal(boundSnap.phase, 'bound')
    assert.equal(boundSnap.authorizeUrl, null)
    assert.equal(boundSnap.member?.email_masked, 'u***@example.com')
    assert.equal(boundSnap.wallet?.summary?.available_micro_cny, '250000')
    assert.deepEqual(boundSnap.member?.eligible_model_ids, ['official/claude-sonnet-4', 'official/gpt-5-mini'])

    // 快照严禁泄露任何私钥、令牌或模型会话密钥
    const serialized = JSON.stringify(boundSnap)
    assert.doesNotMatch(serialized, /private_key|"d":|access_token|refresh_token|"at_|"rt_/)

    // 落盘加密保险库验证 + POSIX 权限检查 + 新实例 restore 恢复
    const vaultPath = path.join(openclawDir, 'clawpanel', 'platform-vault.enc.json')
    assert.equal(fs.existsSync(vaultPath), true)
    const rawVaultText = fs.readFileSync(vaultPath, 'utf8')
    assert.doesNotMatch(rawVaultText, /super-secret|"d":|access_token|refresh_token/)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(vaultPath).mode & 0o777, 0o600)
    }

    const restoredRuntime = createPlatformWebRuntime({
      getOpenclawDir: () => openclawDir,
      origin: mock.origin,
      vaultSecret: 'test-vault-secret',
    })
    try {
      const restored = await restoredRuntime.restore()
      assert.equal(restored.phase, 'bound')
      assert.equal(restored.member?.email_masked, 'u***@example.com')

      // LocalRouter 自动识别已绑定官网通道并发起带 DPoP + DPoP-Nonce 重试的模型对话
      store.upsertAppBinding({
        appId: 'claude-code',
        routeMode: 'router',
        activeProviderId: 'clawpanel-official',
        activeModelId: 'official/claude-sonnet-4',
        failoverEnabled: true,
        failoverChain: [],
        officialFallback: false,
      })
      router = new LocalRouter(store, { platformWeb: restoredRuntime })
      const status = await router.start(0)
      const routerToken = store.getRouterSettings().token

      const modelsRes = await fetch(`${status.baseUrl}/v1/models`, {
        headers: { authorization: `Bearer ${routerToken}` },
      })
      assert.equal(modelsRes.status, 200)
      const modelsJson = await modelsRes.json()
      assert.ok(modelsJson.data.some(m => m.id === 'official/claude-sonnet-4'))

      const chatRes = await fetch(`${status.baseUrl}/app/claude-code/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': routerToken },
        body: JSON.stringify({
          model: 'claude-3-5-sonnet',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'ping official web gateway' }],
        }),
      })
      assert.equal(chatRes.status, 200)
      const chatJson = await chatRes.json()
      assert.equal(chatJson.content?.[0]?.text, 'Official Web reply via official/claude-sonnet-4')

      // 登出吊销服务器凭证并退回访客态
      const outSnap = await restoredRuntime.dispatch('logout', { localOnly: false })
      assert.equal(outSnap.phase, 'guest')
      assert.equal(outSnap.member, null)
      assert.ok(mock.revocations.length >= 1)
    } finally {
      restoredRuntime.dispose()
    }
  } finally {
    await router?.stop?.()
    store?.close?.()
    runtime.dispose()
    await mock.close()
    fs.rmSync(openclawDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})

test('platform-web.js Legacy OAuth PKCE + 设备绑定展示码 (display_code) + 解绑 (unbind)', async () => {
  const mock = await startMockPlatformServer({ oneConnect: false })
  const openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-pw-legacy-'))
  let openedUrl = null
  const runtime = createPlatformWebRuntime({
    getOpenclawDir: () => openclawDir,
    origin: mock.origin,
    vaultSecret: 'legacy-secret',
    openBrowser: url => { openedUrl = url },
  })

  try {
    const loginSnap = await runtime.dispatch('login', { deviceName: 'Legacy Web', language: 'en' })
    assert.equal(loginSnap.phase, 'authorizing')
    assert.ok(openedUrl && openedUrl.includes('/oauth/authorize'))

    const cb1 = await fetch(mock.issueLegacyCode(openedUrl), { headers: { Origin: mock.origin } })
    assert.equal(cb1.status, 200)

    const loggedInSnap = await waitForPhase(() => runtime.snapshot(), 'logged_in')
    assert.equal(loggedInSnap.phase, 'logged_in')

    openedUrl = null
    const bindSnap = await runtime.dispatch('bind', { deviceName: 'Legacy Web', language: 'en' })
    assert.equal(bindSnap.phase, 'binding')
    assert.equal(bindSnap.binding?.display_code, 'ABCD-1234')
    assert.ok(bindSnap.authorizeUrl.includes('binding_intent='))

    await waitForPhase(
      () => runtime.snapshot(),
      snap => snap.phase === 'reauthorizing' && Boolean(snap.authorizeUrl),
      3000,
    )
    assert.ok(runtime.snapshot().authorizeUrl?.includes('/oauth/authorize'))
    const devId = runtime.snapshot().binding?.device_id
    const cb2 = await fetch(mock.issueLegacyCode(runtime.snapshot().authorizeUrl, { deviceId: devId }), {
      headers: { Origin: mock.origin },
    })
    assert.equal(cb2.status, 200)

    const boundSnap = await waitForPhase(
      () => runtime.snapshot(),
      snap => snap.phase === 'bound' && Boolean(snap.updatedAt),
    )
    assert.equal(boundSnap.phase, 'bound')
    assert.equal(boundSnap.member?.device_id, devId)

    const unboundSnap = await runtime.dispatch('unbind')
    assert.equal(unboundSnap.phase, 'guest')
    assert.equal(unboundSnap.member, null)
  } finally {
    runtime.dispose()
    await mock.close()
    fs.rmSync(openclawDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})

test('dev-api.js /__api/platform_* HTTP 接口完整挂载并支持 Web 端登录 -> 绑定 -> 登出', async () => {
  const mock = await startMockPlatformServer({ oneConnect: true })
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-pw-devapi-'))
  fs.mkdirSync(path.join(fakeHome, '.openclaw', 'clawpanel'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.openclaw', 'clawpanel.json'), JSON.stringify({ ignoreRisk: true }), 'utf8')
  const devApiUrl = pathToFileURL(path.join(ROOT, 'scripts', 'dev-api.js')).href

  const script = `
    import assert from 'node:assert/strict'
    import http from 'node:http'
    import { _initApi, _apiMiddleware, _disposeSwitchRuntime, _disposePlatformWeb } from ${JSON.stringify(devApiUrl)}
    _initApi()
    const srv = http.createServer((req, res) => _apiMiddleware(req, res, () => { res.statusCode = 404; res.end() }))
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const call = async (cmd, body = {}) => {
      const r = await fetch(\`http://127.0.0.1:\${srv.address().port}/__api/\${cmd}\`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify(body),
      })
      assert.equal(r.status, 200, \`\${cmd} returned \${r.status}\`)
      return r.json()
    }
    try {
      const offer = await call('platform_public_benefits')
      assert.equal(offer.registrationOffer.status, 'offered')

      const s0 = await call('platform_snapshot')
      assert.equal(s0.supported, true)
      assert.equal(s0.phase, 'guest')

      const s1 = await call('platform_login', { language: 'zh' })
      assert.equal(s1.phase, 'authorizing')
      assert.ok(s1.connection?.connection_id)

      const memberOpen = await call('platform_open_member', { section: 'referrals' })
      assert.equal(memberOpen.opened, true)
      assert.match(memberOpen.url, /\\/member#referrals$/)

      const sCancel = await call('platform_login_cancel')
      assert.equal(sCancel.phase, 'guest')

      // 重新发起并通知父测试批准
      const s2 = await call('platform_login', { language: 'zh' })
      process.stdout.write(JSON.stringify({ readyConnId: s2.connection.connection_id }) + '\\n')

      // 轮询直到通过测试脚本的外部回环回调完成绑定
      let snap = s2
      for (let i = 0; i < 60 && snap.phase !== 'bound'; i++) {
        await new Promise(r => setTimeout(r, 30))
        snap = await call('platform_snapshot')
      }
      assert.equal(snap.phase, 'bound')
      assert.equal(snap.member.email_masked, 'u***@example.com')

      const models = await call('platform_models', {})
      assert.ok(models.data.some(m => m.id === 'official/claude-sonnet-4'))

      const loggedOut = await call('platform_logout', { localOnly: false })
      assert.equal(loggedOut.phase, 'guest')
    } finally {
      srv.closeAllConnections?.()
      await new Promise(resolve => srv.close(resolve))
      await _disposePlatformWeb()
      await _disposeSwitchRuntime()
    }
    process.exit(0)
  `

  try {
    const { spawn } = await import('node:child_process')
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          CLAWPANEL_PLATFORM_ORIGIN: mock.origin,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      let stdoutBuf = ''
      let approved = false
      child.stderr.on('data', d => { stderr += d.toString() })
      child.stdout.on('data', async d => {
        stdoutBuf += d.toString()
        const lines = stdoutBuf.split(/\r?\n/)
        stdoutBuf = lines.pop() || ''
        const line = lines.find(l => l.includes('readyConnId'))
        if (line && !approved) {
          approved = true
          try {
            const { readyConnId } = JSON.parse(line.trim())
            const cb = await mock.approveOneConnect(readyConnId)
            assert.equal(cb.status, 200)
          } catch (err) {
            reject(err)
          }
        }
      })
      child.on('exit', code => {
        if (code === 0) resolve()
        else reject(new Error(`child exited ${code}: ${stderr}`))
      })
    })
  } finally {
    await mock.close()
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

function installMinimalBrowserDom() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    fetch: globalThis.fetch,
    CustomEvent: globalThis.CustomEvent,
    location: globalThis.location,
  }

  const storage = () => {
    const map = new Map()
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
      clear: () => map.clear(),
    }
  }
  const ls = storage()
  const ss = storage()
  const winListeners = new Map()
  const docListeners = new Map()
  const openedUrls = []

  class MockElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this._html = ''
      this.className = ''
      this.dataset = {}
      this.attributes = new Map()
      this.listeners = new Map()
      this.isConnected = true
      this.disabled = false
      this.open = false
      this.classList = {
        set: new Set(),
        toggle: (name, force) => {
          if (force === undefined) {
            this.classList.set.has(name) ? this.classList.set.delete(name) : this.classList.set.add(name)
          } else if (force) this.classList.set.add(name)
          else this.classList.set.delete(name)
        },
        add: (...names) => names.forEach(n => this.classList.set.add(n)),
        remove: (...names) => names.forEach(n => this.classList.set.delete(n)),
        contains: name => this.classList.set.has(name),
      }
    }
    set innerHTML(v) { this._html = String(v ?? '') }
    get innerHTML() { return this._html }
    setAttribute(k, v) { this.attributes.set(k, String(v)) }
    getAttribute(k) { return this.attributes.get(k) }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type)
      if (list) this.listeners.set(type, list.filter(f => f !== fn))
    }
    querySelector(sel) {
      if (sel === '[data-sw-official-hero-slot]' && this._html.includes('data-sw-official-hero-slot')) {
        if (!this._heroSlot) this._heroSlot = new MockElement('div')
        return this._heroSlot
      }
      if (sel === '#sw-router-body') {
        if (!this._routerBody) this._routerBody = new MockElement('div')
        return this._routerBody
      }
      if (sel === '#sw-apps-root') {
        if (!this._appsRoot) this._appsRoot = new MockElement('div')
        return this._appsRoot
      }
      if (sel === '[data-platform-account]') {
        if (!this._platformBtn) this._platformBtn = new MockElement('button')
        return this._platformBtn
      }
      return null
    }
    querySelectorAll() { return [] }
    appendChild(child) { return child }
    remove() {}
    focus() {}
    contains() { return false }
    click() {}
    closest() { return null }
  }

  const bodyEl = new MockElement('body')
  const loc = { hash: '#/apps', origin: 'http://127.0.0.1:1420', pathname: '/', href: 'http://127.0.0.1:1420/#/apps' }

  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail }
  }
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
    openedUrls,
    matchMedia: () => ({ matches: false }),
    open: (url, target, rel) => { openedUrls.push({ url, target, rel }); return null },
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, [])
      winListeners.get(t).push(fn)
    },
    removeEventListener: (t, fn) => {
      if (winListeners.has(t)) winListeners.set(t, winListeners.get(t).filter(f => f !== fn))
    },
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
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, [])
      docListeners.get(t).push(fn)
    },
    removeEventListener: (t, fn) => {
      if (docListeners.has(t)) docListeners.set(t, docListeners.get(t).filter(f => f !== fn))
    },
  }

  return {
    openedUrls,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k]
        else if (k === 'navigator') Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true })
        else globalThis[k] = v
      }
    },
  }
}

test('Web 模式前端 (platform-account / sidebar / account / router / apps / drawer) 完整可见、引导与轮询', async () => {
  const dom = installMinimalBrowserDom()
  const vite = await createViteServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'silent',
  })

  try {
    let phaseState = 'guest'
    let snapshotPollCount = 0
    const mockAuthorizeUrl = 'https://claw.qt.cool/oauth/connect?connection_id=connect_demo_1234567890'
    globalThis.fetch = async url => {
      const cmd = String(url).split('/__api/').pop()
      let payload = {}
      if (cmd === 'platform_public_benefits') {
        payload = { registrationOffer: { status: 'not_open', registration_rewards_enabled: false, simulation: false, offer: null } }
      } else if (cmd === 'platform_snapshot' || cmd === 'platform_restore') {
        if (cmd === 'platform_snapshot' && phaseState === 'authorizing') {
          snapshotPollCount += 1
          if (snapshotPollCount >= 1) phaseState = 'bound'
        }
        payload = phaseState === 'bound'
          ? {
              supported: true,
              epoch: 3,
              phase: 'bound',
              authorizeUrl: null,
              member: { member_id: 'mem_web', email_masked: 'w***@qt.cool', eligible_model_ids: ['official/claude-sonnet-4'], plan_id: 'pro', plan_display_name: 'Pro' },
              wallet: { summary: { available_micro_cny: '320000', reserved_micro_cny: '0' } },
              entitlements: { control_state: 'active' },
              models: { data: [{ id: 'official/claude-sonnet-4' }] },
              pendingRequests: [],
            }
          : phaseState === 'authorizing'
            ? {
                supported: true,
                epoch: 2,
                phase: 'authorizing',
                authorizeUrl: mockAuthorizeUrl,
                connection: { connection_id: 'connect_demo_1234567890', status: 'pending', expires_at: new Date(Date.now() + 60_000).toISOString(), poll_interval_seconds: 5 },
                member: null,
                pendingRequests: [],
              }
            : { supported: true, epoch: 1, phase: 'guest', member: null, pendingRequests: [] }
      } else if (cmd === 'platform_login') {
        phaseState = 'authorizing'
        payload = {
          supported: true,
          epoch: 2,
          phase: 'authorizing',
          authorizeUrl: mockAuthorizeUrl,
          connection: { connection_id: 'connect_demo_1234567890', status: 'pending', expires_at: new Date(Date.now() + 60_000).toISOString(), poll_interval_seconds: 5 },
          member: null,
          pendingRequests: [],
        }
      } else if (cmd === 'switch_apps_status') {
        payload = {
          apps: [{ id: 'claude-code', name: 'Claude Code', kind: 'cli', installed: true, capabilities: { provider: true }, binding: {} }],
          router: { running: false, port: 18799, today: { requests: 0, estimatedCostUsd: 0 } },
        }
      } else if (cmd === 'switch_providers_list') {
        payload = { providers: [{ id: 'custom-1', name: 'Custom Provider', protocol: 'openai-completions', enabled: true, models: [] }] }
      } else if (cmd === 'switch_list_provider_presets') {
        payload = { presets: [], balanceTemplates: [] }
      } else if (cmd === 'switch_accounts_list') {
        payload = { services: [], accounts: [], live: {} }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      }
    }

    const platformAccountMod = await vite.ssrLoadModule('/src/lib/platform-account.js')
    await platformAccountMod.initPlatformAccount()
    assert.equal(platformAccountMod.isPlatformSupported(), true)
    assert.equal(platformAccountMod.getPlatformAccount().phase, 'guest')

    // 1. 侧边栏（Web 访客态）：始终显示「登录绑定官网」与「免配 Key 用官方模型通道」
    const sidebarMod = await vite.ssrLoadModule('/src/components/sidebar.js')
    const aside = document.createElement('aside')
    sidebarMod.renderSidebar(aside)
    assert.match(aside.innerHTML, /data-platform-account/)
    assert.match(aside.innerHTML, /data-invitation-entry/)
    assert.match(aside.innerHTML, /登录绑定官网/)
    assert.match(aside.innerHTML, /免配 Key 用官方模型通道/)

    // 2. Render Web mode UI views directly via Vite SSR
    const accountMod = await vite.ssrLoadModule('/src/pages/account.js')
    const routerMod = await vite.ssrLoadModule('/src/pages/router.js')
    const appsMod = await vite.ssrLoadModule('/src/pages/apps.js')

    // 访客态 #/account 渲染登录引导按钮（绝不退回 desktopOnly）
    const accountPageGuest = accountMod.render()
    assert.match(accountPageGuest.innerHTML, /data-platform-action="login"/)
    assert.doesNotMatch(accountPageGuest.innerHTML, /官方账户服务暂未连接/)
    accountMod.cleanup()

    // 3. 发起 Web 登录 -> 获取 authorizeUrl + account 页显示直达授权链接 + 1.5s 自动轮询直至 bound
    await platformAccountMod.platformAccountAction('login')
    assert.equal(platformAccountMod.getPlatformAccount().phase, 'authorizing')
    assert.equal(platformAccountMod.getPlatformAccount().authorizeUrl, mockAuthorizeUrl)

    const accountPageAuth = accountMod.render()
    assert.match(accountPageAuth.innerHTML, /data-platform-authorize-link/)
    assert.ok(accountPageAuth.innerHTML.includes(mockAuthorizeUrl))
    accountMod.cleanup()

    await new Promise(r => setTimeout(r, 1750))
    assert.equal(platformAccountMod.getPlatformAccount().phase, 'bound')
    assert.equal(platformAccountMod.getPlatformAccount().member?.email_masked, 'w***@qt.cool')

    // Bound 态侧边栏 + #/account + #/router + #/apps 均正确更新并支持绑定态功能
    sidebarMod.renderSidebar(aside)
    assert.match(aside.innerHTML, /w\*\*\*@qt\.cool/)
    assert.match(aside.innerHTML, /余额 32 积分/)

    const accountPageBound = accountMod.render()
    assert.match(accountPageBound.innerHTML, /w\*\*\*@qt\.cool/)
    assert.match(accountPageBound.innerHTML, /data-platform-open-apps/)
    accountMod.cleanup()
    routerMod.cleanup?.()
    appsMod.cleanup?.()

    // 4. 验证 #/router、#/apps 与 drawer 源码及 UI 结构在 Web 模式下完整打通
    const readSrc = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const accountSrc = readSrc('src/pages/account.js')
    assert.match(accountSrc, /state\.supported === false/)
    assert.match(accountSrc, /data-platform-authorize-link/)
    assert.match(accountSrc, /window\.open\(latest\.authorizeUrl/)

    const routerSrc = readSrc('src/pages/router.js')
    assert.match(routerSrc, /loginAndBindOfficial/)
    assert.doesNotMatch(routerSrc, /visitOfficialSite/)

    const appsSrc = readSrc('src/pages/apps.js')
    assert.match(appsSrc, /id="sw-apps-official-cta"/)
    assert.match(appsSrc, /id="btn-apps-official-login"/)
    assert.doesNotMatch(appsSrc, /const account = isTauriRuntime\(\) \? getPlatformAccount\(\) : null/)

    const drawerSrc = readSrc('src/components/app-config-drawer.js')
    assert.match(drawerSrc, /loginBindOfficialArrow/)
    assert.doesNotMatch(drawerSrc, /officialWebsiteBtn/)
  } finally {
    await vite.close()
    dom.restore()
  }
})
