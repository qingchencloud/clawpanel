import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import {
  planAppApply,
  applyAppPlan,
  detectAllApps,
  getCommonConfig,
  saveCommonConfig,
} from '../scripts/switch/adapters.js'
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
    assert.equal(ccPlan.files.length, 2)
    assert.equal(ccPlan.files[0].changed, true)
    assert.match(ccPlan.files[0].diff, /ANTHROPIC_BASE_URL/)
    assert.match(ccPlan.files[1].after, /"hasCompletedOnboarding": true/)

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
    assert.equal(ccAfter.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
    const onboardDoc = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'))
    assert.equal(onboardDoc.hasCompletedOnboarding, true)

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

    // 4. detectAllApps 返回完整 32 个应用（Tier 1 + Tier 2 + 心甜Claw 全量）且识别出 gemini-cli 为 router 模式
    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(apps.length, 32)
    const gemApp = apps.find(a => a.id === 'gemini-cli')
    assert.equal(gemApp.liveMode, 'router')
    const agApp = apps.find(a => a.id === 'antigravity')
    assert.ok(agApp)
    assert.equal(agApp.installed, false, '~/.gemini/.env 不应误判 antigravity 已安装')
    assert.ok(apps.some(a => a.id === 'chatgpt'))
    assert.ok(apps.some(a => a.id === 'grok-build'))
    assert.ok(apps.some(a => a.id === 'devin-desktop'))
    assert.equal(apps.some(a => a.id === 'cursor'), false)
    assert.equal(apps.some(a => a.id === 'windsurf'), false)
    assert.ok(apps.some(a => a.id === 'aider'))
    assert.ok(apps.some(a => a.id === 'xintian-claw'))
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('严格 JSONC/YAML 防覆盖、通用配置片段、Claude/Codex/Hermes/Pi/Aider/DSH/ZCode 与 ~/ 目录展开', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-adp2-home-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-anth',
      name: 'Anthropic',
      presetKey: 'anthropic',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-key-9999',
      models: [{ id: 'claude-sonnet-4-5', name: 'Claude 4.5' }],
      defaultModel: 'claude-sonnet-4-5',
      providerConfig: { apiKeyField: 'ANTHROPIC_API_KEY' },
    }, null, 10))

    // 1. JSONC 合法解析 + Common Config + 清理冲突 ANTHROPIC_AUTH_TOKEN / 过期模型
    const customClaudeDir = path.join(homeDir, 'custom-cc')
    fs.mkdirSync(customClaudeDir, { recursive: true })
    store.upsertAppPreference({ appId: 'claude-code', visible: true, customConfigDir: '~/custom-cc' })
    fs.writeFileSync(
      path.join(customClaudeDir, 'settings.json'),
      '// comment\n{\n  "permissions": { "allow": ["Read",], },\n  "env": { "ANTHROPIC_AUTH_TOKEN": "stale-tok", "ANTHROPIC_DEFAULT_SONNET_MODEL": "stale-sonnet", },\n}\n',
      'utf8'
    )
    saveCommonConfig(store, {
      appId: 'claude-code',
      snippet: { includeCoAuthoredBy: false, env: { SHARED_FLAG: 'yes' } },
    })
    assert.equal(getCommonConfig(store, 'claude-code').snippet.includeCoAuthoredBy, false)

    applyAppPlan(store, {
      appId: 'claude-code',
      routeMode: 'direct',
      providerId: 'p-anth',
      modelId: '',
      tierModels: {},
    }, { homeDir, openclawDir })

    const ccCustomAfter = JSON.parse(fs.readFileSync(path.join(customClaudeDir, 'settings.json'), 'utf8'))
    assert.equal(ccCustomAfter.includeCoAuthoredBy, false)
    assert.equal(ccCustomAfter.env.SHARED_FLAG, 'yes')
    assert.equal(ccCustomAfter.env.ANTHROPIC_API_KEY, 'sk-ant-key-9999')
    assert.equal(ccCustomAfter.env.ANTHROPIC_AUTH_TOKEN, undefined)
    assert.equal(ccCustomAfter.env.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined)
    assert.ok(fs.existsSync(path.join(customClaudeDir, '.claude.json')), '自定义/CLAUDE_CONFIG_DIR 应写 .claude.json')

    // 损坏 JSON 必须显式报错拒写
    fs.writeFileSync(path.join(customClaudeDir, 'settings.json'), '{ malformed', 'utf8')
    assert.throws(() => planAppApply(store, {
      appId: 'claude-code',
      routeMode: 'direct',
      providerId: 'p-anth',
      modelId: 'm',
    }, { homeDir, openclawDir }), /不是合法的 JSON/)

    // 2. Codex auth.json OAuth 残留清理
    const codexDir = path.join(homeDir, '.codex')
    fs.mkdirSync(codexDir, { recursive: true })
    fs.writeFileSync(codexDir + '/auth.json', JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'old' },
      last_refresh: '2026-01-01',
      keep: 1,
    }), 'utf8')
    applyAppPlan(store, { appId: 'codex', routeMode: 'router', modelId: 'gpt-5-codex' }, { homeDir, openclawDir, activeRouterPort: 18799 })
    const codexAuthAfter = JSON.parse(fs.readFileSync(path.join(codexDir, 'auth.json'), 'utf8'))
    assert.equal(codexAuthAfter.tokens, undefined)
    assert.equal(codexAuthAfter.last_refresh, undefined)
    assert.equal(codexAuthAfter.auth_mode, undefined)
    assert.equal(codexAuthAfter.keep, 1)

    // 3. Hermes 切 Anthropic 清理过期 OPENAI_BASE_URL + YAML 损坏保护
    const hermesDir = path.join(homeDir, '.hermes')
    fs.mkdirSync(hermesDir, { recursive: true })
    fs.writeFileSync(path.join(hermesDir, '.env'), 'OPENAI_BASE_URL=https://old.example/v1\nOPENAI_API_KEY=old\n', 'utf8')
    applyAppPlan(store, { appId: 'hermes', routeMode: 'direct', providerId: 'p-anth', modelId: 'claude-sonnet-4-5' }, { homeDir, openclawDir })
    const hermesEnvAfter = fs.readFileSync(path.join(hermesDir, '.env'), 'utf8')
    assert.ok(!hermesEnvAfter.includes('OPENAI_BASE_URL='))
    assert.ok(hermesEnvAfter.includes('ANTHROPIC_API_KEY=sk-ant-key-9999'))

    // 4. Aider 防双 openai/openai/ 前缀 + 坏 YAML 拒写
    const aiderFile = path.join(homeDir, '.aider.conf.yml')
    fs.writeFileSync(aiderFile, '# user comment\nauto-commits: false\n', 'utf8')
    applyAppPlan(store, { appId: 'aider', routeMode: 'direct', providerId: 'p-anth', modelId: 'openai/gpt-4o' }, { homeDir, openclawDir })
    const aiderText = fs.readFileSync(aiderFile, 'utf8')
    assert.ok(aiderText.includes('# user comment'))
    assert.ok(aiderText.includes('model: "openai/gpt-4o"'))
    assert.ok(!aiderText.includes('openai/openai/'))
    fs.writeFileSync(aiderFile, 'bad: [unclosed', 'utf8')
    assert.throws(() => planAppApply(store, { appId: 'aider', routeMode: 'direct', providerId: 'p-anth', modelId: 'm' }, { homeDir, openclawDir }), /YAML/)

    // 5. Pi / Oh My Pi / DeepSeek Harness / ZCode 文案与检测
    applyAppPlan(store, { appId: 'pi', routeMode: 'router', modelId: 'deepseek-chat' }, { homeDir, openclawDir, activeRouterPort: 18799 })
    applyAppPlan(store, { appId: 'deepseek-harness', routeMode: 'router', modelId: 'deepseek-chat' }, { homeDir, openclawDir, activeRouterPort: 18799 })
    const zcPlan = planAppApply(store, { appId: 'zcode', routeMode: 'router', modelId: 'glm-4' }, { homeDir, openclawDir, activeRouterPort: 18799 })
    assert.match(zcPlan.files[0].summary, /ZCode/)
    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(apps.find(a => a.id === 'pi').liveMode, 'router')
    assert.equal(apps.find(a => a.id === 'deepseek-harness').liveMode, 'router')
    assert.equal(apps.find(a => a.id === 'chatgpt').liveMode, 'router')
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})
