import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { rectifyRequest, detectFake200Error, estimateCostWithCache } from '../scripts/switch/rectifier.js'
import { scanEnvConflicts, commentShellEnvLine } from '../scripts/switch/env-check.js'
import { listSessions, readSessionDetail, deleteSession } from '../scripts/switch/sessions.js'
import { parseDeeplink, applyDeeplink } from '../scripts/switch/deeplink.js'
import { exportBundle, importBundle, encryptJsonPayload, decryptJsonPayload } from '../scripts/switch/sync.js'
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
