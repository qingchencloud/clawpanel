import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  APP_CATALOG,
  canonicalAppId,
  detectDesktopAppInstalled,
  findCatalogApp,
  resolveAppPaths,
} from '../scripts/switch/catalog.js'
import { openSwitchStore } from '../scripts/switch/db.js'
import { detectAllApps, planAppApply } from '../scripts/switch/adapters.js'
import { listSessions, readSessionDetail, deleteSession } from '../scripts/switch/sessions.js'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')

test('2027 应用目录现代化：28 款应用、Grok Build 升 Tier-1 IDE、Devin Desktop 替换 Windsurf、静默别名零报错', () => {
  assert.equal(APP_CATALOG.length, 28)
  assert.equal(APP_CATALOG.some(a => a.id === 'cursor'), false)
  assert.equal(APP_CATALOG.some(a => a.id === 'windsurf'), false)

  const grok = findCatalogApp('grok-build')
  assert.ok(grok)
  assert.equal(grok.kind, 'ide')
  assert.equal(grok.tier, 1)
  assert.equal(grok.name, 'Grok Build')
  assert.equal(grok.binary, 'grok')
  assert.equal(grok.downloadUrl, 'https://x.ai')
  assert.equal(grok.description, 'xAI Grok Build（原 Cursor，统一同步 MCP、全局规则与 Skills）')
  assert.deepEqual(grok.capabilities, { provider: false, mcp: true, prompt: true, skills: true, sessions: false })
  assert.equal(grok.mcpFormat, 'json-mcp-servers')

  const devin = findCatalogApp('devin-desktop')
  assert.ok(devin)
  assert.equal(devin.kind, 'ide')
  assert.equal(devin.tier, 2)
  assert.equal(devin.name, 'Devin Desktop')
  assert.equal(devin.glyph, 'DV')
  assert.equal(devin.binary, 'devin')
  assert.equal(devin.downloadUrl, 'https://cognition.ai')
  assert.equal(devin.description, 'Cognition Devin Desktop（原 Windsurf，统一同步 MCP 与 Skills）')
  assert.deepEqual(devin.capabilities, { provider: false, mcp: true, prompt: false, skills: true, sessions: false })
  assert.equal(devin.mcpFormat, 'json-mcp-servers')

  assert.equal(
    findCatalogApp('antigravity')?.description,
    'Google Antigravity 工作台与 CLI（新一代主力环境，MCP / 规则 / Skills）'
  )
  assert.equal(
    findCatalogApp('gemini-cli')?.description,
    'Google Gemini 独立终端 CLI（API Key / Cloud 接入）'
  )

  // 静默历史别名映射
  assert.equal(canonicalAppId('cursor'), 'grok-build')
  assert.equal(canonicalAppId('windsurf'), 'devin-desktop')
  assert.equal(canonicalAppId('claude-code'), 'claude-code')
  assert.equal(findCatalogApp('cursor')?.id, 'grok-build')
  assert.equal(findCatalogApp('windsurf')?.id, 'devin-desktop')
})

test('2027 路径回退与历史 DB 兼容：Grok Build 回退 ~/.cursor、Devin Desktop 回退 ~/.codeium/windsurf', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-2027-compat-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 1. 干净环境默认指向 ~/.grok 与 ~/.devin
    const freshGrok = resolveAppPaths('grok-build', { homeDir, openclawDir })
    assert.equal(freshGrok.configDir, path.join(homeDir, '.grok'))
    assert.equal(freshGrok.mcpFile, path.join(homeDir, '.grok', 'mcp.json'))
    assert.equal(freshGrok.promptFile, path.join(homeDir, '.grok', 'GROK.md'))
    assert.equal(freshGrok.skillsDir, path.join(homeDir, '.grok', 'skills'))

    const freshDevin = resolveAppPaths('devin-desktop', { homeDir, openclawDir })
    assert.equal(freshDevin.configDir, path.join(homeDir, '.devin'))
    assert.equal(freshDevin.mcpFile, path.join(homeDir, '.devin', 'mcp.json'))
    assert.equal(freshDevin.skillsDir, path.join(homeDir, '.devin', 'skills'))

    // 2. 存在旧版 ~/.cursor 与 ~/.codeium/windsurf 时自动平滑回退
    const cursorDir = path.join(homeDir, '.cursor')
    fs.mkdirSync(cursorDir, { recursive: true })
    fs.writeFileSync(path.join(cursorDir, 'mcp.json'), '{"mcpServers":{}}\n', 'utf8')
    const legacyGrok = resolveAppPaths('grok-build', { homeDir, openclawDir })
    assert.equal(legacyGrok.configDir, cursorDir)
    assert.equal(legacyGrok.mcpFile, path.join(cursorDir, 'mcp.json'))
    assert.equal(legacyGrok.promptFile, path.join(cursorDir, 'rules', 'clawpanel-global.mdc'))
    assert.equal(legacyGrok.skillsDir, path.join(cursorDir, 'skills'))
    // 通过旧别名 cursor 查询同样不抛错且路径完全一致
    assert.deepEqual(resolveAppPaths('cursor', { homeDir, openclawDir }), legacyGrok)

    const windsurfDir = path.join(homeDir, '.codeium', 'windsurf')
    fs.mkdirSync(windsurfDir, { recursive: true })
    fs.writeFileSync(path.join(windsurfDir, 'mcp_config.json'), '{"mcpServers":{}}\n', 'utf8')
    const legacyDevin = resolveAppPaths('devin-desktop', { homeDir, openclawDir })
    assert.equal(legacyDevin.configDir, windsurfDir)
    assert.equal(legacyDevin.mcpFile, path.join(windsurfDir, 'mcp_config.json'))
    assert.equal(legacyDevin.skillsDir, path.join(windsurfDir, 'skills'))
    assert.deepEqual(resolveAppPaths('windsurf', { homeDir, openclawDir }), legacyDevin)

    // 桌面端检测同时识别历史目录
    assert.equal(detectDesktopAppInstalled('grok-build', homeDir, { platform: 'linux' }), true)
    assert.equal(detectDesktopAppInstalled('cursor', homeDir, { platform: 'linux' }), true)
    assert.equal(detectDesktopAppInstalled('devin-desktop', homeDir, { platform: 'linux' }), true)
    assert.equal(detectDesktopAppInstalled('windsurf', homeDir, { platform: 'linux' }), true)

    // 3. 旧 switch.db 中的 cursor / windsurf 资产绑定在 detectAllApps 中无缝映射至 grok-build / devin-desktop
    store.upsertMcpServer({
      id: 'legacy-mcp',
      name: 'Legacy MCP',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'demo-mcp'],
      enabledApps: ['cursor', 'windsurf'],
    })
    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const grokApp = apps.find(a => a.id === 'grok-build')
    const devinApp = apps.find(a => a.id === 'devin-desktop')
    assert.equal(grokApp.installed, true)
    assert.equal(grokApp.mcpEnabledCount, 1)
    assert.equal(devinApp.installed, true)
    assert.equal(devinApp.mcpEnabledCount, 1)

    // planAppApply 对旧别名也不抛未知工具
    const planLegacy = planAppApply(store, { appId: 'cursor', routeMode: 'router' }, { homeDir, openclawDir })
    assert.ok(planLegacy.warnings.some(w => w.includes('共享资产')))

    // 4. 一旦 ~/.grok/mcp.json 或 ~/.devin/mcp.json 存在，优先切换至新路径
    fs.mkdirSync(path.join(homeDir, '.grok'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.grok', 'mcp.json'), '{"mcpServers":{}}\n', 'utf8')
    const upgradedGrok = resolveAppPaths('grok-build', { homeDir, openclawDir })
    assert.equal(upgradedGrok.configDir, path.join(homeDir, '.grok'))
    assert.equal(upgradedGrok.promptFile, path.join(homeDir, '.grok', 'GROK.md'))

    fs.mkdirSync(path.join(homeDir, '.devin'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.devin', 'mcp.json'), '{"mcpServers":{}}\n', 'utf8')
    const upgradedDevin = resolveAppPaths('devin-desktop', { homeDir, openclawDir })
    assert.equal(upgradedDevin.configDir, path.join(homeDir, '.devin'))
    assert.equal(upgradedDevin.mcpFile, path.join(homeDir, '.devin', 'mcp.json'))
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('Devin Desktop 本地 SVG 图标与 switch-app-icons.js 别名映射审计', () => {
  const svgPath = path.join(ROOT, 'src', 'assets', 'app-icons', 'devin-desktop.svg')
  const svg = fs.readFileSync(svgPath, 'utf8')
  assert.match(svg, /^<svg\b[^>]*viewBox="0 0 24 24"/)
  assert.doesNotMatch(svg.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ''), /https?:\/\//i)
  assert.doesNotMatch(svg, /<script/i)

  const iconsSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'switch-app-icons.js'), 'utf8')
  assert.ok(iconsSrc.includes("devinDesktopSvg from '../assets/app-icons/devin-desktop.svg?raw'"))
  assert.ok(iconsSrc.includes("cursor: 'grok-build'"))
  assert.ok(iconsSrc.includes("windsurf: 'devin-desktop'"))
  assert.equal(fs.existsSync(path.join(ROOT, 'src', 'assets', 'app-icons', 'cursor.svg')), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'src', 'assets', 'app-icons', 'windsurf.svg')), false)
})

test('Traffic Analytics 升级：days 最高 3650、summary（含 cacheHitRate）、byModel 排行与增强 daily/byProvider', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-analytics-2027-'))
  const store = await openSwitchStore(dir)
  try {
    // 0 记录时 cacheHitRate 必须为 0、successRate 为 100
    const empty = store.queryTrafficAnalytics(3650)
    assert.equal(empty.days, 3650)
    assert.equal(empty.summary.requests, 0)
    assert.equal(empty.summary.cacheHitRate, 0)
    assert.equal(empty.summary.successRate, 100)
    assert.deepEqual(empty.byModel, [])

    const today = new Date().toISOString().slice(0, 10)
    store.insertTrafficLog({
      createdAt: `${today}T10:00:00.000Z`,
      appId: 'claude-code',
      providerId: 'p-1',
      providerName: 'Anthropic Direct',
      modelId: 'claude-sonnet-4-6',
      statusCode: 200,
      ttfbMs: 400,
      totalMs: 1200,
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 3000,
      cacheWriteTokens: 200,
      estimatedCostUsd: 0.05,
      isFailover: false,
    })
    store.insertTrafficLog({
      createdAt: `${today}T10:05:00.000Z`,
      appId: 'codex',
      providerId: 'p-2',
      providerName: 'OpenAI Backup',
      modelId: 'gpt-5.4',
      statusCode: 500,
      ttfbMs: 800,
      totalMs: 2400,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.01,
      isFailover: true,
    })
    store.insertTrafficLog({
      createdAt: '2025-01-15T08:00:00.000Z',
      appId: 'openclaw',
      providerId: 'p-1',
      providerName: 'Anthropic Direct',
      modelId: 'claude-opus-4-6',
      statusCode: 200,
      ttfbMs: 600,
      totalMs: 1800,
      inputTokens: 2000,
      outputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.12,
    })

    // 近 1 天仅包含今日 2 条
    const day1 = store.queryTrafficAnalytics(1)
    assert.equal(day1.days, 1)
    assert.equal(day1.summary.requests, 2)
    assert.equal(day1.summary.successCount, 1)
    assert.equal(day1.summary.errorCount, 1)
    assert.equal(day1.summary.successRate, 50)
    assert.equal(day1.summary.failoverCount, 1)
    assert.equal(day1.summary.avgTtfbMs, 600)
    assert.equal(day1.summary.avgTotalMs, 1800)
    assert.equal(day1.summary.inputTokens, 1000)
    assert.equal(day1.summary.outputTokens, 500)
    assert.equal(day1.summary.cacheReadTokens, 3000)
    assert.equal(day1.summary.cacheWriteTokens, 200)
    // 3000 / (1000 + 3000) * 100 = 75.0
    assert.equal(day1.summary.cacheHitRate, 75)
    assert.equal(day1.summary.estimatedCostUsd, 0.06)

    assert.equal(day1.daily.length, 1)
    assert.equal(day1.daily[0].errorCount, 1)
    assert.equal(day1.daily[0].errors, 1)
    assert.equal(day1.daily[0].inputTokens, 1000)
    assert.equal(day1.daily[0].cacheReadTokens, 3000)

    assert.equal(day1.byModel.length, 2)
    assert.equal(day1.byModel[0].modelId, 'claude-sonnet-4-6')
    assert.equal(day1.byModel[0].successCount, 1)
    assert.equal(day1.byModel[0].cacheReadTokens, 3000)
    assert.equal(day1.byModel[0].avgTtfbMs, 400)
    assert.equal(day1.byModel[0].costUsd, 0.05)

    assert.equal(day1.byProvider[0].providerId, 'p-1')
    assert.equal(day1.byProvider[0].successCount, 1)
    assert.equal(day1.byProvider[0].avgTtfbMs, 400)
    assert.equal(day1.byProvider[0].inputTokens, 1000)
    assert.equal(day1.byProvider[0].outputTokens, 500)

    // days = 3650 覆盖历史 2025 年记录，byModel 按 costUsd DESC 排第一为 claude-opus-4-6
    const allTime = store.queryTrafficAnalytics(3650)
    assert.equal(allTime.days, 3650)
    assert.equal(allTime.summary.requests, 3)
    assert.equal(allTime.byModel[0].modelId, 'claude-opus-4-6')
    assert.equal(allTime.byModel[0].costUsd, 0.12)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('OpenClaw 会话扫描、详情读取与安全路径白名单删除校验', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-openclaw-sess-'))
  try {
    const agentSessDir = path.join(homeDir, '.openclaw', 'agents', 'main', 'sessions')
    const rootSessDir = path.join(homeDir, '.openclaw', 'sessions')
    const nonSessAuth = path.join(homeDir, '.openclaw', 'agents', 'main', 'auth.json')
    fs.mkdirSync(agentSessDir, { recursive: true })
    fs.mkdirSync(rootSessDir, { recursive: true })

    const s1 = path.join(agentSessDir, 'oc-agent-1.jsonl')
    fs.writeFileSync(
      s1,
      [
        JSON.stringify({ type: 'session', id: 'oc-agent-1', cwd: '/workspace/clawpanel' }),
        JSON.stringify({ role: 'user', content: '检查 OpenClaw 会话扫描' }),
        JSON.stringify({ role: 'assistant', content: '已完成 OpenClaw 会话扫描' }),
      ].join('\n'),
      'utf8'
    )

    const s2 = path.join(rootSessDir, 'oc-root-2.jsonl')
    fs.writeFileSync(
      s2,
      [
        JSON.stringify({ role: 'user', content: '清理过期日志任务' }),
        JSON.stringify({ role: 'assistant', content: '已执行清理' }),
      ].join('\n'),
      'utf8'
    )

    // 非会话文件绝不能被扫描或允许删除
    fs.writeFileSync(nonSessAuth, '{"secret":"do-not-delete"}\n', 'utf8')

    const res = listSessions({ homeDir, appId: 'openclaw', limit: 20 })
    assert.equal(res.count, 2)
    assert.ok(res.sessions.every(s => s.appId === 'openclaw' && s.appName === 'OpenClaw' && s.resumeCmd === 'openclaw'))

    const agentSess = res.sessions.find(s => s.id === 'oc-agent-1')
    assert.ok(agentSess)
    assert.equal(agentSess.title, '检查 OpenClaw 会话扫描')
    assert.equal(agentSess.project, 'clawpanel')
    assert.equal(agentSess.messageCount, 2)

    const detail = readSessionDetail({ homeDir, filePath: s1 })
    assert.equal(detail.messages.length, 2)
    assert.equal(detail.messages[0].role, 'user')

    // 禁止删除非 sessions 目录下的 auth.json
    assert.throws(() => deleteSession({ homeDir, filePath: nonSessAuth }), /安全限制/)
    assert.equal(fs.existsSync(nonSessAuth), true)

    // 白名单内 OpenClaw 会话可安全删除
    assert.deepEqual(deleteSession({ homeDir, filePath: s1 }), { ok: true, deleted: true })
    assert.equal(fs.existsSync(s1), false)
    assert.deepEqual(deleteSession({ homeDir, filePath: s2 }), { ok: true, deleted: true })
    assert.equal(fs.existsSync(s2), false)
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})
