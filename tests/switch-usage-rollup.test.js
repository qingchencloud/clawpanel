/**
 * M6 离线全工具会话真实用量汇总 + 365 天热力图 + 结构化轮次折叠阅读器 + 32 应用目录回归测试
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { APP_CATALOG, findCatalogApp } from '../scripts/switch/catalog.js'
import { detectAllApps, applyAppPlan, planAppApply } from '../scripts/switch/adapters.js'
import { saveMcpServer, applyMcpSync, importMcpFromApps } from '../scripts/switch/mcp.js'
import { refreshSessionUsageRollup, readSessionDetail } from '../scripts/switch/sessions.js'

function makeTmpHome(prefix = 'cp-m6-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const openclawDir = path.join(home, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  return { home, openclawDir }
}

test('M6 离线会话用量汇总：增量 mtime/size 跳过、Codex 差分与 OpenAI cached_input 去重、Claude 流式 message.id 去重、Gemini JSON、OpenCode SQLite 与文件删除清理', async () => {
  const { home, openclawDir } = makeTmpHome('cp-m6-rollup-')
  const store = await openSwitchStore(openclawDir)
  try {
    const today = new Date().toISOString().slice(0, 10)

    // 1. Codex JSONL（含 total_token_usage + last_token_usage + cached_input_tokens 分拆不重复计入）
    const codexDir = path.join(home, '.codex', 'sessions', '2027', '01')
    fs.mkdirSync(codexDir, { recursive: true })
    const codexFile = path.join(codexDir, 'codex-1.jsonl')
    fs.writeFileSync(codexFile, [
      JSON.stringify({ type: 'session_meta', timestamp: `${today}T08:00:00.000Z`, payload: { id: 'cx-1', cwd: 'D:\\Projects\\alpha' } }),
      JSON.stringify({ type: 'response_item', timestamp: `${today}T08:00:01.000Z`, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect alpha' }] } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: `${today}T08:00:05.000Z`,
        payload: {
          type: 'token_count',
          info: {
            model: 'gpt-5.3-codex',
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50 },
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 200, reasoning_output_tokens: 50 },
          },
        },
      }),
      // 第二次仅有 cumulative total_token_usage（无 last_token_usage），应仅计算增量 delta
      JSON.stringify({
        type: 'event_msg',
        timestamp: `${today}T08:00:10.000Z`,
        payload: {
          type: 'token_count',
          info: {
            model: 'gpt-5.3-codex',
            total_token_usage: { input_tokens: 1500, cached_input_tokens: 700, output_tokens: 350, reasoning_output_tokens: 80 },
          },
        },
      }),
    ].join('\n') + '\n', 'utf8')

    // 2. Claude Code JSONL（流式同 message.id 多次块按末次覆盖去重）
    const claudeDir = path.join(home, '.claude', 'projects', 'beta')
    fs.mkdirSync(claudeDir, { recursive: true })
    const claudeFile = path.join(claudeDir, 'claude-1.jsonl')
    fs.writeFileSync(claudeFile, [
      JSON.stringify({ sessionId: 'cl-1', cwd: 'D:\\Projects\\beta', timestamp: `${today}T09:00:00.000Z`, message: { role: 'user', content: 'Fix bug' } }),
      JSON.stringify({ sessionId: 'cl-1', cwd: 'D:\\Projects\\beta', timestamp: `${today}T09:00:02.000Z`, message: { id: 'msg_stream_1', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Working' }], usage: { input_tokens: 300, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } }),
      JSON.stringify({ sessionId: 'cl-1', cwd: 'D:\\Projects\\beta', timestamp: `${today}T09:00:05.000Z`, message: { id: 'msg_stream_1', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Done!' }], usage: { input_tokens: 300, output_tokens: 120, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } }),
    ].join('\n') + '\n', 'utf8')

    // 3. Gemini Chat JSON
    const gemDir = path.join(home, '.gemini', 'tmp', 'gamma', 'chats')
    fs.mkdirSync(gemDir, { recursive: true })
    const gemFile = path.join(gemDir, 'session-gem.json')
    fs.writeFileSync(gemFile, JSON.stringify({
      sessionId: 'gem-1',
      cwd: 'D:\\Projects\\gamma',
      model: 'gemini-2.5-pro',
      messages: [
        { type: 'user', timestamp: `${today}T10:00:00.000Z`, content: 'Summarize' },
        { type: 'gemini', timestamp: `${today}T10:00:03.000Z`, content: 'Summary text', tokens: { input: 250, output: 90, cached: 50, thoughts: 30 } },
      ],
    }), 'utf8')

    // 4. OpenCode SQLite DB
    const ocDir = path.join(home, '.local', 'share', 'opencode')
    fs.mkdirSync(ocDir, { recursive: true })
    const ocDbPath = path.join(ocDir, 'opencode.db')
    const ocDb = new DatabaseSync(ocDbPath)
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    `)
    ocDb.prepare('INSERT INTO session (id, directory, title, time_updated) VALUES (?, ?, ?, ?)').run('oc-s1', 'D:\\Projects\\delta', 'OC Session', Date.now())
    ocDb.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)').run(
      'oc-m1',
      'oc-s1',
      Date.now(),
      JSON.stringify({ role: 'assistant', modelID: 'deepseek-reasoner', tokens: { input: 400, output: 150, cache: { read: 60 } } })
    )
    ocDb.close()

    // 首次全量扫
    const scan1 = refreshSessionUsageRollup(store, { homeDir: home })
    assert.equal(scan1.ok, true)
    assert.equal(scan1.updatedFiles, 4)
    assert.equal(scan1.skippedFiles, 0)

    // 增量复扫（文件未变动应全部跳过）
    const scan2 = refreshSessionUsageRollup(store, { homeDir: home })
    assert.equal(scan2.updatedFiles, 0)
    assert.equal(scan2.skippedFiles, 4)

    // 强制重扫应忽略缓存跳过标记
    const scanForce = refreshSessionUsageRollup(store, { homeDir: home, force: true })
    assert.equal(scanForce.updatedFiles, 4)
    assert.equal(scanForce.skippedFiles, 0)

    const rollup = store.queryUsageRollup({ days: 7, source: 'auto' })
    assert.equal(rollup.resolvedSource, 'sessions')
    assert.equal(rollup.rollupMeta.sessionFiles, 4)
    // Codex input: (1000-400) + (500-300) = 800, cacheRead: 400+300=700, output: 200+150=350, reasoning: 50+30=80
    // Claude dedup: input 300, output 120, cacheRead 100, cacheWrite 20
    // Gemini: input 250, output 90, cacheRead 50, reasoning 30
    // OpenCode: input 400, output 150, cacheRead 60
    assert.equal(rollup.summary.inputTokens, 800 + 300 + 250 + 400)
    assert.equal(rollup.summary.outputTokens, 350 + 120 + 90 + 150)
    assert.equal(rollup.summary.cacheReadTokens, 700 + 100 + 50 + 60)
    assert.equal(rollup.summary.reasoningTokens, 80 + 30)
    assert.equal(rollup.summary.cacheWriteTokens, 20)
    assert.ok(rollup.heatmap.some(h => h.day === today && h.totalTokens > 0))
    assert.ok(rollup.byProject.some(p => p.project === 'alpha'))
    assert.ok(rollup.byProject.some(p => p.project === 'beta'))

    // appId 过滤验证
    const onlyClaude = store.queryUsageRollup({ days: 7, source: 'sessions', appId: 'claude-code' })
    assert.equal(onlyClaude.summary.inputTokens, 300)
    assert.equal(onlyClaude.summary.outputTokens, 120)

    // 删除磁盘文件后复扫应自动从汇总移除
    fs.unlinkSync(gemFile)
    const scan3 = refreshSessionUsageRollup(store, { homeDir: home })
    assert.equal(scan3.removedFiles, 1)
    const afterDel = store.queryUsageRollup({ days: 7, source: 'sessions' })
    assert.equal(afterDel.rollupMeta.sessionFiles, 3)
    assert.equal(afterDel.summary.inputTokens, 800 + 300 + 400)
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('M6 结构化轮次折叠阅读器：保留向后兼容 messages 同时返回 thinking / toolCalls / 失败标志 / touchedFiles', () => {
  const { home } = makeTmpHome('cp-m6-turns-')
  try {
    const claudeDir = path.join(home, '.claude', 'projects', 'demo')
    fs.mkdirSync(claudeDir, { recursive: true })
    const fp = path.join(claudeDir, 'turns-test.jsonl')
    fs.writeFileSync(fp, [
      JSON.stringify({ sessionId: 't1', timestamp: '2027-01-02T10:00:00Z', message: { role: 'user', content: 'Edit main.js and run test' } }),
      JSON.stringify({
        sessionId: 't1',
        timestamp: '2027-01-02T10:00:02Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Let me modify src/main.js first.' },
            { type: 'tool_use', id: 'tc-1', name: 'edit_file', input: { file_path: 'src/main.js' } },
          ],
          usage: { input_tokens: 100, output_tokens: 40 },
        },
      }),
      JSON.stringify({
        sessionId: 't1',
        timestamp: '2027-01-02T10:00:03Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'Patched ok', is_error: false }],
        },
      }),
      JSON.stringify({
        sessionId: 't1',
        timestamp: '2027-01-02T10:00:04Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tc-2', name: 'run_command', input: { CommandLine: 'npm test' } }],
        },
      }),
      JSON.stringify({
        sessionId: 't1',
        timestamp: '2027-01-02T10:00:05Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tc-2', content: 'Assertion failed at line 12', is_error: true }],
        },
      }),
      JSON.stringify({
        sessionId: 't1',
        timestamp: '2027-01-02T10:00:06Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Updated `src/main.js`, one test failed.' }] },
      }),
    ].join('\n') + '\n', 'utf8')

    const detail = readSessionDetail({ homeDir: home, filePath: fp })
    assert.ok(Array.isArray(detail.messages) && detail.messages.length >= 2)
    assert.equal(detail.turns.length, 1, '纯 tool_result 不得把同一轮拆成多轮')
    const turn = detail.turns[0]
    assert.equal(turn.index, 1)
    assert.match(turn.userText, /Edit main\.js/)
    assert.equal(turn.thinking.length, 1)
    assert.match(turn.thinking[0], /modify src\/main\.js/)
    assert.equal(turn.toolCalls.length, 2)
    assert.equal(turn.toolCalls[0].ok, true)
    assert.equal(turn.toolCalls[1].ok, false)
    assert.equal(turn.failedCount, 1)
    assert.deepEqual(turn.touchedFiles, ['src/main.js'])
    assert.match(turn.assistantText, /Updated `src\/main\.js`/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('M6 32 应用目录扩展：Zed zed-json context_servers MCP 无损读写 + Grok CLI TOML/auth.json 热切', async () => {
  const { home, openclawDir } = makeTmpHome('cp-m6-apps-')
  const store = await openSwitchStore(openclawDir)
  try {
    assert.equal(APP_CATALOG.length, 32)
    for (const id of ['trae', 'zed', 'grok-cli', 'workbuddy-ai']) {
      assert.ok(findCatalogApp(id), `目录缺失新应用: ${id}`)
    }

    // Zed settings.json 保留注释与其他键，仅更新 context_servers（通过 customConfigDir 隔离避免接触宿主 APPDATA）
    const zedDir = path.join(home, 'isolated-zed')
    fs.mkdirSync(zedDir, { recursive: true })
    store.upsertAppPreference({ appId: 'zed', visible: true, customConfigDir: zedDir })
    const zedSettings = path.join(zedDir, 'settings.json')
    fs.writeFileSync(zedSettings, '// zed comment\n{\n  "theme": "One Dark",\n  "context_servers": {}\n}\n', 'utf8')

    saveMcpServer(store, {
      server: {
        id: 'ctx7',
        name: 'context7',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        env: { API_TOKEN: 'tok-123' },
        enabledApps: ['zed'],
      },
    })
    applyMcpSync(store, { appIds: ['zed'], homeDir: home, openclawDir })
    const zedAfter = fs.readFileSync(zedSettings, 'utf8')
    assert.ok(zedAfter.includes('"One Dark"'), 'Zed 同步必须保留现有配置键')
    assert.ok(zedAfter.includes('"context_servers"'))
    assert.ok(zedAfter.includes('@upstash/context7-mcp'))

    // 验证从 Zed 反导入严格识别 nested command.path
    const imported = importMcpFromApps(store, { appIds: ['zed'], homeDir: home, openclawDir })
    assert.ok(imported.servers.some(s => s.command === 'npx' && s.enabledApps.includes('zed')))

    // Grok CLI 独立直连写入 ~/.grok/config.toml & ~/.grok/auth.json，不误触发 grok-build
    const prov = normalizeProviderInput({
      id: 'p-grok',
      name: 'xAI Provider',
      baseUrl: 'https://api.x.ai/v1',
      apiKey: 'sk-grok-secret-9999',
      protocol: 'openai-completions',
      models: [{ id: 'grok-4' }],
    })
    store.upsertProvider(prov)
    const plan = planAppApply(store, {
      appId: 'grok-cli',
      routeMode: 'direct',
      providerId: 'p-grok',
      modelId: 'grok-4',
    }, { homeDir: home, openclawDir })
    assert.ok(plan.files.some(f => f.path.endsWith('config.toml')))
    applyAppPlan(store, {
      appId: 'grok-cli',
      routeMode: 'direct',
      providerId: 'p-grok',
      modelId: 'grok-4',
    }, { homeDir: home, openclawDir })
    const grokToml = fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8')
    assert.ok(grokToml.includes('https://api.x.ai/v1'))
    assert.ok(grokToml.includes('grok-4'))

    const apps = detectAllApps(store, { homeDir: home, openclawDir, detectBinaries: false })
    const grokCliApp = apps.find(a => a.id === 'grok-cli')
    const grokBuildApp = apps.find(a => a.id === 'grok-build')
    assert.equal(grokCliApp.configExists, true)
    assert.equal(grokCliApp.detectedModel, 'grok-4')
    assert.equal(grokCliApp.liveMode, 'direct')
    assert.equal(grokBuildApp.installed, false, '~/.grok/config.toml 不应误判 grok-build 已安装')
    assert.equal(grokBuildApp.configExists, false, '~/.grok/config.toml 不应误判 grok-build 存在配置')
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
