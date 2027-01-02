import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { CircuitBreakerRegistry } from '../scripts/switch/circuit-breaker.js'
import {
  rectifyRequest,
  detectFake200InSseChunk,
  defaultModelPricing,
  isExplicitNonThinkingModel,
} from '../scripts/switch/rectifier.js'
import {
  decodeRequestToIr,
  encodeIrToRequest,
  decodeResponseToIr,
  SseUsageSniffer,
  CrossProtocolSseTranslator,
} from '../scripts/switch/wire-codec.js'
import { probeProvider, streamCheckProvider } from '../scripts/switch/probe.js'
import { LocalRouter } from '../scripts/switch/router.js'

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler)
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => {
          srv.closeAllConnections?.()
          return new Promise(r => srv.close(() => r()))
        },
      })
    })
  })
}

function rawHttpRequest({ port, method = 'POST', path: reqPath, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('CircuitBreaker 惰性单站抢锁、租约防误释放、不推迟 openUntilMs 与错误脱敏', () => {
  const cb = new CircuitBreakerRegistry({ threshold: 1, cooldownSecs: 10 })
  cb.recordFailure('p1', { nowMs: 1000, error: 'err' })
  cb.recordFailure('p2', { nowMs: 1000, error: 'err' })

  // peekCanAttempt 不得产生任何抢锁副作用
  assert.equal(cb.peekCanAttempt('p1', 12000), true)
  assert.equal(cb.peekCanAttempt('p2', 12000), true)
  assert.equal(cb.isProbeInFlight('p1'), false)
  assert.equal(cb.isProbeInFlight('p2'), false)

  // 仅对实际尝试的 p1 抢占探测租约，p2 绝不产生 probeInFlight 死锁
  const acq1 = cb.tryAcquireAttempt('p1', 12000)
  assert.equal(acq1.allowed, true)
  assert.ok(acq1.leaseId > 0)
  assert.equal(cb.isProbeInFlight('p1'), true)
  assert.equal(cb.isProbeInFlight('p2'), false)
  assert.equal(cb.hasAnyProbeInFlight(['p1', 'p2']), true)

  // 中途取消释放后可重新抢锁，且旧租约不得误释放新租约
  cb.releaseProbe('p1', acq1.leaseId)
  assert.equal(cb.isProbeInFlight('p1'), false)
  const acq2 = cb.tryAcquireAttempt('p1', 12001)
  assert.equal(acq2.allowed, true)
  cb.releaseProbe('p1', acq1.leaseId)
  assert.equal(cb.isProbeInFlight('p1'), true)

  // HalfOpen 失败指数退避至 20s -> openUntilMs = 32050
  cb.recordFailure('p1', { nowMs: 12050, error: 'https://bad.test?key=AIzaSySecretKey1234567890' })
  assert.ok(!cb.snapshot(12050).p1.lastError.includes('AIzaSySecret'))

  // Open 期间强制放行失败不得推迟 openUntilMs (32050) 或清零 backoffStep
  cb.recordFailure('p1', { nowMs: 25000, error: 'still down' })
  assert.equal(cb.tryAcquireAttempt('p1', 31000).allowed, false)
  const acq3 = cb.tryAcquireAttempt('p1', 32050)
  assert.equal(acq3.allowed, true)
  cb.recordFailure('p1', { nowMs: 32100, error: 'down again' })
  assert.equal(cb.tryAcquireAttempt('p1', 70000).allowed, false)
  assert.equal(cb.tryAcquireAttempt('p1', 72100).allowed, true)
})

test('Rectifier 顶层 thinking 同步剔除、tool_result 内嵌图片剥离、非思考模型与精准计费', () => {
  const anth = {
    model: 'claude-sonnet-4-5',
    thinking: { type: 'enabled', budget_tokens: 2048 },
    messages: [
      { role: 'developer', content: 'Verify everything.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'unsigned' },
          { type: 'tool_use', id: 'tu_1', name: 'read', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: [
              { type: 'text', text: 'snap' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
            ],
          },
        ],
      },
    ],
  }
  const { body: anthOut, changed } = rectifyRequest('anthropic-messages', anth, { stripImages: true })
  assert.equal(changed, true)
  assert.equal(anthOut.thinking, undefined)
  assert.match(anthOut.system, /Verify everything\./)
  assert.equal(anthOut.messages[1].content[0].content[1].text, '[Unsupported Image]')

  assert.equal(isExplicitNonThinkingModel('gpt-4o'), true)
  assert.equal(isExplicitNonThinkingModel('o3'), false)
  const { body: oaiNon } = rectifyRequest('openai-completions', {
    model: 'gpt-4o',
    reasoning_effort: 'high',
    messages: [
      { role: 'user', content: 'u1' },
      { role: 'system', content: 'sys mid' },
      { role: 'user', content: 'u2' },
    ],
  })
  assert.equal(oaiNon.reasoning_effort, undefined)
  assert.equal(oaiNon.messages[0].role, 'system')
  assert.equal(oaiNon.messages.length, 2)

  // WHATWG 多行 data: 伪 200 错误检测与密钥脱敏
  const fakeMulti = 'data: {"error":\ndata: {"message":"bad https://x.test?key=AIzaSyLeakTest1234567890"}}\n\n'
  const fakeErr = detectFake200InSseChunk(fakeMulti)
  assert.ok(fakeErr)
  assert.ok(!fakeErr.includes('AIzaSyLeakTest'))

  // 禁止以冒号误判免费模型：OpenRouter :thinking / Bedrock :0 / ft: 必须正常计费
  assert.equal(defaultModelPricing('ollama/qwen3:32b').input, 0)
  assert.equal(defaultModelPricing('meta-llama/llama-3.3-70b:free').input, 0)
  assert.ok(defaultModelPricing('anthropic/claude-sonnet-4:thinking').input > 0)
  assert.ok(defaultModelPricing('us.anthropic.claude-sonnet-4-20250514-v1:0').input > 0)
  assert.ok(defaultModelPricing('ft:gpt-4o-2024-08-06:org::123').input > 0)
})

test('WireCodec 四协议多模态图片、tool_result.isError、Responses 推理流与 Gemini thoughts 计费', () => {
  const anthImg = {
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'developer', content: 'Vision sys.' },
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' } },
          { type: 'image', source: { type: 'url', url: 'https://cdn.example/a.jpg' } },
        ],
      },
    ],
  }
  const irImg = decodeRequestToIr('anthropic-messages', anthImg)
  assert.equal(irImg.system, 'Vision sys.')
  const oaiImg = encodeIrToRequest('openai-completions', irImg)
  assert.equal(oaiImg.messages[1].content[0].image_url.url, 'data:image/png;base64,iVBORw==')
  assert.equal(oaiImg.messages[1].content[1].image_url.url, 'https://cdn.example/a.jpg')
  const gemImg = encodeIrToRequest('google-generative-ai', irImg)
  assert.equal(gemImg.contents[0].parts[0].inlineData.data, 'iVBORw==')
  assert.equal(gemImg.contents[0].parts[1].fileData.fileUri, 'https://cdn.example/a.jpg')
  const respImg = encodeIrToRequest('openai-responses', decodeRequestToIr('openai-completions', oaiImg))
  assert.equal(respImg.input[0].content[0].image_url, 'data:image/png;base64,iVBORw==')

  // Gemini thoughtsTokenCount 计入输出 & 尾包 0 不覆盖首包 inputTokens
  const gemUsage = decodeResponseToIr('google-generative-ai', {
    candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, thoughtsTokenCount: 35 },
  }).usage
  assert.equal(gemUsage.inputTokens, 100)
  assert.equal(gemUsage.outputTokens, 60)

  const gemSse = new SseUsageSniffer('google-generative-ai')
  gemSse.pushBytes(Buffer.from('data: {"usageMetadata":{"promptTokenCount":88,"candidatesTokenCount":10,"thoughtsTokenCount":12}}\n\n'))
  gemSse.pushBytes(Buffer.from('data: {"usageMetadata":{"promptTokenCount":0,"candidatesTokenCount":15,"thoughtsTokenCount":15}}\n\n'))
  gemSse.finish()
  assert.equal(gemSse.usage.inputTokens, 88)
  assert.equal(gemSse.usage.outputTokens, 30)

  // Anthropic -> Responses 推理流（item_id/output_index/summary_index）及 start.input 提取
  const anthToResp = new CrossProtocolSseTranslator('anthropic-messages', 'openai-responses', 'o3')
  const rOut = [
    ...anthToResp.push('data: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":50}}}\n\n'),
    ...anthToResp.push('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n'),
    ...anthToResp.push('data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}\n\n'),
    ...anthToResp.push('data: {"type":"content_block_stop","index":0}\n\n'),
    ...anthToResp.push('data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_1","name":"ls","input":{"p":"."}}}\n\n'),
    ...anthToResp.push('data: {"type":"content_block_stop","index":1}\n\n'),
    ...anthToResp.push('data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}\n\n'),
    ...anthToResp.finish(),
  ].join('')
  assert.match(rOut, /"type":"reasoning"/)
  assert.match(rOut, /response\.reasoning_summary_text\.delta/)
  assert.match(rOut, /"summary_index":0/)
  assert.ok(rOut.includes('\\"p\\":\\".\\"'))

  // Responses 多工具块转 Anthropic：严格先 stop 再开新块 + 透传流中错误
  const respToAnth = new CrossProtocolSseTranslator('openai-responses', 'anthropic-messages', 'claude-sonnet-4-5')
  const aOut = [
    ...respToAnth.push('data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"c1","name":"f1"}}\n\n'),
    ...respToAnth.push('data: {"type":"response.function_call_arguments.done","call_id":"c1","arguments":"{\\"a\\":1}"}\n\n'),
    ...respToAnth.push('data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"c2","name":"f2"}}\n\n'),
    ...respToAnth.push('data: {"type":"response.function_call_arguments.done","call_id":"c2","arguments":"{\\"b\\":2}"}\n\n'),
    ...respToAnth.push('event: error\ndata: {"type":"error","error":{"message":"mid error"}}\n\n'),
    ...respToAnth.finish(),
  ].join('')
  assert.ok(aOut.includes('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}'))
  assert.equal(respToAnth.streamError, 'mid error')
})

test('Probe 使用 x-goog-api-key、脱敏错误并支持 Web DPoP 官方通道流式测活', async () => {
  const captured = []
  const up = await startMockServer((req, res) => {
    captured.push({ url: req.url, key: req.headers['x-goog-api-key'] || '' })
    if (req.url === '/v1beta/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }] }))
      return
    }
    res.writeHead(401, { 'Content-Type': 'text/plain' })
    res.end('invalid AIzaSyProbeLeak1234567890123456')
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-probe-kernel-'))
  const store = await openSwitchStore(dir)
  try {
    const gem = normalizeProviderInput({
      id: 'gem-p',
      name: 'Gemini',
      protocol: 'google-generative-ai',
      baseUrl: `${up.url}/v1beta`,
      apiKey: '  AIzaSyProbeValid12345678901234  ',
      models: ['gemini-2.5-pro'],
      defaultModel: 'gemini-2.5-pro',
    }, null, 10)
    store.upsertProvider(gem)

    const pRes = await probeProvider(gem, { store })
    assert.equal(pRes.ok, true)
    const sRes = await streamCheckProvider(store, { providerId: 'gem-p' })
    assert.equal(sRes.ok, false)
    assert.ok(!sRes.error.includes('AIzaSyProbe'))
    for (const item of captured) {
      assert.ok(!item.url.includes('key='), `Gemini 探测 URL 不应拼 ?key=: ${item.url}`)
      assert.equal(item.key, 'AIzaSyProbeValid12345678901234')
    }

    // 验证 Web DPoP 官方通道流式测活
    const fakeStore = {
      openclawDir: dir,
      getProvider: () => null,
    }
    let dpopCalled = false
    const mockPlatformWeb = {
      getOfficialRouterProvider: () => ({
        id: 'clawpanel-official',
        name: 'ClawPanel 官方通道',
        protocol: 'openai-completions',
        baseUrl: 'https://official.example/v1',
        authMode: 'platform_dpop',
        models: [{ id: 'official/deepseek-v3' }],
        defaultModel: 'official/deepseek-v3',
        _platformWeb: {
          dispatchOfficialChat: async () => {
            dpopCalled = true
            return new Response(
              'data: {"choices":[{"delta":{"content":"DPoP-OK"}}]}\n\ndata: [DONE]\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } }
            )
          },
        },
      }),
    }
    const offRes = await streamCheckProvider(fakeStore, {
      providerId: 'clawpanel-official',
      modelId: 'official/deepseek-v3',
      platformWeb: mockPlatformWeb,
    })
    assert.equal(dpopCalled, true)
    assert.equal(offRes.ok, true)
    assert.equal(offRes.preview, 'DPoP-OK')
  } finally {
    store?.close?.()
    await up.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('LocalRouter 红队：DNS Rebinding、Fail-Closed 鉴权、SSRF、503 并发防击穿、断流止损与非流式长超时', async () => {
  const seen = { gemUrls: [], gemKeys: [], oaiBetas: [], upAborts: 0, slowHits: 0, p2Hits: 0 }
  let upstreamMode = 'normal'
  const upstream = await startMockServer((req, res) => {
    if (req.url.startsWith('/v1beta/models/')) {
      seen.gemUrls.push(req.url)
      seen.gemKeys.push(req.headers['x-goog-api-key'] || '')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: {"candidates":[{"content":{"parts":[{"text":"gem-live"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":4,"thoughtsTokenCount":6}}\n\n')
          res.end()
        }
      }, 30)
      return
    }
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      seen.oaiBetas.push(req.headers['anthropic-beta'] || null)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (req.url.startsWith('/p2/')) {
        seen.p2Hits += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ id: 'p2', choices: [{ message: { role: 'assistant', content: 'p2-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }))
        return
      }
      if (upstreamMode === 'fail-open') {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'trigger open' } }))
        return
      }
      if (upstreamMode === 'slow-probe') {
        seen.slowHits += 1
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }))
          }
        }, 400)
        res.on('close', () => {
          if (!res.writableFinished) {
            clearTimeout(t)
            seen.upAborts += 1
          }
        })
        return
      }
      if (upstreamMode === 'hang-abort') {
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end('{}')
          }
        }, 4000)
        res.on('close', () => {
          if (!res.writableFinished) {
            clearTimeout(t)
            seen.upAborts += 1
          }
        })
        return
      }
      if (body.stream === false && body.model === 'slow-nonstream') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ id: 'ns', choices: [{ message: { role: 'assistant', content: 'slow-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }))
        }, 5150)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'o1', choices: [{ message: { role: 'assistant', content: 'oai-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }))
    })
  })

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-router-kernel-'))
  const store = await openSwitchStore(dir)
  const router = new LocalRouter(store)
  try {
    store.setMetaJson('router_rectifier', { enabled: true, firstByteTimeoutSecs: 5, streamIdleTimeoutSecs: 15 })
    store.upsertProvider(normalizeProviderInput({
      id: 'p-gem',
      name: 'Gem',
      protocol: 'google-generative-ai',
      baseUrl: `${upstream.url}/v1beta`,
      apiKey: '  AIzaSyNodeGemKey1234567890  ',
      models: [{ id: 'gemini-2.5-pro' }],
      defaultModel: 'gemini-2.5-pro',
    }, null, 10))
    store.upsertProvider(normalizeProviderInput({
      id: 'p-oai',
      name: 'OAI',
      protocol: 'openai-completions',
      baseUrl: `${upstream.url}/v1`,
      apiKey: 'sk-node-oai',
      models: [{ id: 'slow-nonstream' }, { id: 'anthropic/claude-sonnet-4' }],
      defaultModel: 'slow-nonstream',
    }, null, 20))
    store.upsertProvider(normalizeProviderInput({
      id: 'p-p2',
      name: 'P2',
      protocol: 'openai-completions',
      baseUrl: `${upstream.url}/p2/v1`,
      apiKey: 'sk-p2',
      models: [{ id: 'gpt-5' }],
      defaultModel: 'gpt-5',
    }, null, 25))
    store.upsertProvider(normalizeProviderInput({
      id: 'p-ssrf',
      name: 'SSRF',
      protocol: 'openai-completions',
      baseUrl: 'http://169.254.169.254/latest',
      apiKey: 'sk-ssrf',
      models: [{ id: 'gpt-5' }],
      defaultModel: 'gpt-5',
    }, null, 30))
    store.upsertAppBinding({ appId: 'gemini-cli', routeMode: 'router', activeProviderId: 'p-gem', failoverEnabled: false })
    store.upsertAppBinding({ appId: 'claude-code', routeMode: 'router', activeProviderId: 'p-oai', failoverEnabled: false })
    store.upsertAppBinding({ appId: 'codex', routeMode: 'router', activeProviderId: 'p-ssrf', failoverEnabled: false })
    store.upsertAppBinding({ appId: 'opencode', routeMode: 'router', activeProviderId: 'p-oai', failoverChain: ['p-p2'], failoverEnabled: true })
    store.upsertAppBinding({ appId: 'agg-app', routeMode: 'aggregate', activeProviderId: '' })

    const curSettings = store.getRouterSettings()
    store.saveRouterSettings({ ...curSettings, failoverThreshold: 1, cooldownSecs: 1 })
    const st = await router.start(0)
    const token = store.getRouterSettings().token

    // 1. DNS Rebinding & Browser Fetch Metadata 防护
    const badHost = await rawHttpRequest({
      port: st.port,
      path: '/app/gemini-cli/v1/models',
      headers: { host: `evil.com:${st.port}`, authorization: `Bearer ${token}` },
    })
    assert.equal(badHost.status, 403)
    const badSfs = await rawHttpRequest({
      port: st.port,
      path: '/app/gemini-cli/v1/models',
      headers: { host: `127.0.0.1:${st.port}`, authorization: `Bearer ${token}`, 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(badSfs.status, 403)
    const badMode = await rawHttpRequest({
      port: st.port,
      path: '/app/gemini-cli/v1/models',
      headers: { host: `127.0.0.1:${st.port}`, authorization: `Bearer ${token}`, 'sec-fetch-mode': 'navigate' },
    })
    assert.equal(badMode.status, 403)

    // 2. SSRF 拦截云元数据地址
    const ssrfResp = await fetch(`${st.baseUrl}/app/codex/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(ssrfResp.status, 400)

    // 3. Gemini 流式：跳过 : keepalive、使用 x-goog-api-key 请求头且计入 thoughtsTokenCount
    const gemResp = await fetch(`${st.baseUrl}/app/gemini-cli/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': token },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(gemResp.status, 200)
    const gemBody = await gemResp.text()
    assert.match(gemBody, /gem-live/)
    assert.ok(!seen.gemUrls[0].includes('key='))
    assert.equal(seen.gemKeys[0], 'AIzaSyNodeGemKey1234567890')
    const gemLogs = store.queryTraffic({ appId: 'gemini-cli', limit: 5 })
    assert.equal(gemLogs.items[0].outputTokens, 10)

    // 4. 非流式慢推理 (5.15s > firstByteTimeoutSecs=5s) 不误超时 + 跨协议过滤 anthropic-beta
    const slowResp = await fetch(`${st.baseUrl}/app/claude-code/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': token,
        'anthropic-beta': 'oauth-2025-04-20,interleaved-thinking-2025-05-14',
      },
      body: JSON.stringify({ model: 'slow-nonstream', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(slowResp.status, 200)
    assert.equal(seen.oaiBetas[0], null)

    // 5. 并发 HalfOpen 防击穿 503 + 两站全到期恢复后备站无 probeInFlight 死锁
    upstreamMode = 'fail-open'
    const tripResp = await fetch(`${st.baseUrl}/app/claude-code/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'gpt-5', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(tripResp.status, 502)
    router.breakers.reset('p-oai')
    router.breakers.recordFailure('p-oai', { nowMs: Date.now() - 6000, error: 'expired-open' })
    router.breakers.recordFailure('p-p2', { nowMs: Date.now() - 6000, error: 'expired-open' })

    upstreamMode = 'slow-probe'
    const hitsBefore = seen.slowHits
    const probeReq = fetch(`${st.baseUrl}/app/claude-code/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'gpt-5', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    await new Promise(r => setTimeout(r, 80))
    const blockedReq = await fetch(`${st.baseUrl}/app/claude-code/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'gpt-5', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(blockedReq.status, 503)
    assert.equal(seen.slowHits, hitsBefore + 1, 'HalfOpen 探测在途时不得击穿放行并发请求')
    assert.equal((await probeReq).status, 200)
    assert.equal(router.breakers.isProbeInFlight('p-p2'), false, '主站恢复后备站不得遗留 probeInFlight 死锁')

    // 6. 客户端等待首字节期间主动断流 -> 立即取消上游请求且不打向备站 p2
    upstreamMode = 'hang-abort'
    const abortsBefore = seen.upAborts
    const p2Before = seen.p2Hits
    const clientAbortCtrl = new AbortController()
    const abortReq = fetch(`${st.baseUrl}/app/opencode/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'gpt-5', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      signal: clientAbortCtrl.signal,
    }).catch(() => null)
    await new Promise(r => setTimeout(r, 80))
    clientAbortCtrl.abort()
    await abortReq
    await new Promise(r => setTimeout(r, 120))
    assert.ok(seen.upAborts > abortsBefore, '客户端断流后应立即 Abort 上游')
    assert.equal(seen.p2Hits, p2Before, '客户端已断开不应 Failover 击打备站')

    // 6b. 聚合模式完整带斜杠模型名 anthropic/claude-sonnet-4 不得被误拆到 id=anthropic 渠道
    store.upsertProvider(normalizeProviderInput({
      id: 'anthropic',
      name: 'TrapAnth',
      protocol: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1/trap',
      apiKey: 'sk-trap',
      models: [{ id: 'claude-3-haiku' }],
      defaultModel: 'claude-3-haiku',
    }, null, 15))
    const aggResp = await fetch(`${st.baseUrl}/app/agg-app/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: 'anthropic/claude-sonnet-4', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(aggResp.status, 200)
    assert.equal(aggResp.headers.get('x-clawpanel-provider'), 'p-oai')

    // 7. Fail-Closed：清空 router token 后严禁放行
    store.saveRouterSettings({ ...store.getRouterSettings(), token: '' })
    const unauth = await fetch(`${st.baseUrl}/app/gemini-cli/v1/models`)
    assert.equal(unauth.status, 401)

  } finally {
    await router.stop()
    await upstream.close()
    store?.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
