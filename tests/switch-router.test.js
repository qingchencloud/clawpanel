import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { LocalRouter } from '../scripts/switch/router.js'
import { CircuitBreakerRegistry } from '../scripts/switch/circuit-breaker.js'
import { decodeRequestToIr, encodeIrToRequest, decodeResponseToIr, encodeIrToResponse } from '../scripts/switch/wire-codec.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const codecFixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'switch', 'wire-codec-cases.json'), 'utf8')
)

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler)
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => srv.close(() => r())),
      })
    })
  })
}

test('CircuitBreaker 3 态转换与冷却指数退避不变量', () => {
  const cb = new CircuitBreakerRegistry({ threshold: 2, cooldownSecs: 10 })
  assert.equal(cb.canAttempt('p1', 1000), true)
  cb.recordFailure('p1', { nowMs: 1000 })
  assert.equal(cb.canAttempt('p1', 1001), true)
  cb.recordFailure('p1', { nowMs: 1001 })
  // 达到阈值 -> Open
  assert.equal(cb.canAttempt('p1', 5000), false)
  // 冷却到期 -> HalfOpen，严格仅放行 1 个探测请求
  assert.equal(cb.canAttempt('p1', 12000), true)
  assert.equal(cb.canAttempt('p1', 12001), false)
  // 探测失败 -> Open + 指数退避 20s
  cb.recordFailure('p1', { nowMs: 12050 })
  assert.equal(cb.canAttempt('p1', 25000), false)
  assert.equal(cb.canAttempt('p1', 33000), true)
  // 探测成功 -> Closed
  cb.recordSuccess('p1', 33050)
  assert.equal(cb.snapshot(33050).p1.state, 'closed')
})

test('WireCodec 黄金夹具：Anthropic <-> OpenAI Chat（含工具调用）与 Responses 转换', () => {
  const tc1 = codecFixture.anthropicToOpenAiChatWithTools
  const irReq = decodeRequestToIr(tc1.inboundProtocol, tc1.request)
  const upstreamReq = encodeIrToRequest(tc1.upstreamProtocol, irReq)
  assert.equal(upstreamReq.messages[0].role, 'system')
  assert.equal(upstreamReq.messages[2].tool_calls[0].function.name, 'read_file')
  assert.equal(upstreamReq.messages[3].role, 'tool')
  assert.equal(upstreamReq.messages[3].tool_call_id, 'toolu_01')

  const irResp = decodeResponseToIr(tc1.upstreamProtocol, tc1.upstreamResponse)
  const clientResp = encodeIrToResponse(tc1.inboundProtocol, irResp)
  assert.equal(clientResp.type, 'message')
  assert.equal(clientResp.stop_reason, 'tool_use')
  assert.equal(clientResp.content.find(b => b.type === 'tool_use').name, 'read_file')
  assert.equal(clientResp.usage.input_tokens, 120)
  assert.equal(clientResp.usage.output_tokens, 45)

  const tc2 = codecFixture.responsesToOpenAiChat
  const ir2 = decodeRequestToIr(tc2.inboundProtocol, tc2.request)
  const up2 = encodeIrToRequest(tc2.upstreamProtocol, ir2)
  assert.equal(up2.messages[0].content, 'Be direct.')
  const resp2 = encodeIrToResponse(tc2.inboundProtocol, decodeResponseToIr(tc2.upstreamProtocol, tc2.upstreamResponse))
  assert.equal(resp2.output_text, 'Fixed.')
})

test('LocalRouter 端到端：429 自动 Failover + Anthropic->OpenAI 实时流式翻译 + >2MB 大请求体 + 记账', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-router-'))
  const failingUpstream = await startMockServer((req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'rate limited' } }))
  })
  let receivedBytes = 0
  const okUpstream = await startMockServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      receivedBytes = buf.length
      const body = JSON.parse(buf.toString('utf8'))
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'c1', model: body.model, choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'c1', model: body.model, choices: [{ index: 0, delta: { content: 'Switch!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 12 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'c2',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Big payload ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 200, completion_tokens: 10 },
        }))
      }
    })
  })

  const store = await openSwitchStore(dir)
  const router = new LocalRouter(store)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-bad',
      name: '故障主站',
      protocol: 'openai-completions',
      baseUrl: `${failingUpstream.url}/v1`,
      apiKey: 'sk-bad',
      models: [{ id: 'deepseek-chat' }],
      defaultModel: 'deepseek-chat',
    }, null, 10))
    store.upsertProvider(normalizeProviderInput({
      id: 'p-good',
      name: '健康备站',
      protocol: 'openai-completions',
      baseUrl: `${okUpstream.url}/v1`,
      apiKey: 'sk-good',
      models: [{ id: 'deepseek-chat' }],
      defaultModel: 'deepseek-chat',
    }, null, 20))
    store.upsertAppBinding({
      appId: 'claude-code',
      routeMode: 'router',
      activeProviderId: 'p-bad',
      activeModelId: 'deepseek-chat',
      tierModels: { sonnet: 'deepseek-chat' },
      failoverChain: ['p-good'],
      failoverEnabled: true,
      officialFallback: false,
    })

    const status = await router.start(0)
    const token = store.getRouterSettings().token

    // 1. Anthropic SSE 请求 -> 主站 429 自动 Failover 到备站 OpenAI -> 翻译回 Anthropic SSE
    const resp1 = await fetch(`${status.baseUrl}/app/claude-code/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    assert.equal(resp1.status, 200)
    assert.equal(resp1.headers.get('x-clawpanel-provider'), 'p-good')
    assert.equal(resp1.headers.get('x-clawpanel-failover'), 'true')
    const sseText = await resp1.text()
    assert.match(sseText, /event: message_start/)
    assert.match(sseText, /Hello /)
    assert.match(sseText, /Switch!/)
    assert.match(sseText, /event: message_stop/)

    // 2. >2MB 请求体直通验证（绕过老代理 1MB 限制）
    const bigText = 'A'.repeat(2_200_000)
    const resp2 = await fetch(`${status.baseUrl}/app/claude-code/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: false,
        messages: [{ role: 'user', content: bigText }],
      }),
    })
    assert.equal(resp2.status, 200)
    assert.ok(receivedBytes > 2_200_000, '应完整透传 >2MB 请求体')

    // 3. 拒绝带浏览器 Origin 的跨站调用
    const resp3 = await fetch(`${status.baseUrl}/app/claude-code/v1/models`, {
      headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' },
    })
    assert.equal(resp3.status, 403)

    // 4. 验证流量记账
    const traffic = store.queryTraffic({ appId: 'claude-code' })
    assert.equal(traffic.items.length, 2)
    assert.equal(traffic.today.requests, 2)
    assert.equal(traffic.today.failoverCount, 2)
    assert.ok(traffic.today.inputTokens >= 250)
  } finally {
    await router.stop()
    store.close()
    await failingUpstream.close()
    await okUpstream.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
