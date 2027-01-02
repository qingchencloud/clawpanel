/**
 * Milestone 8: AES-256-GCM 跨运行时 Vault、账号额度/冷却与 30 天回收站测试
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore, normalizeProviderInput, sanitizeProviderForRead } from '../scripts/switch/db.js'
import { encryptWithKey, decryptWithKey, VAULT_PREFIX } from '../scripts/switch/vault.js'
import { saveAccount, updateAccountMeta, listAccounts, deleteAccount } from '../scripts/switch/accounts.js'
import { refreshAccountQuota } from '../scripts/switch/quota.js'
import { saveInstance } from '../scripts/switch/instances.js'

test('Vault: AES-256-GCM 与 Rust 共享固定测试向量字节完全一致 + DB 静态落盘密文化与旧明文兼容', async () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
  const nonce = Buffer.from(Array.from({ length: 12 }, (_, i) => 0xa0 + i))
  const plaintext = 'sk-clawpanel-v1-cross-runtime-secret'
  const expectedVector = 'enc:v1:oKGio6SlpqeoqaqrlXNRTimqdc8DC+K/Kgzx8xPeNmPhmjAZ8npP6xqGBmSxBCKLvTD6c/EVZHy+Qqhykas74Q=='
  assert.equal(encryptWithKey(key, nonce, plaintext), expectedVector)
  assert.equal(decryptWithKey(key, expectedVector), plaintext)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m8-vault-'))
  const store = await openSwitchStore(dir)
  try {
    // 1. 写入渠道后，SQLite 原始行必须存储 enc:v1: 密文，私有读取返回明文，公开读取仅返回掩码
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-vault',
      name: 'Vault Test',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-vault-super-secret-9999',
      models: [{ id: 'gpt-5' }],
      defaultModel: 'gpt-5',
      enabled: true,
    }, null, 10))

    const rawRow = store.db.prepare('SELECT api_key FROM providers WHERE id = ?').get('prov-vault')
    assert.ok(String(rawRow.api_key).startsWith(VAULT_PREFIX), 'providers.api_key 必须静态加密存储')
    assert.equal(store.getProviderPrivate('prov-vault')?.apiKey, 'sk-vault-super-secret-9999')
    const pubList = store.listProvidersPrivate().map(sanitizeProviderForRead)
    assert.equal(pubList[0].apiKey, '')
    assert.equal(pubList[0].apiKeyMask, 'sk-***9999')

    // 2. 兼容读取历史明文行，重新保存时透明迁移为 enc:v1:
    store.db.prepare('UPDATE providers SET api_key = ? WHERE id = ?').run('sk-legacy-plaintext-1234', 'prov-vault')
    assert.equal(store.getProviderPrivate('prov-vault')?.apiKey, 'sk-legacy-plaintext-1234')
    store.upsertProvider(store.getProviderPrivate('prov-vault'))
    const migratedRow = store.db.prepare('SELECT api_key FROM providers WHERE id = ?').get('prov-vault')
    assert.ok(String(migratedRow.api_key).startsWith(VAULT_PREFIX))
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Accounts & Quota: Qoder/ZCode 支持、元信息标注、只读 JWT 解析与 60s 冷却节流', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m8-acc-'))
  const homeDir = path.join(root, 'home')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    const exp = Math.floor(Date.now() / 1000) + 10800
    const jwtPayload = Buffer.from(JSON.stringify({
      exp,
      'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' },
    })).toString('base64url')
    const idToken = `eyJhbGciOiJub25lIn0.${jwtPayload}.sig`

    const qd = saveAccount(store, { service: 'qoder', label: 'Qoder Main', token: 'qd-tok-123456' }, { homeDir })
    const zc = saveAccount(store, { service: 'zcode', label: 'ZCode Work', token: 'zc-tok-654321' }, { homeDir })
    const cx = saveAccount(store, {
      service: 'codex',
      label: 'Codex Team',
      credentialJson: JSON.stringify({ tokens: { id_token: idToken, access_token: 'sk-codex-jwt-acc' } }),
    }, { homeDir })

    assert.ok(qd.account.id)
    assert.ok(zc.account.id)
    assert.equal(listAccounts(store, { homeDir }).services.some(s => s.id === 'qoder'), true)
    assert.equal(listAccounts(store, { homeDir }).services.some(s => s.id === 'zcode'), true)

    const metaRes = updateAccountMeta(store, { id: qd.account.id, planTier: 'Ultra', tags: ['work', 'cn'], pinned: true })
    assert.equal(metaRes.account.planTier, 'Ultra')
    assert.deepEqual(metaRes.account.tags, ['work', 'cn'])
    assert.equal(metaRes.account.pinned, true)

    // 首次手动只读额度检测：离线解析 JWT 套餐与有效期，不发起外网轮询
    const q1 = await refreshAccountQuota(store, { id: cx.account.id })
    assert.equal(q1.ok, true)
    assert.equal(q1.cached, false)
    assert.equal(q1.quota.planTierDetected, 'pro')
    assert.equal(q1.account.planTier, 'pro')

    // 60s 内再次点击应命中冷却缓存
    const q2 = await refreshAccountQuota(store, { id: cx.account.id })
    assert.equal(q2.cached, true)
    assert.ok(q2.cooldownRemainingSec > 0 && q2.cooldownRemainingSec <= 60)
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Recycle Bin: provider/account/instance 删除自动归档 30 天、列表零密钥泄露与无损恢复/彻底清理', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m8-rec-'))
  const homeDir = path.join(root, 'home')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-rec-1',
      name: 'Trashable Provider',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-top-secret-trash-test',
      models: [{ id: 'gpt-5' }],
      defaultModel: 'gpt-5',
      enabled: true,
    }, null, 10))
    const acc = saveAccount(store, { service: 'claude', label: 'Trashable Claude', token: 'sk-ant-trash-secret' }, { homeDir })
    saveInstance(store, { id: 'inst-rec-1', appId: 'claude-code', name: 'Trashable Inst' }, { homeDir, openclawDir })

    store.deleteProvider('prov-rec-1')
    deleteAccount(store, { id: acc.account.id })
    store.deleteAppInstance('inst-rec-1')

    const items = store.listRecycleBin()
    assert.equal(items.length, 3)
    const rawDump = JSON.stringify(items)
    assert.equal(rawDump.includes('sk-top-secret-trash-test'), false, '回收站列表严禁泄露渠道密钥')
    assert.equal(rawDump.includes('sk-ant-trash-secret'), false, '回收站列表严禁泄露账号 Token')
    assert.equal(rawDump.includes('payload'), false)

    for (const it of items) {
      assert.ok(it.daysRemaining >= 29 && it.daysRemaining <= 30)
      store.restoreRecycleItem(it.id)
    }
    assert.equal(store.getProviderPrivate('prov-rec-1')?.apiKey, 'sk-top-secret-trash-test')
    assert.equal(store.getOfficialAccount(acc.account.id)?.label, 'Trashable Claude')
    assert.equal(store.getAppInstance('inst-rec-1')?.name, 'Trashable Inst')
    assert.equal(store.listRecycleBin().length, 0)

    store.deleteProvider('prov-rec-1')
    const purgeRes = store.purgeRecycleBin({ all: true })
    assert.equal(purgeRes.purged, 1)
    assert.equal(store.listRecycleBin().length, 0)
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
