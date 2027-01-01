import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore, normalizeProviderInput, sanitizeProviderForRead } from '../scripts/switch/db.js'
import { captureSnapshot, restoreSnapshot, unifiedDiff, writeTextAtomic } from '../scripts/switch/snapshot.js'
import { patchTomlDocument, readSimpleToml } from '../scripts/switch/toml-patch.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const tomlFixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'switch', 'toml-cases.json'), 'utf8')
)

function makeTmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clawpanel-sw-${tag}-`))
}

test('SwitchStore 无损迁移 model-channels.json、脱敏读取与 __KEEP__ 哨兵', async () => {
  const dir = makeTmpDir('db')
  try {
    const cpDir = path.join(dir, 'clawpanel')
    fs.mkdirSync(cpDir, { recursive: true })
    fs.writeFileSync(path.join(cpDir, 'model-channels.json'), JSON.stringify({
      version: 2,
      channels: [{
        id: 'ch-openai',
        name: 'OpenAI 主站',
        presetKey: 'openai',
        baseUrl: 'https://api.openai.com/v1/',
        apiType: 'openai-completions',
        apiKey: 'sk-secret-123456789',
        models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
        defaultModel: 'gpt-4o',
      }],
      syncState: { openclaw: { 'ch-openai': { verified: true, hash: 'h1' } } },
    }, null, 2))

    const store = await openSwitchStore(dir)
    try {
      const list = store.listProvidersPrivate()
      assert.equal(list.length, 1)
      assert.equal(list[0].id, 'ch-openai')
      assert.equal(list[0].baseUrl, 'https://api.openai.com/v1')
      assert.equal(list[0].apiKey, 'sk-secret-123456789')

      const pub = sanitizeProviderForRead(list[0])
      assert.equal(pub.apiKey, '')
      assert.equal(pub.apiKeySaved, true)
      assert.equal(pub.apiKeyMask, 'sk-***6789')

      const updated = normalizeProviderInput({
        id: 'ch-openai',
        name: 'OpenAI 重命名',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai-completions',
        apiKey: '__KEEP__',
        models: [{ id: 'gpt-4o' }],
      }, list[0], 10)
      assert.equal(updated.apiKey, 'sk-secret-123456789')
      assert.equal(updated.credentialVersion, list[0].credentialVersion)
      store.upsertProvider(updated)

      const syncMap = store.readSyncStateMap()
      assert.equal(syncMap.openclaw['ch-openai'].verified, true)

      store.insertTrafficLog({
        appId: 'claude-code',
        providerId: 'ch-openai',
        providerName: 'OpenAI 重命名',
        modelId: 'gpt-4o',
        inboundProto: 'anthropic-messages',
        upstreamProto: 'openai-completions',
        statusCode: 200,
        ttfbMs: 320,
        totalMs: 1100,
        inputTokens: 800,
        outputTokens: 300,
        estimatedCostUsd: 0.0085,
      })
      const traffic = store.queryTraffic({ appId: 'claude-code' })
      assert.equal(traffic.items.length, 1)
      assert.equal(traffic.today.requests, 1)
      assert.equal(traffic.today.successRate, 100)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Snapshot 捕获、行级 Diff 与字节级精确回滚', async () => {
  const dir = makeTmpDir('snap')
  try {
    const store = await openSwitchStore(dir)
    try {
      const target = path.join(dir, 'codex.toml')
      const original = '# 重要注释\nmodel = "gpt-4o"\n'
      fs.writeFileSync(target, original, 'utf8')

      const snap = captureSnapshot(store, 'codex', target, 'apply-provider')
      const modified = '# 重要注释\nmodel = "gpt-5-codex"\n'
      const diff = unifiedDiff('codex.toml', original, modified)
      assert.match(diff, /-model = "gpt-4o"/)
      assert.match(diff, /\+model = "gpt-5-codex"/)

      writeTextAtomic(target, modified)
      assert.equal(fs.readFileSync(target, 'utf8'), modified)

      restoreSnapshot(store, snap.id)
      assert.equal(fs.readFileSync(target, 'utf8'), original)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('无损 TOML 补丁符合共享黄金夹具（完整保留注释、顺序与自定义字段）', () => {
  const tc = tomlFixture.preserveCommentsAndUpdateExisting
  const patched = patchTomlDocument(tc.source, tc.patch)
  for (const expected of tc.mustContain) {
    assert.ok(patched.includes(expected), `输出缺少预期片段: ${expected}\n实际输出:\n${patched}`)
  }
  const parsed = readSimpleToml(patched)
  assert.equal(parsed.root.model, 'gpt-5-codex')
  assert.equal(parsed.root.model_provider, 'clawpanel')
  assert.equal(parsed.root.approval_policy, 'on-request')
  assert.equal(parsed.sections['model_providers.clawpanel'].base_url, 'http://127.0.0.1:18799/app/codex/v1')
  assert.equal(parsed.sections['model_providers.openai'].base_url, 'https://api.openai.com/v1')
})

test('DB 余额原子更新、priority null 防误转、统一掩码、基线快照永久保护与 syncLegacyChannelsDoc 安全合并', async () => {
  const dir = makeTmpDir('hardening')
  try {
    const store = await openSwitchStore(dir)
    try {
      // 1. priority null / "" 不得误转为 0（默认 100），costMultiplier / cacheTokens 正确落库
      const pEmpty = normalizeProviderInput({
        id: 'p-prio',
        name: 'Priority Null',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-1234567890',
        priority: '',
        costMultiplier: 0.75,
        providerConfig: { headers: { 'x-a': 'keep' } },
      }, null, 100)
      assert.equal(pEmpty.priority, 100)
      assert.equal(pEmpty.costMultiplier, 0.75)
      store.upsertProvider(pEmpty)
      assert.equal(sanitizeProviderForRead(pEmpty).apiKeyMask, 'sk-***7890')

      // 插入仅存在于 switch.db 的 Switch 专属渠道
      store.upsertProvider(normalizeProviderInput({
        id: 'p-switch-only',
        name: 'Switch Exclusive',
        baseUrl: 'https://switch.example.com/v1',
        apiKey: 'sk-switch-9999',
        priority: 25,
        costMultiplier: 2.0,
      }, null, 25))

      // syncLegacyChannelsDoc 使用 removableIds 时不得删除 Switch 专属渠道且保留 Switch 字段
      store.syncLegacyChannelsDoc({
        version: 2,
        channels: [{
          id: 'p-prio',
          name: 'Edited Via Legacy',
          baseUrl: 'https://api.example.com/v1',
          apiType: 'openai-completions',
          apiKey: '__KEEP__',
        }],
      }, { removableIds: new Set(['p-prio']) })
      const keptSwitch = store.getProviderPrivate('p-switch-only')
      assert.ok(keptSwitch, 'syncLegacyChannelsDoc 不得误删 Switch 新建线路')
      const updatedPrio = store.getProviderPrivate('p-prio')
      assert.equal(updatedPrio.name, 'Edited Via Legacy')
      assert.equal(updatedPrio.priority, 100)
      assert.equal(updatedPrio.costMultiplier, 0.75)

      // 2. 原子更新余额不得覆盖 name 或 headers
      assert.equal(store.updateProviderBalanceOnly('p-prio', { ok: true, remaining: 88.8 }), true)
      const afterBal = store.getProviderPrivate('p-prio')
      assert.equal(afterBal.name, 'Edited Via Legacy')
      assert.equal(afterBal.providerConfig.headers['x-a'], 'keep')
      assert.equal(afterBal.providerConfig.balanceSnapshot.remaining, 88.8)

      // 3. 缓存 Token 日志写入与查询
      store.insertTrafficLog({
        appId: 'claude-code',
        providerId: 'p-prio',
        providerName: 'Edited Via Legacy',
        modelId: 'claude-sonnet-4-5',
        statusCode: 200,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 320,
        cacheWriteTokens: 80,
        estimatedCostUsd: 0.002,
      })
      const t = store.queryTraffic({ appId: 'claude-code' })
      assert.equal(t.today.cacheReadTokens, 320)
      assert.equal(t.today.cacheWriteTokens, 80)

      // 4. 基线快照永久保护 & 按 (app_id, file_path) 独立配额
      const mainFile = path.join(dir, 'settings.json')
      const mcpFile = path.join(dir, '.claude.json')
      fs.writeFileSync(mainFile, '{"v":0}\n', 'utf8')
      fs.writeFileSync(mcpFile, '{"mcp":1}\n', 'utf8')
      const baseline = captureSnapshot(store, 'claude-code', mainFile, 'apply:direct')
      const mcpSnap = captureSnapshot(store, 'claude-code', mcpFile, 'mcp:sync')
      for (let i = 1; i <= 35; i++) {
        fs.writeFileSync(mainFile, `{"v":${i}}\n`, 'utf8')
        captureSnapshot(store, 'claude-code', mainFile, `apply:router:${i}`)
      }
      const list = store.listSnapshots('claude-code', 100)
      assert.ok(list.some(s => s.id === baseline.id), '最原始基线快照必须永久保留')
      assert.ok(list.some(s => s.id === mcpSnap.id), '其他文件路径快照不应被主配置配额挤掉')
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
