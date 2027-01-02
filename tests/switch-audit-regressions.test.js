import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { createSwitchRuntime } from '../scripts/switch/index.js'
import { applyAppPlan, planAppApply } from '../scripts/switch/adapters.js'
import { captureSnapshot } from '../scripts/switch/snapshot.js'
import { LocalRouter } from '../scripts/switch/router.js'
import { proxyAwareFetch, saveOutboundProxy } from '../scripts/switch/presets-net.js'
import { normalizeMcpInput, renderMcpForFormat, parseMcpFromFormat, applyMcpSync } from '../scripts/switch/mcp.js'
import { installZipSkills } from '../scripts/switch/skills-hub.js'
import { streamCheckProvider } from '../scripts/switch/probe.js'
import { PROVIDER_PRESETS, MODEL_PRESETS } from '../src/lib/model-presets.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function buildCustomZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const rawBuf = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content || '', 'utf8')
    const method = e.deflate ? 8 : 0
    const compBuf = e.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf
    const crc = crc32(rawBuf)
    const declaredUncomp = e.overrideUncompSize ?? rawBuf.length
    const versionMadeBy = e.versionMadeBy ?? 20
    const extAttr = e.extAttr ?? 0

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(compBuf.length, 18)
    lh.writeUInt32LE(declaredUncomp >>> 0, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lh, nameBuf, compBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(versionMadeBy, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compBuf.length, 20)
    cd.writeUInt32LE(declaredUncomp >>> 0, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(extAttr >>> 0, 38)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)

    offset += lh.length + nameBuf.length + compBuf.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

async function startServer(handler) {
  const srv = http.createServer(handler)
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  return {
    srv,
    port: srv.address().port,
    baseUrl: `http://127.0.0.1:${srv.address().port}`,
    close: () => new Promise(resolve => {
      srv.closeAllConnections?.()
      srv.close(resolve)
    }),
  }
}

test('P0-1: Web read_model_channels / write_model_channels 与 switch.db 非破坏同步', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p01-home-'))
  const openclawDir = path.join(fakeHome, '.openclaw')
  const panelDir = path.join(openclawDir, 'clawpanel')
  fs.mkdirSync(panelDir, { recursive: true })
  fs.writeFileSync(path.join(openclawDir, 'clawpanel.json'), JSON.stringify({ ignoreRisk: true }), 'utf8')
  fs.writeFileSync(path.join(panelDir, 'model-channels.json'), JSON.stringify({
    version: 2,
    channels: [{
      id: 'legacy-1',
      name: 'Legacy One',
      baseUrl: 'https://legacy.example.com/v1',
      apiType: 'openai-completions',
      apiKey: 'sk-legacy-1111',
      models: [{ id: 'gpt-4o', name: 'gpt-4o' }],
      defaultModel: 'gpt-4o',
    }],
  }), 'utf8')

  const devApiUrl = pathToFileURL(path.join(ROOT, 'scripts', 'dev-api.js')).href
  const script = `
    import assert from 'node:assert/strict'
    import http from 'node:http'
import net from 'node:net'
    import { _apiMiddleware, _disposeSwitchRuntime } from ${JSON.stringify(devApiUrl)}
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
      await call('switch_provider_save', {
        provider: {
          id: 'sw-exclusive',
          name: 'Switch Only',
          protocol: 'anthropic-messages',
          baseUrl: 'https://sw.example.com',
          apiKey: 'sk-sw-9999',
          models: [{ id: 'claude-sonnet-4-5', name: 'Claude 4.5' }],
          defaultModel: 'claude-sonnet-4-5',
        },
      })
      const before = await call('read_model_channels')
      assert.ok(before.channels.some(c => c.id === 'legacy-1'))
      assert.ok(before.channels.some(c => c.id === 'sw-exclusive'))

      await call('write_model_channels', {
        config: {
          version: 2,
          channels: [{
            id: 'legacy-1',
            name: 'Legacy Updated',
            baseUrl: 'https://legacy.example.com/v1',
            apiType: 'openai-completions',
            apiKey: '__KEEP__',
            models: [{ id: 'gpt-4o', name: 'gpt-4o' }],
            defaultModel: 'gpt-4o',
          }],
        },
      })

      const after = await call('read_model_channels')
      assert.equal(after.channels.find(c => c.id === 'legacy-1')?.name, 'Legacy Updated')
      assert.ok(after.channels.some(c => c.id === 'sw-exclusive'), 'write_model_channels 绝不能抹除 Switch 新建线路')

      const swList = await call('switch_providers_list')
      assert.ok(swList.providers.some(p => p.id === 'sw-exclusive'))
      console.log('P0_1_OK')
    } finally {
      srv.closeAllConnections?.()
      await new Promise(resolve => srv.close(resolve))
      await _disposeSwitchRuntime()
    }
  `

  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
      encoding: 'utf8',
      timeout: 15000,
    })
    assert.match(out, /P0_1_OK/)
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('P0-2 & P0-4: JSONC/YAML 损坏报错拒写不覆盖 + 基线快照在 >30 次写入后永久保留', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p02-p04-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-1',
      name: 'Primary',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-test-1234',
      models: [{ id: 'claude-sonnet-4-5' }],
      defaultModel: 'claude-sonnet-4-5',
    }, null, 10))

    // P0-2: 损坏的 JSONC 报错且原文件逐字节保留
    const claudeFile = path.join(homeDir, '.claude', 'settings.json')
    fs.mkdirSync(path.dirname(claudeFile), { recursive: true })
    const badJsonc = '// broken\n{ "env": '
    fs.writeFileSync(claudeFile, badJsonc, 'utf8')
    assert.throws(() => planAppApply(store, {
      appId: 'claude-code',
      routeMode: 'direct',
      providerId: 'p-1',
      modelId: 'claude-sonnet-4-5',
    }, { homeDir, openclawDir }), /JSON/)
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), badJsonc)

    // P0-2: 损坏的 YAML 报错且原文件逐字节保留
    const aiderFile = path.join(homeDir, '.aider.conf.yml')
    const badYaml = 'model: [unterminated\n'
    fs.writeFileSync(aiderFile, badYaml, 'utf8')
    assert.throws(() => applyAppPlan(store, {
      appId: 'aider',
      routeMode: 'direct',
      providerId: 'p-1',
      modelId: 'claude-sonnet-4-5',
    }, { homeDir, openclawDir }), /YAML/)
    assert.equal(fs.readFileSync(aiderFile, 'utf8'), badYaml)

    // P0-4: 基线快照在 >30 次写入后仍永久保留，且不同文件路径配额互不挤压
    const otherFile = path.join(homeDir, '.claude.json')
    fs.writeFileSync(claudeFile, '{"v":0}\n', 'utf8')
    fs.writeFileSync(otherFile, '{"onboarding":true}\n', 'utf8')
    const baseline = captureSnapshot(store, 'claude-code', claudeFile, 'apply:baseline')
    const siblingSnap = captureSnapshot(store, 'claude-code', otherFile, 'apply:sibling')
    for (let i = 1; i <= 35; i++) {
      fs.writeFileSync(claudeFile, `{"v":${i}}\n`, 'utf8')
      captureSnapshot(store, 'claude-code', claudeFile, `apply:iter:${i}`)
    }
    const snaps = store.listSnapshots('claude-code', 100)
    assert.ok(snaps.some(s => s.id === baseline.id), '最原始基线快照绝不能被淘汰')
    assert.ok(snaps.some(s => s.id === siblingSnap.id), '独立文件路径快照不应被主文件配额挤掉')
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('P0-7 / P1-13 / P0-8 / P0-9: 自定义定价与缓存倍率计费、Gemini 模型透传、Fake-200 尾节点返回 502 且不重置熔断器', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p07-p09-'))
  const store = await openSwitchStore(dir)
  const upstreamHits = []
  let mockMode = 'cache-billing'

  const upstream = await startServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      upstreamHits.push({ method: req.method, url: req.url, body: raw })
      if (mockMode === 'cache-billing') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 1000,
          },
        }))
        return
      }
      if (mockMode === 'gemini-passthrough') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'gem-ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        }))
        return
      }
      // fake-200
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'quota exceeded fake 200' } }))
    })
  })

  const router = new LocalRouter(store)
  try {
    store.saveRouterSettings({ port: 0, failoverThreshold: 3, cooldownSecs: 30, token: 'tok-audit' })
    const status = await router.start(0)

    // 1. P0-7 / P1-13: 自定义定价 + Prompt Cache Token + costMultiplier
    store.upsertModelPricing({
      modelPattern: 'claude-sonnet-4-5',
      inputPerMtok: 3.0,
      outputPerMtok: 15.0,
      cacheReadPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
    })
    store.upsertProvider(normalizeProviderInput({
      id: 'p-anth',
      name: 'Anth',
      protocol: 'anthropic-messages',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-ant-audit',
      models: [{ id: 'claude-sonnet-4-5' }],
      defaultModel: 'claude-sonnet-4-5',
      costMultiplier: 2.0,
    }, null, 10))
    store.upsertAppBinding({
      appId: 'claude-code',
      routeMode: 'router',
      activeProviderId: 'p-anth',
      activeModelId: 'claude-sonnet-4-5',
      failoverEnabled: false,
    })

    const r1 = await fetch(`${status.baseUrl}/app/claude-code/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'tok-audit' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    assert.equal(r1.status, 200)
    const t1 = store.queryTraffic({ appId: 'claude-code', limit: 10 })
    assert.equal(t1.items[0].cacheReadTokens, 2000)
    assert.equal(t1.items[0].cacheWriteTokens, 1000)
    // (1000*3 + 500*15 + 2000*0.3 + 1000*3.75)/1e6 * 2.0 = 0.0297
    assert.ok(Math.abs(t1.items[0].estimatedCostUsd - 0.0297) < 1e-6, `期望 0.0297，实际 ${t1.items[0].estimatedCostUsd}`)

    // 2. P0-8: Gemini 同协议透传必须保留请求模型（不得退化为 provider.defaultModel）
    mockMode = 'gemini-passthrough'
    store.upsertProvider(normalizeProviderInput({
      id: 'p-gem',
      name: 'Gem',
      protocol: 'google-generative-ai',
      baseUrl: `${upstream.baseUrl}/v1beta`,
      apiKey: 'gm-key',
      models: [{ id: 'gemini-2.0-flash' }, { id: 'gemini-2.5-pro' }],
      defaultModel: 'gemini-2.0-flash',
    }, null, 20))
    store.upsertAppBinding({
      appId: 'gemini-cli',
      routeMode: 'router',
      activeProviderId: 'p-gem',
      activeModelId: '',
      failoverEnabled: false,
    })
    const r2 = await fetch(`${status.baseUrl}/app/gemini-cli/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'tok-audit' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(r2.status, 200)
    assert.match(upstreamHits.at(-1).url, /\/models\/gemini-2\.5-pro:generateContent/)

    // 3. P0-9: 唯一/尾候选返回 Fake-200 时必须返回 502 且记录熔断器失败（不得 reset 为 closed/0）
    mockMode = 'fake-200'
    store.upsertAppBinding({
      appId: 'claude-code',
      routeMode: 'router',
      activeProviderId: 'p-anth',
      activeModelId: 'claude-sonnet-4-5',
      failoverEnabled: false,
    })
    const r3 = await fetch(`${status.baseUrl}/app/claude-code/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'tok-audit' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    assert.equal(r3.status, 502)
    const errDoc = await r3.json()
    assert.match(errDoc.error?.message || '', /quota exceeded|fake 200/i)
    const snap = router.breakers.snapshot()
    assert.equal(snap['p-anth']?.consecutiveFailures, 1)
  } finally {
    await router.stop()
    await upstream.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-10: Node proxyAwareFetch 走 HTTP 出站代理时真流式逐块转发 SSE（禁止整包缓冲）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p010-'))
  const store = await openSwitchStore(dir)
  let releaseSecondChunk
  const secondGate = new Promise(resolve => { releaseSecondChunk = resolve })

  const upstream = await startServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"chunk":1}\n\n')
    await secondGate
    res.write('data: {"chunk":2}\n\n')
    res.end()
  })

  const proxy = await startServer((req, res) => {
    const target = new URL(req.url)
    const pReq = http.request({
      host: target.hostname,
      port: target.port,
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: req.headers,
    }, pRes => {
      res.writeHead(pRes.statusCode || 200, pRes.headers)
      pRes.pipe(res)
    })
    req.pipe(pReq)
  })

  try {
    saveOutboundProxy(store, { enabled: true, url: proxy.baseUrl, noProxy: '' })
    const resp = await proxyAwareFetch(store, `${upstream.baseUrl}/stream`, { method: 'GET' })
    assert.equal(resp.status, 200)
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()

    // 若未整包缓冲，必须在 upstream 释放 chunk2 前就已经读到 chunk1
    const first = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('proxyAwareFetch 疑存在整包缓冲导致首块超时')), 3000)),
    ])
    assert.equal(first.done, false)
    assert.match(decoder.decode(first.value, { stream: true }), /"chunk":1/)

    releaseSecondChunk()
    let rest = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      rest += decoder.decode(value, { stream: true })
    }
    assert.match(rest, /"chunk":2/)
  } finally {
    releaseSecondChunk?.()
    await proxy.close()
    await upstream.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-13 / P0-14: hermes-yaml 注释与多行列表保留 + codex-toml 带点表头引号 + 共享文件过滤同步保全', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p013-p014-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // P0-13: Hermes YAML 保留注释与其他键，正确序列化多行 args
    const hermesOrig = '# Hermes user config\nmodel:\n  default: claude-sonnet-4-5\n'
    const s1 = normalizeMcpInput({
      id: 'srv-hermes',
      name: 'Hermes MCP',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@pkg/mcp'],
      env: { API_KEY: 'abc' },
      enabledApps: ['hermes'],
    })
    const hermesOut = renderMcpForFormat('hermes-yaml', hermesOrig, [s1], new Set(['srv-hermes']))
    assert.ok(hermesOut.includes('# Hermes user config'))
    assert.ok(hermesOut.includes('model:'))
    const hermesParsed = parseMcpFromFormat('hermes-yaml', hermesOut)
    assert.equal(hermesParsed[0].command, 'npx')
    assert.deepEqual(hermesParsed[0].args, ['-y', '@pkg/mcp'])

    // P0-14: Codex TOML 带点表头自动加引号（直接渲染及保留已有手写带点表头）并可回读
    const dotted = {
      id: 'my.dotted.srv',
      name: 'my.dotted.srv',
      transport: 'http',
      url: 'https://mcp.example.com/v1',
      headers: {},
      enabledApps: ['codex'],
    }
    const tomlOut = renderMcpForFormat(
      'codex-toml',
      '# Codex\n[mcp_servers."keep.unmanaged"]\ncommand = "echo"\n',
      [dotted],
      new Set(['my.dotted.srv'])
    )
    assert.ok(tomlOut.includes('[mcp_servers."my.dotted.srv"]'))
    assert.ok(tomlOut.includes('[mcp_servers."keep.unmanaged"]'))
    const tomlParsed = parseMcpFromFormat('codex-toml', tomlOut)
    assert.ok(tomlParsed.some(p => p.name === 'my.dotted.srv'))
    assert.ok(tomlParsed.some(p => p.name === 'keep.unmanaged'))

    // 共享 ~/.codex/config.toml：仅同步 ['codex'] 时必须保留 chatgpt 的服务器
    store.upsertMcpServer(normalizeMcpInput({
      id: 'codex-only',
      name: 'Codex Only',
      transport: 'stdio',
      command: 'npx',
      args: ['codex-srv'],
      enabledApps: ['codex'],
    }))
    store.upsertMcpServer(normalizeMcpInput({
      id: 'chatgpt-only',
      name: 'ChatGPT Only',
      transport: 'http',
      url: 'https://chatgpt-mcp.example.com',
      enabledApps: ['chatgpt'],
    }))
    applyMcpSync(store, { appIds: ['codex'], homeDir, openclawDir })
    const sharedToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8')
    assert.ok(sharedToml.includes('[mcp_servers.codex-only]'))
    assert.ok(sharedToml.includes('[mcp_servers.chatgpt-only]'))
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('P0-16 / P0-17: Skills ZIP 根目录 SKILL.md 独立 slug 解析 + Zip-Bomb 与 symlink 安全拦截', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p016-p017-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 1. 根目录 SKILL.md 使用 frontmatter name 推导 slug，不与 sourceAppId 耦合
    const rootSkillZip = buildCustomZip([{
      name: 'SKILL.md',
      content: '---\nname: Root Audit Skill\ndescription: Inspect code safely\n---\n\nRun checks.\n',
    }])
    const okRes = installZipSkills(store, {
      filename: 'bundle.zip',
      zipBase64: rootSkillZip.toString('base64'),
      enabledApps: ['claude-code'],
      installMode: 'copy',
      homeDir,
      openclawDir,
    })
    assert.equal(okRes.skills[0].slug, 'root-audit-skill')
    assert.ok(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'root-audit-skill', 'SKILL.md')))

    // 2. Zip-Bomb（解压后超过 50MB 上限）必须拦截
    const bombZip = buildCustomZip([{
      name: 'bomb/SKILL.md',
      content: 'x',
      overrideUncompSize: 60 * 1024 * 1024,
    }])
    assert.throws(() => installZipSkills(store, {
      filename: 'bomb.zip',
      zipBase64: bombZip.toString('base64'),
      homeDir,
      openclawDir,
    }), /50MB|Zip-Bomb/)

    // 3. Unix 符号链接条目（S_IFLNK = 0o120000）必须拦截
    const symlinkZip = buildCustomZip([{
      name: 'evil/SKILL.md',
      content: '/etc/passwd',
      versionMadeBy: (3 << 8) | 20,
      extAttr: (0o120777 << 16),
    }])
    assert.throws(() => installZipSkills(store, {
      filename: 'symlink.zip',
      zipBase64: symlinkZip.toString('base64'),
      homeDir,
      openclawDir,
    }), /符号链接/)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('P1-1: streamCheckProvider 1-Token 流式健康检查端到端验证（成功流式与 HTTP 错误）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-p11-'))
  const store = await openSwitchStore(dir)
  let returnErr = false
  const mock = await startServer((req, res) => {
    if (returnErr) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
      return
    }
    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\n')
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-stream',
      name: 'Stream Anth',
      protocol: 'anthropic-messages',
      baseUrl: mock.baseUrl,
      apiKey: 'sk-ant-stream',
      models: [{ id: 'claude-sonnet-4-5' }],
      defaultModel: 'claude-sonnet-4-5',
    }, null, 10))

    const okRes = await streamCheckProvider(store, { providerId: 'p-stream' })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.statusCode, 200)
    assert.equal(okRes.modelId, 'claude-sonnet-4-5')
    assert.equal(okRes.preview, 'Hello')
    assert.ok(okRes.ttfbMs >= 0)

    returnErr = true
    const errRes = await streamCheckProvider(store, { providerId: 'p-stream' })
    assert.equal(errRes.ok, false)
    assert.equal(errRes.statusCode, 401)
    assert.match(errRes.error, /invalid api key|401/)
  } finally {
    await mock.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Icons & Presets 审计：33 个本地品牌图标全存在且零外链；Preset 仅保留官方通道与通用协议模板', () => {
  // 1. 图标文件存在性与零远程 URL 审计（32 款应用 + clawpanel-official.png = 33）
  const iconsDir = path.join(ROOT, 'src', 'assets', 'app-icons')
  const iconsModule = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'switch-app-icons.js'), 'utf8')
  const importedFiles = [...iconsModule.matchAll(/\.\.\/assets\/app-icons\/([^'"?\s]+)/g)].map(m => m[1])
  assert.equal(importedFiles.length, 33, `期望导入 33 个本地图标，实际 ${importedFiles.length}`)
  assert.ok(importedFiles.includes('xintian-claw.png'), '缺失 xintian-claw.png 导入')
  assert.ok(importedFiles.includes('devin-desktop.svg'), '缺失 devin-desktop.svg 导入')
  assert.ok(importedFiles.includes('trae.svg'), '缺失 trae.svg 导入')
  assert.ok(importedFiles.includes('zed.svg'), '缺失 zed.svg 导入')
  assert.ok(importedFiles.includes('grok-cli.svg'), '缺失 grok-cli.svg 导入')
  assert.ok(importedFiles.includes('workbuddy-ai.svg'), '缺失 workbuddy-ai.svg 导入')
  assert.ok(iconsModule.includes("'xintian-claw'"), 'switch-app-icons.js 缺少 xintian-claw 品牌元数据')
  assert.ok(iconsModule.includes("'devin-desktop'"), 'switch-app-icons.js 缺少 devin-desktop 品牌元数据')
  for (const file of importedFiles) {
    assert.ok(fs.existsSync(path.join(iconsDir, file)), `缺失本地图标文件: ${file}`)
  }
  assert.equal(fs.readdirSync(iconsDir).length, 33)
  assert.doesNotMatch(iconsModule, /https?:\/\//i, 'switch-app-icons.js 严禁包含任何远程 URL')

  // 2. 官方纯净预设审计（禁止旧版第三方商业推广/返佣链接）
  assert.deepEqual(MODEL_PRESETS, {})
  assert.deepEqual(
    PROVIDER_PRESETS.map(p => p.key),
    ['clawpanel-official', 'openai-compatible', 'anthropic-compatible', 'google-gemini', 'ollama']
  )
  assert.equal(PROVIDER_PRESETS[0].baseUrl, 'https://claw.qt.cool')

  const switchPresets = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'switch', 'provider-presets.json'), 'utf8'))
  assert.equal(switchPresets.officialChannel?.id, 'clawpanel-official')
  assert.equal(switchPresets.officialChannel?.website, 'https://claw.qt.cool')
  assert.deepEqual(
    switchPresets.presets.map(p => p.id),
    ['openai-compatible', 'anthropic-compatible', 'openai-responses', 'google-gemini', 'local-ollama']
  )
})

test('Seam 回归：直连选官方通道自动提升为 router + aggregate/官方提升模式 switch_app_apply 自动启动路由', async () => {
  const openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-seam-official-'))
  const rt = createSwitchRuntime({ getOpenclawDir: () => openclawDir })
  try {
    const { store, router } = await rt.ensureReady()
    const freePort = await new Promise((resolve, reject) => {
      const probeSrv = net.createServer()
      probeSrv.once('error', reject)
      probeSrv.listen(0, '127.0.0.1', () => {
        const port = probeSrv.address().port
        probeSrv.close(err => (err ? reject(err) : resolve(port)))
      })
    })
    store.saveRouterSettings({ ...store.getRouterSettings(), port: freePort })

    // 1. aggregate 模式调用 switch_app_apply 必须自动拉起本地路由
    const aggReceipt = await rt.handlers.switch_app_apply({
      appId: 'deepseek-harness',
      routeMode: 'aggregate',
      modelId: 'deepseek-chat',
    })
    assert.equal(router.running, true)
    assert.equal(aggReceipt.binding.routeMode, 'aggregate')
    await router.stop()
    assert.equal(router.running, false)

    // 2. direct 模式选择 clawpanel-official 必须自动提升为 router 并启动本地路由
    const offPlan = await rt.handlers.switch_app_plan_apply({
      appId: 'deepseek-harness',
      routeMode: 'direct',
      providerId: 'clawpanel-official',
      modelId: 'gpt-5',
    })
    assert.equal(offPlan.routeMode, 'router')
    assert.ok(offPlan.warnings.some(w => w.includes('本地路由模式')))

    const offReceipt = await rt.handlers.switch_app_apply({
      appId: 'deepseek-harness',
      routeMode: 'direct',
      providerId: 'clawpanel-official',
      modelId: 'gpt-5',
    })
    assert.equal(router.running, true)
    assert.equal(offReceipt.binding.routeMode, 'router')
    assert.equal(offReceipt.binding.activeProviderId, 'clawpanel-official')
  } finally {
    await rt.dispose()
    fs.rmSync(openclawDir, { recursive: true, force: true })
  }
})
