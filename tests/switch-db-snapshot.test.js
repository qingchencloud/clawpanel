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
