import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { rectifyRequest, detectFake200Error, estimateCostWithCache } from '../scripts/switch/rectifier.js'
import { scanEnvConflicts, commentShellEnvLine } from '../scripts/switch/env-check.js'
import { listSessions, readSessionDetail, deleteSession } from '../scripts/switch/sessions.js'
import { parseDeeplink, applyDeeplink } from '../scripts/switch/deeplink.js'
import {
  exportBundle,
  importBundle,
  encryptJsonPayload,
  decryptJsonPayload,
  saveWebdavConfig,
  getWebdavConfigPublic,
  webdavPush,
  testWebdavConnection,
} from '../scripts/switch/sync.js'
import { restoreSnapshot } from '../scripts/switch/snapshot.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rectifierFxPath = path.join(__dirname, 'fixtures', 'switch', 'rectifier-cases.json')
const deeplinkFxPath = path.join(__dirname, 'fixtures', 'switch', 'deeplink-cases.json')

test('M3 Rectifier 黄金夹具：Thinking 清洗 + System 合并 + 伪 200 拦截 + 缓存精准计费', () => {
  const fx = JSON.parse(fs.readFileSync(rectifierFxPath, 'utf8'))
  const tc = fx.anthropicThinkingAndSystem
  const { body, changed } = rectifyRequest(tc.protocol, tc.input)
  assert.equal(changed, true)
  for (const s of tc.expectedSystemContains) {
    assert.ok(body.system.includes(s))
  }
  assert.equal(body.messages.length, tc.expectedMessageCount)
  assert.equal(body.messages[0].role, tc.expectedFirstRole)
  assert.ok(!JSON.stringify(body.messages[0]).includes('broken chain without signature'))

  for (const fake of fx.fake200ErrorDetection.fakeCases) {
    assert.ok(detectFake200Error(fake), `未拦截伪 200 错误: ${fake}`)
  }
  for (const ok of fx.fake200ErrorDetection.validCases) {
    assert.equal(detectFake200Error(ok), null, `误拦截合法响应: ${ok}`)
  }

  // Claude Sonnet 缓存读取显著低于普通输入价格
  const normalCost = estimateCostWithCache('claude-sonnet-4-5', { inputTokens: 1_000_000, outputTokens: 0 })
  const cachedCost = estimateCostWithCache('claude-sonnet-4-5', { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 })
  assert.ok(cachedCost < normalCost * 0.2)
})

test('M3 环境变量冲突扫描：精准识别 Shell rc 冲突行、自动快照注释并支持字节级回滚', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m3-env-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    const zshrc = path.join(homeDir, '.zshrc')
    const orig = '# user zshrc\nexport ANTHROPIC_BASE_URL="https://old-relay.test"\nexport ANTHROPIC_AUTH_TOKEN="sk-secret-9999999"\n'
    fs.writeFileSync(zshrc, orig, 'utf8')

    const scan = scanEnvConflicts({ homeDir, includeProcessEnv: false })
    assert.equal(scan.count, 2)
    const tokenItem = scan.conflicts.find(c => c.varName === 'ANTHROPIC_AUTH_TOKEN')
    assert.ok(tokenItem)
    assert.ok(!tokenItem.maskedValue.includes('9999999'), '密钥必须脱敏')

    const urlItem = scan.conflicts.find(c => c.varName === 'ANTHROPIC_BASE_URL')
    const res = commentShellEnvLine(store, {
      filePath: urlItem.filePath,
      lineNumber: urlItem.lineNumber,
      varName: urlItem.varName,
      homeDir,
    })
    assert.equal(res.ok, true)
    assert.match(fs.readFileSync(zshrc, 'utf8'), /# \[disabled by ClawPanel\] export ANTHROPIC_BASE_URL/)

    // 快照一键恢复
    restoreSnapshot(store, res.snapshot.id)
    assert.equal(fs.readFileSync(zshrc, 'utf8'), orig)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('M3 跨工具会话管理器：只读扫描 Claude Code / Codex / Gemini + 详情预览 + 路径白名单安全删除', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m3-sess-'))
  try {
    const ccDir = path.join(homeDir, '.claude', 'projects', 'demo-proj')
    fs.mkdirSync(ccDir, { recursive: true })
    const ccFile = path.join(ccDir, 'sess-001.jsonl')
    fs.writeFileSync(ccFile, [
      JSON.stringify({ type: 'user', sessionId: 'sess-001', message: { role: 'user', content: 'Fix router timeout bug' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'sess-001', message: { role: 'assistant', content: 'Done fixing timeout.' } }),
    ].join('\n') + '\n', 'utf8')

    const gemDir = path.join(homeDir, '.gemini', 'tmp', 'proj1', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const gemFile = path.join(gemDir, 'session-g1.json')
    fs.writeFileSync(gemFile, JSON.stringify({
      sessionId: 'gem-1',
      messages: [{ type: 'user', content: 'Explain SQLite WAL mode' }],
    }), 'utf8')

    const all = listSessions({ homeDir })
    assert.equal(all.count, 2)
    const cc = all.sessions.find(s => s.appId === 'claude-code')
    assert.equal(cc.resumeCmd, 'claude --resume sess-001')

    const filtered = listSessions({ homeDir, query: 'SQLite' })
    assert.equal(filtered.count, 1)
    assert.equal(filtered.sessions[0].appId, 'gemini-cli')

    const detail = readSessionDetail({ homeDir, filePath: ccFile })
    assert.equal(detail.messages.length, 2)

    // 路径越界拒绝
    const outsideFile = path.join(homeDir, 'outside.json')
    fs.writeFileSync(outsideFile, '{}', 'utf8')
    assert.throws(() => deleteSession({ homeDir, filePath: outsideFile }), /安全限制/)

    // 合法白名单删除
    deleteSession({ homeDir, filePath: ccFile })
    assert.equal(fs.existsSync(ccFile), false)
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('M4 DeepLink 黄金夹具 + AES-256-GCM 加密备份往返与跨表恢复', async () => {
  const fx = JSON.parse(fs.readFileSync(deeplinkFxPath, 'utf8'))
  const p = parseDeeplink(fx.validProviderCcSwitch.url)
  assert.equal(p.scheme, fx.validProviderCcSwitch.expectedScheme)
  assert.equal(p.preview.name, fx.validProviderCcSwitch.expectedName)
  assert.equal(p.preview.baseUrl, fx.validProviderCcSwitch.expectedBaseUrl)

  const m = parseDeeplink(fx.validMcpClawPanel.url)
  assert.equal(m.scheme, fx.validMcpClawPanel.expectedScheme)
  assert.equal(m.preview.id, fx.validMcpClawPanel.expectedId)

  for (const bad of fx.invalidUrls) {
    assert.throws(() => parseDeeplink(bad), `应拒绝非法深链接: ${bad}`)
  }

  // AES-256-GCM 加解密 + 错误口令拒绝
  const enc = encryptJsonPayload('{"hello":"clawpanel"}', 'strong-pass')
  assert.equal(enc.encrypted, true)
  assert.deepEqual(decryptJsonPayload(enc, 'strong-pass'), { hello: 'clawpanel' })
  assert.throws(() => decryptJsonPayload(enc, 'wrong-pass'), /解密失败/)

  // 端到端深链接落库 -> 加密导出 -> 另一空库解密导入
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m4-s1-'))
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m4-s2-'))
  const store1 = await openSwitchStore(dir1)
  const store2 = await openSwitchStore(dir2)
  try {
    applyDeeplink(store1, fx.validProviderCcSwitch.url, { homeDir: dir1, openclawDir: dir1 })
    applyDeeplink(store1, fx.validMcpClawPanel.url, { homeDir: dir1, openclawDir: dir1 })
    store1.upsertModelPricing({ modelPattern: 'deepseek', inputPerMtok: 0.2, outputPerMtok: 0.8 })
    store1.insertTrafficLog({
      appId: 'claude-code',
      providerId: 'p1',
      providerName: 'NewAPI Pro',
      modelId: 'claude-sonnet-4-5',
      statusCode: 200,
      inputTokens: 500,
      outputTokens: 200,
      estimatedCostUsd: 0.0045,
    })
    const analytics = store1.queryTrafficAnalytics(14)
    assert.equal(analytics.daily.length, 1)
    assert.equal(analytics.byApp[0].appId, 'claude-code')

    const bundle = exportBundle(store1, { passphrase: 'sync-secret-password' })
    assert.equal(bundle.encrypted, true)
    assert.ok(!JSON.stringify(bundle).includes('sk-demo-12345678'), '加密备份中严禁泄露明文 Key')

    const imp = importBundle(store2, { bundleText: JSON.stringify(bundle), passphrase: 'sync-secret-password' })
    assert.equal(imp.ok, true)
    assert.equal(imp.imported.providers, 1)
    assert.equal(imp.imported.mcpServers, 1)
    assert.equal(imp.imported.modelPricing, 1)
    assert.equal(store2.listProvidersPrivate()[0].apiKey, 'sk-demo-12345678')
  } finally {
    store1.close()
    store2.close()
    fs.rmSync(dir1, { recursive: true, force: true })
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})

test('M3/M4 加固：Env PowerShell/Proxy 扫描、Sessions real-cwd/response_item/多工具、DeepLink appHint/URLSafeB64、BOM/WebDAV MKCOL', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m34-hard-'))
  const openclaw = path.join(home, '.openclaw')
  fs.mkdirSync(openclaw, { recursive: true })
  const store = await openSwitchStore(openclaw)

  const methodsSeen = []
  const srv = http.createServer((req, res) => {
    methodsSeen.push(`${req.method} ${req.url}`)
    if (req.method === 'PROPFIND') {
      res.writeHead(207)
      res.end()
      return
    }
    if (req.method === 'MKCOL') {
      res.writeHead(201)
      res.end()
      return
    }
    if (req.method === 'PUT') {
      res.writeHead(201)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    // 1. PowerShell $PROFILE 与 Proxy 凭证脱敏
    const psDir = path.join(home, 'Documents', 'PowerShell')
    fs.mkdirSync(psDir, { recursive: true })
    const psPath = path.join(psDir, 'Microsoft.PowerShell_profile.ps1')
    fs.writeFileSync(
      psPath,
      "$env:anthropic_default_opus_model = 'opus-1'\n$env:HTTPS_PROXY = 'http://u:secretpass@127.0.0.1:7890'\n[Environment]::SetEnvironmentVariable('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-secret-1234', 'User')\n",
      'utf8'
    )
    const scan = scanEnvConflicts({ homeDir: home, includeProcessEnv: false })
    assert.equal(scan.conflicts.length, 3)
    const proxy = scan.conflicts.find(c => c.varName === 'HTTPS_PROXY')
    assert.ok(!proxy.maskedValue.includes('secretpass'))
    assert.ok(proxy.maskedValue.includes('http://***@127.0.0.1:7890'))
    commentShellEnvLine(store, { homeDir: home, filePath: psPath, lineNumber: 1, varName: 'ANTHROPIC_DEFAULT_OPUS_MODEL' })
    assert.ok(fs.readFileSync(psPath, 'utf8').startsWith('# [disabled by ClawPanel]'))

    // 2. Sessions: real cwd, Codex response_item, >300 行尾消息, Pi/OpenCode 发现与 .db 防误删
    const codexDay = path.join(home, '.codex', 'sessions', '2026', '12')
    const piDir = path.join(home, '.pi', 'agent', 'sessions', 'proj')
    fs.mkdirSync(codexDay, { recursive: true })
    fs.mkdirSync(piDir, { recursive: true })
    const lines = [JSON.stringify({ type: 'session_meta', payload: { id: 'cx-long', cwd: '/repo/real-proj' } })]
    for (let i = 0; i < 320; i++) {
      lines.push(JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: `turn-${i}` }] } }))
    }
    const oldCodexPath = path.join(codexDay, 'cx.jsonl')
    fs.writeFileSync(oldCodexPath, lines.join('\n'), 'utf8')
    const oldTime = new Date(Date.now() - 60000)
    fs.utimesSync(oldCodexPath, oldTime, oldTime)
    // 创建 5 个更新的无关会话，验证 limit=1 时不会因旧先裁后过滤漏掉 turn-0
    for (let j = 0; j < 5; j++) {
      fs.writeFileSync(path.join(codexDay, `newer-${j}.jsonl`), JSON.stringify({ type: 'message', message: { role: 'user', content: `other-${j}` } }), 'utf8')
    }
    fs.writeFileSync(path.join(piDir, 'pi.jsonl'), `${JSON.stringify({ type: 'session', id: 'pi-1', cwd: '/repo/pi' })}\n${JSON.stringify({ type: 'message', message: { role: 'user', content: 'hi pi' } })}`, 'utf8')

    const sRes = listSessions({ homeDir: home, appId: 'codex', query: 'turn-0', limit: 1 })
    assert.equal(sRes.sessions.length, 1)
    assert.equal(sRes.sessions[0].cwd, '/repo/real-proj')
    assert.equal(sRes.sessions[0].project, 'real-proj')
    const detail = readSessionDetail({ homeDir: home, filePath: sRes.sessions[0].filePath })
    assert.equal(detail.messages.length, 200)
    assert.equal(detail.messages[detail.messages.length - 1].text, 'turn-319')
    assert.equal(listSessions({ homeDir: home, appId: 'pi' }).sessions.length, 1)
    assert.throws(() => deleteSession({ homeDir: home, filePath: 'sqlite:///tmp/state.db#1' }), /安全限制/)

    // 3. DeepLink URL-safe B64 + #fragment + mcp env + appHint apply
    const b64u = Buffer.from('你好+?/世界', 'utf8').toString('base64url')
    const parsedPrompt = parseDeeplink(`ccswitch://v1/import?resource=prompt&name=P1&contentB64=${b64u}#hash`)
    assert.equal(parsedPrompt.payload.content, '你好+?/世界')

    const dlRes = applyDeeplink(store, 'ccswitch://v1/import?resource=provider&name=HintP&endpoint=https://api.example.com/v1&apiKey=sk-h&model=claude-sonnet-4-5&app=claude&apply=true#done', {
      homeDir: home,
      openclawDir: openclaw,
    })
    assert.equal(dlRes.ok, true)
    assert.equal(store.getAppBinding('claude-code').activeModelId, 'claude-sonnet-4-5')
    assert.ok(fs.existsSync(path.join(home, '.claude', 'settings.json')))

    // 4. Sync BOM 剥离 + warnings + WebDAV MKCOL + testWebdavConnection
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const { port } = srv.address()
    saveWebdavConfig(store, { url: `http://127.0.0.1:${port}/dav`, remotePath: 'nested/sub/bak.json', username: 'u', password: 'p' })
    const testConn = await testWebdavConnection(store)
    assert.equal(testConn.ok, true)
    const pushed = await webdavPush(store)
    assert.equal(pushed.ok, true)
    assert.ok(methodsSeen.some(m => m.startsWith('MKCOL ')), 'WebDAV push 应先自动创建父目录')
    assert.ok(methodsSeen.some(m => m.startsWith('PUT ')))
    saveWebdavConfig(store, { clearPassword: true })
    const clearedCfg = getWebdavConfigPublic(store)
    assert.equal(clearedCfg.passwordSaved, false)
    assert.equal(clearedCfg.url, `http://127.0.0.1:${port}/dav`)

    const exported = exportBundle(store, { passphrase: '' })
    exported.data.providers.push({ id: 'bad-row', name: '' })
    const bomText = '\uFEFF' + JSON.stringify(exported)
    const imp = importBundle(store, { bundleText: bomText })
    assert.equal(imp.ok, true)
    assert.ok(imp.warnings.length > 0)
  } finally {
    await new Promise(resolve => srv.close(resolve))
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
