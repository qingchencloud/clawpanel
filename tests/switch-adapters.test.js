import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { planAppApply, applyAppPlan, detectAllApps } from '../scripts/switch/adapters.js'
import { restoreSnapshot } from '../scripts/switch/snapshot.js'

test('Claude Code / Codex / Gemini CLI 无损精准 Patch + Diff 预览 + 字节级一键回滚', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-adp-home-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-1',
      name: 'DeepSeek 主站',
      presetKey: 'deepseek',
      protocol: 'openai-completions',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-99999999',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek V3' }],
      defaultModel: 'deepseek-chat',
    }, null, 10))

    // 1. Claude Code: 保留已有 hooks 与其他 env
    const claudeDir = path.join(homeDir, '.claude')
    fs.mkdirSync(claudeDir, { recursive: true })
    const claudeOrig = JSON.stringify({
      permissions: { allow: ['Bash(git status)'] },
      env: { CUSTOM_FLAG: 'keep-me' },
    }, null, 2) + '\n'
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), claudeOrig, 'utf8')

    const ccPlan = planAppApply(store, {
      appId: 'claude-code',
      routeMode: 'router',
      providerId: 'p-1',
      modelId: 'deepseek-chat',
      tierModels: { sonnet: 'deepseek-chat' },
    }, { homeDir, openclawDir })
    assert.equal(ccPlan.files.length, 1)
    assert.equal(ccPlan.files[0].changed, true)
    assert.match(ccPlan.files[0].diff, /ANTHROPIC_BASE_URL/)

    const ccReceipt = applyAppPlan(store, {
      appId: 'claude-code',
      routeMode: 'router',
      providerId: 'p-1',
      modelId: 'deepseek-chat',
      tierModels: { sonnet: 'deepseek-chat' },
    }, { homeDir, openclawDir })
    const ccAfter = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'))
    assert.equal(ccAfter.permissions.allow[0], 'Bash(git status)')
    assert.equal(ccAfter.env.CUSTOM_FLAG, 'keep-me')
    assert.match(ccAfter.env.ANTHROPIC_BASE_URL, /127\.0\.0\.1:\d+\/app\/claude-code/)
    assert.equal(ccAfter.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'deepseek-chat')

    // 回滚 Claude Code -> 字节级还原
    restoreSnapshot(store, ccReceipt.snapshots[0].id)
    assert.equal(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'), claudeOrig)

    // 2. Codex CLI: 保留原 TOML 注释与自定义段，保留 auth.json 已有字段
    const codexDir = path.join(homeDir, '.codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const codexOrig = '# My Codex comment\napproval_policy = "on-request"\nmodel = "gpt-4o"\n'
    fs.writeFileSync(path.join(codexDir, 'config.toml'), codexOrig, 'utf8')
    fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ existingField: 123 }, null, 2), 'utf8')

    const codexReceipt = applyAppPlan(store, {
      appId: 'codex',
      routeMode: 'router',
      providerId: 'p-1',
      modelId: 'deepseek-chat',
    }, { homeDir, openclawDir })
    const tomlAfter = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8')
    assert.ok(tomlAfter.includes('# My Codex comment'))
    assert.ok(tomlAfter.includes('approval_policy = "on-request"'))
    assert.ok(tomlAfter.includes('model_provider = "clawpanel"'))
    const authAfter = JSON.parse(fs.readFileSync(path.join(codexDir, 'auth.json'), 'utf8'))
    assert.equal(authAfter.existingField, 123)
    assert.ok(authAfter.OPENAI_API_KEY)

    restoreSnapshot(store, codexReceipt.snapshots[0].id)
    assert.equal(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8'), codexOrig)

    // 3. Gemini CLI: 保留原 .env 注释与无关变量
    const gemDir = path.join(homeDir, '.gemini')
    fs.mkdirSync(gemDir, { recursive: true })
    const gemOrig = '# Gemini custom env\nFOO=bar\n'
    fs.writeFileSync(path.join(gemDir, '.env'), gemOrig, 'utf8')
    applyAppPlan(store, {
      appId: 'gemini-cli',
      routeMode: 'router',
      providerId: 'p-1',
      modelId: 'gemini-2.5-pro',
    }, { homeDir, openclawDir })
    const gemAfter = fs.readFileSync(path.join(gemDir, '.env'), 'utf8')
    assert.ok(gemAfter.includes('# Gemini custom env'))
    assert.ok(gemAfter.includes('FOO=bar'))
    assert.match(gemAfter, /GOOGLE_GEMINI_BASE_URL=http:\/\/127\.0\.0\.1:\d+\/app\/gemini-cli/)

    // 4. detectAllApps 返回完整 17 个 Tier-1 工具且识别出 gemini-cli 为 router 模式
    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(apps.length, 17)
    const gemApp = apps.find(a => a.id === 'gemini-cli')
    assert.equal(gemApp.liveMode, 'router')
    assert.ok(apps.some(a => a.id === 'antigravity'))
    assert.ok(apps.some(a => a.id === 'chatgpt'))
    assert.ok(apps.some(a => a.id === 'qwen-code'))
    assert.ok(apps.some(a => a.id === 'kimi-code'))
    assert.ok(apps.some(a => a.id === 'cursor'))
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})
