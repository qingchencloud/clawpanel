import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { createSwitchRuntime } from '../scripts/switch/index.js'
import { applyAppPlan, detectAllApps } from '../scripts/switch/adapters.js'
import {
  normalizeMcpInput,
  renderMcpForFormat,
  parseMcpFromFormat,
  applyMcpSync,
  importMcpFromApps,
} from '../scripts/switch/mcp.js'
import {
  savePromptPreset,
  applyPromptPreset,
  importPromptFromApp,
  listPromptsOverview,
} from '../scripts/switch/prompts.js'
import {
  listSkillsOverview,
  scanImportSkill,
  toggleSkillApps,
  installSkill,
  deleteSkill,
} from '../scripts/switch/skills-hub.js'
import { restoreSnapshot } from '../scripts/switch/snapshot.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturePath = path.join(__dirname, 'fixtures', 'switch', 'mcp-codec-cases.json')

test('MCP 编解码黄金夹具：Codex 无损 TOML 与 OpenCode 原生 Schema 双端等价', () => {
  const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))

  const tc = fx.codexTomlStdioAndHttp
  const servers = tc.servers.map(s => normalizeMcpInput(s))
  const managed = new Set(tc.managedIds)
  const out = renderMcpForFormat('codex-toml', tc.source, servers, managed)
  for (const needle of tc.mustContain) {
    assert.ok(out.includes(needle), `Codex TOML MCP 缺少预期片段: ${needle}\n实际:\n${out}`)
  }
  const parsed = parseMcpFromFormat('codex-toml', out)
  assert.ok(parsed.some(p => p.id === 'context7' && p.command === 'npx'))
  assert.ok(parsed.some(p => p.id === 'remote-docs' && p.url === 'https://mcp.example.com/v1'))
  assert.ok(parsed.some(p => p.id === 'unmanaged_local'))

  const oc = fx.opencodeJsonSchema
  const ocServers = oc.servers.map(s => normalizeMcpInput(s))
  const ocOut = renderMcpForFormat('opencode-json', oc.source, ocServers, new Set(oc.managedIds))
  const ocDoc = JSON.parse(ocOut)
  assert.equal(ocDoc.mcp['keep-manual'].url, 'https://manual.test')
  assert.equal(ocDoc.mcp.filesystem.type, 'local')
  assert.deepEqual(ocDoc.mcp.filesystem.command, ['npx', '-y', '@modelcontextprotocol/server-filesystem', '/workspace'])
  assert.equal(ocDoc.mcp['cloud-mcp'].type, 'remote')

  // QA 回归：当中心库为 0 项且无托管项需要移除时，必须逐字节保留原文件（不插入空 mcpServers 或重排格式）
  const rawCompact = '{"theme":"dark","custom":[1,2,3]}'
  assert.equal(renderMcpForFormat('json-mcp-servers', rawCompact, [], new Set()), rawCompact)
  assert.equal(renderMcpForFormat('opencode-json', rawCompact, [], new Set()), rawCompact)
  assert.equal(renderMcpForFormat('codex-toml', tc.source, [], new Set(['nonexistent'])), tc.source)
})

test('跨工具 MCP 矩阵同步：Antigravity / Cursor / Codex+ChatGPT 共享文件去重 / Gemini / 双向导入与快照回滚', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m2-mcp-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 准备本机已有的 Antigravity MCP 与 Cursor MCP（含手写未纳管项）
    const agCfg = path.join(homeDir, '.gemini', 'config', 'mcp_config.json')
    fs.mkdirSync(path.dirname(agCfg), { recursive: true })
    fs.writeFileSync(agCfg, JSON.stringify({
      mcpServers: {
        'manual-ag': { command: 'node', args: ['/keep-ag.js'] },
      },
    }, null, 2) + '\n', 'utf8')

    const cursorCfg = path.join(homeDir, '.cursor', 'mcp.json')
    fs.mkdirSync(path.dirname(cursorCfg), { recursive: true })
    fs.writeFileSync(cursorCfg, JSON.stringify({
      mcpServers: {
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
      },
    }, null, 2) + '\n', 'utf8')

    // 1. 一键从本机工具导入（兼容旧 ~/.cursor/mcp.json 自动归入 grok-build）
    const imp = importMcpFromApps(store, { homeDir, openclawDir })
    assert.equal(imp.imported, 2)
    assert.ok(imp.scannedApps.includes('antigravity'))
    assert.ok(imp.scannedApps.includes('grok-build'))

    // 2. 新建一个跨 Codex + ChatGPT + Antigravity + Gemini 的 MCP
    // 注意：codex 勾选 s-a，chatgpt 勾选 s-b，两者共享 ~/.codex/config.toml 时绝不能互相覆盖！
    store.upsertMcpServer(normalizeMcpInput({
      id: 'ctx7',
      name: 'Context7',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      enabledApps: ['codex', 'antigravity', 'gemini-cli'],
    }))
    store.upsertMcpServer(normalizeMcpInput({
      id: 'http-docs',
      name: 'HTTP Docs',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      enabledApps: ['chatgpt', 'gemini-cli'],
    }))

    const syncRes = applyMcpSync(store, { homeDir, openclawDir })
    assert.ok(syncRes.filesWritten.length >= 3)

    // 验证 ~/.codex/config.toml 同时包含 codex 的 ctx7 和 chatgpt 的 http-docs
    const codexToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8')
    assert.ok(codexToml.includes('[mcp_servers.ctx7]'))
    assert.ok(codexToml.includes('[mcp_servers.http-docs]'))

    // 验证 Antigravity 保留了原 manual-ag 并新增 ctx7
    const agAfter = JSON.parse(fs.readFileSync(agCfg, 'utf8'))
    assert.ok(agAfter.mcpServers['manual-ag'])
    assert.equal(agAfter.mcpServers.ctx7.command, 'npx')

    // 验证 Gemini CLI 使用 httpUrl 映射 HTTP 传输
    const gemAfter = JSON.parse(fs.readFileSync(path.join(homeDir, '.gemini', 'settings.json'), 'utf8'))
    assert.equal(gemAfter.mcpServers['http-docs'].httpUrl, 'https://docs.example.com/mcp')

    // 验证快照一键回滚 Antigravity 配置
    const agSnap = syncRes.snapshots.find(s => s.filePath === agCfg)
    assert.ok(agSnap)
    restoreSnapshot(store, agSnap.id)
    const agRestored = JSON.parse(fs.readFileSync(agCfg, 'utf8'))
    assert.equal(agRestored.mcpServers.ctx7, undefined)
    assert.ok(agRestored.mcpServers['manual-ag'])
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('跨工具全局 Prompts 预设：应用 Diff + 快照回滚 + 反向导入', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m2-prompt-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    const claudeMd = path.join(homeDir, '.claude', 'CLAUDE.md')
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true })
    fs.writeFileSync(claudeMd, '# Original Claude Rules\n', 'utf8')

    // 从现有 Claude Code 导入为预设
    const imported = importPromptFromApp(store, { appId: 'claude-code', homeDir, openclawDir })
    assert.match(imported.preset.content, /Original Claude Rules/)

    // 新建并同步到 Claude Code + Antigravity + Qwen Code
    const saved = savePromptPreset(store, {
      id: 'team-std',
      name: '团队规范',
      content: '# 团队开发规范\n\n- 严禁硬编码密钥\n',
      targetApps: ['claude-code', 'antigravity', 'qwen-code'],
    })
    const dry = applyPromptPreset(store, {
      presetId: saved.preset.id,
      appIds: ['claude-code', 'antigravity', 'qwen-code'],
      dryRun: true,
      homeDir,
      openclawDir,
    })
    assert.equal(dry.files.length, 3)
    assert.ok(dry.files.every(f => f.changed))

    const res = applyPromptPreset(store, {
      presetId: saved.preset.id,
      appIds: ['claude-code', 'antigravity', 'qwen-code'],
      dryRun: false,
      homeDir,
      openclawDir,
    })
    assert.equal(res.filesWritten.length, 3)
    assert.match(fs.readFileSync(path.join(homeDir, '.gemini', 'GEMINI.md'), 'utf8'), /严禁硬编码密钥/)
    assert.match(fs.readFileSync(path.join(homeDir, '.qwen', 'QWEN.md'), 'utf8'), /严禁硬编码密钥/)

    const overview = listPromptsOverview(store, { homeDir, openclawDir })
    const agLive = overview.liveApps.find(a => a.appId === 'antigravity')
    assert.equal(agLive.matchedPresetId, 'team-std')

    // 回滚 CLAUDE.md 至原始版本
    const ccSnap = res.snapshots.find(s => s.filePath === claudeMd)
    restoreSnapshot(store, ccSnap.id)
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# Original Claude Rules\n')
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('跨工具 Skills 中心仓：扫描发现 Antigravity 技能 -> 纳管 -> 多工具分发 -> 安全取消不删原生文件', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m2-skills-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 1. 模拟用户在 ~/.agents/skills/my-audit 放了一个 Antigravity 技能
    const agSkill = path.join(homeDir, '.agents', 'skills', 'my-audit')
    fs.mkdirSync(agSkill, { recursive: true })
    fs.writeFileSync(path.join(agSkill, 'SKILL.md'), '---\nname: Security Audit\ndescription: Audit code safely\n---\n\nCheck inputs.\n', 'utf8')

    const before = listSkillsOverview(store, { homeDir, openclawDir })
    const found = before.discovered.find(d => d.slug === 'my-audit')
    assert.ok(found, '应发现 ~/.agents/skills/my-audit')
    assert.equal(found.name, 'Security Audit')

    // 2. 纳管进中心仓，再分发给 Claude Code 与 Grok Build（旧 cursor 目录不存在时写入 ~/.grok/skills）
    scanImportSkill(store, { sourcePath: agSkill, sourceAppId: 'antigravity', openclawDir })
    const toggled = toggleSkillApps(store, {
      slug: 'my-audit',
      enabledApps: ['antigravity', 'claude-code', 'grok-build'],
      homeDir,
      openclawDir,
    })
    assert.ok(toggled.skill.enabledApps.includes('claude-code'))
    assert.ok(toggled.skill.enabledApps.includes('grok-build'))
    assert.ok(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'my-audit', 'SKILL.md')))
    assert.ok(fs.existsSync(path.join(homeDir, '.grok', 'skills', 'my-audit', 'SKILL.md')))

    // 3. 取消勾选 Claude Code 与 Antigravity：
    // Claude Code 是托管分发，应安全清理；Antigravity 原生目录未受管，必须保留不误删！
    const off = toggleSkillApps(store, {
      slug: 'my-audit',
      enabledApps: ['grok-build'],
      homeDir,
      openclawDir,
    })
    assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'my-audit')), false)
    assert.equal(fs.existsSync(path.join(agSkill, 'SKILL.md')), true, '原生未托管 Skill 绝不能被误删')
    assert.ok(off.warnings.some(w => w.includes('原生目录')))

    // 4. 自定义新建 Skill 并删除
    installSkill(store, {
      sourceType: 'custom',
      slug: 'custom-qa',
      name: 'QA Helper',
      description: 'Run QA checks',
      content: 'Step 1: run tests',
      enabledApps: ['claude-code'],
    }, { homeDir, openclawDir })
    assert.ok(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'custom-qa', 'SKILL.md')))
    deleteSkill(store, { slug: 'custom-qa', homeDir, openclawDir })
    assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'skills', 'custom-qa')), false)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('Tier 1 新增应用适配器：Qwen Code / Kimi Code / MiniMax Code / Qoder CN 版与显隐偏好', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m2-tier1-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-cn',
      name: 'Moonshot',
      presetKey: 'moonshot',
      protocol: 'openai-completions',
      baseUrl: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-kimi-12345',
      models: [{ id: 'kimi-k2' }],
      defaultModel: 'kimi-k2',
    }, null, 10))

    // Qwen Code
    applyAppPlan(store, { appId: 'qwen-code', routeMode: 'router', providerId: 'p-cn', modelId: 'kimi-k2' }, { homeDir, openclawDir })
    assert.match(fs.readFileSync(path.join(homeDir, '.qwen', '.env'), 'utf8'), /OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:\d+\/app\/qwen-code\/v1/)

    // Kimi Code（无损 TOML）
    fs.mkdirSync(path.join(homeDir, '.kimi-code'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.kimi-code', 'config.toml'), '# Kimi user note\n', 'utf8')
    applyAppPlan(store, { appId: 'kimi-code', routeMode: 'direct', providerId: 'p-cn', modelId: 'kimi-k2' }, { homeDir, openclawDir })
    const kimiToml = fs.readFileSync(path.join(homeDir, '.kimi-code', 'config.toml'), 'utf8')
    assert.ok(kimiToml.includes('# Kimi user note'))
    assert.ok(kimiToml.includes('default_model = "kimi-k2"'))
    assert.ok(kimiToml.includes('base_url = "https://api.moonshot.cn/v1"'))

    // MiniMax Code（YAML）
    applyAppPlan(store, { appId: 'minimax-code', routeMode: 'router', providerId: 'p-cn', modelId: 'MiniMax-M2.5' }, { homeDir, openclawDir })
    assert.match(fs.readFileSync(path.join(homeDir, '.minimax', 'config.yaml'), 'utf8'), /custom_provider:/)

    // Qoder CLI 切换为国内版目录 ~/.qoder-cn
    store.upsertAppPreference({ appId: 'qoder-cli', visible: true, pinned: true, customConfigDir: '', edition: 'cn', sortOrder: 10 })
    applyAppPlan(store, { appId: 'qoder-cli', routeMode: 'router', providerId: 'p-cn', modelId: 'kimi-k2' }, { homeDir, openclawDir })
    assert.ok(fs.existsSync(path.join(homeDir, '.qoder-cn', 'settings.json')))

    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const qoder = apps.find(a => a.id === 'qoder-cli')
    assert.equal(qoder.preference.pinned, true)
    assert.equal(qoder.liveMode, 'router')
    assert.ok(qoder.configDir.endsWith('.qoder-cn'))
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('createSwitchRuntime switch_mcp_save / switch_mcp_delete 委托 mcp.js 维护 tombstones 与 known_ids', async () => {
  const openclawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-m2-rt-mcp-'))
  const rt = createSwitchRuntime({ getOpenclawDir: () => openclawDir })
  try {
    const { store } = await rt.ensureReady()
    await rt.handlers.switch_mcp_save({
      server: { id: 'rt-mcp', name: 'RT MCP', transport: 'stdio', command: 'npx', args: ['-y', 'rt-mcp'] },
      autoSync: false,
    })
    assert.ok((store.getMetaJson('mcp_known_ids') || []).includes('rt-mcp'))
    await rt.handlers.switch_mcp_delete({ id: 'rt-mcp', autoSync: false })
    assert.ok((store.getMetaJson('mcp_tombstones') || []).includes('rt-mcp'))
    await rt.handlers.switch_mcp_save({
      server: { id: 'rt-mcp', name: 'RT MCP', transport: 'stdio', command: 'npx', args: ['-y', 'rt-mcp'] },
      autoSync: false,
    })
    assert.equal((store.getMetaJson('mcp_tombstones') || []).includes('rt-mcp'), false)
  } finally {
    await rt.dispose()
    fs.rmSync(openclawDir, { recursive: true, force: true })
  }
})
