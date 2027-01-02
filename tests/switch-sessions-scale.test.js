/**
 * Wave 1 大规模会话流式引擎与共享资产中心（MCP / Prompts / Skills）回归测试
 * 覆盖 #148 全部 P0/P1/P2 修复项：
 * - Node 64KB 流式扫描/EOF 尾部窗口/256KB 单行跳过/32MB JSON 限制/早退/Codex 去重/OpenCode DB 优先/Kimi ContentPart
 * - 删除白名单收紧/resumeCmd 命令注入拦截/UTF-16 代理对安全截断/Unicode 大小写与毫秒精度
 * - MCP 防中文坍缩与 My.Server 误删/扩展字段与 JSONC 注释/内联 TOML 升级/纯 JS YAML 回退/Codex-ChatGPT 协同
 * - Prompts 停用规则恢复与外部手改保护/多应用快照索引/兄弟同步
 * - Skills Windows Junction 删除修复/内部软链保留与逃逸拦截/保留 scripts/目录/GitHub 穿越与流式 5MB 限流
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { openSwitchStore } from '../scripts/switch/db.js'
import {
  listSessions,
  readSessionDetail,
  deleteSession,
} from '../scripts/switch/sessions.js'
import {
  listMcpOverview,
  saveMcpServer,
  planMcpSync,
  importMcpFromApps,
} from '../scripts/switch/mcp.js'
import {
  listPromptsOverview,
  savePromptPreset,
  applyPromptPreset,
  importPromptFromApp,
} from '../scripts/switch/prompts.js'
import {
  listSkillsOverview,
  centralSkillsDir,
  scanImportSkill,
  installSkill,
  toggleSkillApps,
  browseSkillRepo,
  installRepoSkill,
} from '../scripts/switch/skills-hub.js'

function makeTempEnv(prefix = 'clawpanel-scale-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const homeDir = path.join(root, 'home')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  return { root, homeDir, openclawDir }
}

test('Sessions 流式引擎：25000+ 行与 >256KB Base64 单行零 OOM、尾部 200 条、Emoji 与 Unicode 对齐', async () => {
  const { root, homeDir } = makeTempEnv('clawpanel-sess-scale-')
  try {
    const claudeDir = path.join(homeDir, '.claude', 'projects', 'huge-proj')
    fs.mkdirSync(claudeDir, { recursive: true })

    // 1) 构造 25,000+ 行会话 + 350KB 单行 Base64 截图行（分别在头部与尾部）
    const hugePath = path.join(claudeDir, 'huge.jsonl')
    const fd = fs.openSync(hugePath, 'w')
    try {
      const emojiPrefix = '🚀'.repeat(50)
      fs.writeSync(
        fd,
        JSON.stringify({
          sessionId: 'huge-node-1',
          cwd: '/repo/huge-node',
          role: 'user',
          content: `初始化 Ж 标题 ${emojiPrefix}`,
        }) + '\n',
      )
      // 头部超大行：> 256KB Base64
      fs.writeSync(fd, JSON.stringify({ role: 'user', content: 'A'.repeat(350 * 1024) }) + '\n')
      for (let i = 0; i < 24_900; i++) {
        fs.writeSync(
          fd,
          JSON.stringify({ role: 'user', content: `turn-${String(i).padStart(5, '0')}` }) + '\n',
        )
      }
      // 尾部附近再次出现 > 256KB 超大截图行，确认反向窗口跳过而不中断前序 200 条采集
      fs.writeSync(fd, JSON.stringify({ role: 'assistant', content: 'B'.repeat(330 * 1024) }) + '\n')
      for (let i = 24_900; i < 25_000; i++) {
        fs.writeSync(
          fd,
          JSON.stringify({ role: 'user', content: `turn-${String(i).padStart(5, '0')}` }) + '\n',
        )
      }
    } finally {
      fs.closeSync(fd)
    }

    const listed = listSessions({ appId: 'claude-code', query: 'ж', limit: 10, homeDir })
    assert.equal(listed.count, 1)
    assert.equal(listed.sessions[0].id, 'huge-node-1')
    assert.match(listed.sessions[0].updatedAt, /\.\d{3}Z$/)
    // UTF-16 代理对安全截断：不得出现孤立高代理码元
    const t = listed.sessions[0].title
    assert.equal(Buffer.from(t, 'utf8').toString('utf8'), t)

    const detail = readSessionDetail({ filePath: hugePath, homeDir })
    assert.equal(detail.messages.length, 200)
    assert.equal(detail.messages[0].text, 'turn-24800')
    assert.equal(detail.messages[199].text, 'turn-24999')

    // 2) > 32MB JSON 保护上限：跳过超大单文件 JSON，防止 JSON.parse OOM
    const geminiChats = path.join(homeDir, '.gemini', 'tmp', 'gbig', 'chats')
    fs.mkdirSync(geminiChats, { recursive: true })
    const giantJson = path.join(geminiChats, 'giant.json')
    const gf = fs.openSync(giantJson, 'w')
    try {
      // 使用稀疏截断或大块写入构造 33MB 文件（写头尾避免无效内存占用）
      const filler = Buffer.alloc(1024 * 1024, 0x20)
      fs.writeSync(gf, '{"sessionId":"giant-1","messages":[{"role":"user","content":"hi"}]}')
      for (let i = 0; i < 33; i++) {
        fs.writeSync(gf, filler)
      }
    } finally {
      fs.closeSync(gf)
    }
    const gList = listSessions({ appId: 'gemini-cli', homeDir })
    assert.ok(gList.count === 0 || gList.sessions[0].messageCount === 0)
    assert.throws(() => readSessionDetail({ filePath: giantJson, homeDir }), /32MB|超过|上限|安全/)
    fs.rmSync(giantJson, { force: true })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Sessions 多格式：SQLite 存在时早退、Codex 去重、Kimi ContentPart、OpenCode DB 优先与 # 路径、删除白名单及注入防护', async () => {
  const { root, homeDir: _unused } = makeTempEnv('clawpanel-sess-multi-')
  // 在 home 目录名嵌入 '#' 测试 sqlite://...#sid 反向切分
  const homeDir = path.join(root, 'user#home')
  fs.mkdirSync(homeDir, { recursive: true })
  try {
    // 1) Codex response_item + event_msg 去重 + sessionId 注入拦截
    const cxDir = path.join(homeDir, '.codex', 'sessions', '2027', '03')
    fs.mkdirSync(cxDir, { recursive: true })
    const cxInject = path.join(cxDir, 'cx-inject.jsonl')
    fs.writeFileSync(
      cxInject,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'bad;rm -rf /', cwd: '/repo/cx' } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '问题一' }] } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '问题一' } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: '回答一' }] } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: '回答一' } }),
      ].join('\n'),
    )
    const cxSum = listSessions({ appId: 'codex', homeDir })
    assert.equal(cxSum.count, 1)
    assert.equal(cxSum.sessions[0].messageCount, 2)
    assert.equal(cxSum.sessions[0].resumeCmd, '')
    const cxDetail = readSessionDetail({ filePath: cxInject, homeDir })
    assert.equal(cxDetail.messages.length, 2)

    // 2) Kimi wire.jsonl TurnBegin + 连续 ContentPart 助手消息合并
    const kimiDir = path.join(homeDir, '.kimi', 'sessions', 'k1')
    fs.mkdirSync(kimiDir, { recursive: true })
    const kimiWire = path.join(kimiDir, 'wire.jsonl')
    const kimiState = path.join(kimiDir, 'state.json')
    fs.writeFileSync(kimiState, '{"secret":1}')
    fs.writeFileSync(
      kimiWire,
      [
        JSON.stringify({ message: { type: 'TurnBegin', payload: { user_input: '请解释 Kimi' } } }),
        JSON.stringify({ message: { type: 'ContentPart', payload: { type: 'text', text: '你好' } } }),
        JSON.stringify({ message: { type: 'ContentPart', payload: { type: 'text', text: '，Kimi 回复' } } }),
      ].join('\n'),
    )
    const kList = listSessions({ appId: 'kimi-code', homeDir })
    assert.equal(kList.count, 1)
    assert.equal(kList.sessions[0].messageCount, 2)
    const kDetail = readSessionDetail({ filePath: kimiWire, homeDir })
    assert.equal(kDetail.messages.length, 2)
    assert.equal(kDetail.messages[1].role, 'assistant')
    assert.equal(kDetail.messages[1].text, '你好，Kimi 回复')

    // 3) OpenCode opencode.db 优先于 storage/session/*.json 空壳 + part 表 + 最新 200 条 + '#' 目录解析
    const ocJsonDir = path.join(homeDir, '.local', 'share', 'opencode', 'storage', 'session', 'p1')
    const ocDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db')
    fs.mkdirSync(ocJsonDir, { recursive: true })
    fs.writeFileSync(
      path.join(ocJsonDir, 'oc-1.json'),
      JSON.stringify({ id: 'oc-1', title: 'Empty Shell', directory: '/repo/oc', time: { updated: 1700000000000 } }),
    )
    const ocDb = new DatabaseSync(ocDbPath)
    try {
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
      `)
      ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('oc-1', 'Real DB Session', '/repo/oc', 1700000000555)
      const insMsg = ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
      const insPart = ocDb.prepare('INSERT INTO part VALUES (?, ?, ?, ?)')
      for (let i = 0; i < 210; i++) {
        const mid = `m-${i}`
        insMsg.run(mid, 'oc-1', i + 1, JSON.stringify({ role: 'user' }))
        insPart.run(`p-${i}`, mid, i + 1, JSON.stringify({ type: 'text', text: `oc-msg-${i}` }))
      }
    } finally {
      ocDb.close()
    }
    const ocList = listSessions({ appId: 'opencode', homeDir })
    assert.equal(ocList.count, 1)
    assert.ok(ocList.sessions[0].filePath.startsWith('sqlite://'))
    assert.equal(ocList.sessions[0].title, 'Real DB Session')
    assert.equal(ocList.sessions[0].messageCount, 210)
    const ocDetail = readSessionDetail({ filePath: ocList.sessions[0].filePath, homeDir })
    assert.equal(ocDetail.messages.length, 200)
    assert.equal(ocDetail.messages[0].text, 'oc-msg-10')
    assert.equal(ocDetail.messages[199].text, 'oc-msg-209')

    // 4) Hermes SQLite 与大量早期 .jsonl 共存时仍正确按最新时间归并早退
    const hermesDbPath = path.join(homeDir, '.hermes', 'state.db')
    fs.mkdirSync(path.dirname(hermesDbPath), { recursive: true })
    const hDb = new DatabaseSync(hermesDbPath)
    try {
      hDb.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, started_at REAL, message_count INTEGER);')
      const nowSec = Date.now() / 1000 + 100
      for (let i = 0; i < 6; i++) {
        hDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(`h-${i}`, `Hermes 新会话 ${i}`, nowSec + i, 3)
      }
    } finally {
      hDb.close()
    }
    const oldClaudeDir = path.join(homeDir, '.claude', 'projects', 'old')
    fs.mkdirSync(oldClaudeDir, { recursive: true })
    const pastTime = new Date('2020-01-01T00:00:00Z')
    for (let i = 0; i < 20; i++) {
      const f = path.join(oldClaudeDir, `old-${i}.jsonl`)
      fs.writeFileSync(f, JSON.stringify({ role: 'user', content: `old-${i}` }) + '\n')
      fs.utimesSync(f, pastTime, pastTime)
    }
    const topMerged = listSessions({ limit: 5, homeDir })
    assert.equal(topMerged.count, 5)
    assert.ok(topMerged.sessions.every((s) => s.appId === 'hermes'))

    // 5) 删除白名单严格拦截非会话状态文件
    const geminiOauth = path.join(homeDir, '.gemini', 'tmp', 'g1', 'oauth_creds.json')
    const geminiChat = path.join(homeDir, '.gemini', 'tmp', 'g1', 'chats', 'c1.json')
    fs.mkdirSync(path.dirname(geminiChat), { recursive: true })
    fs.writeFileSync(geminiOauth, '{"token":"sec"}')
    fs.writeFileSync(geminiChat, '{"sessionId":"g-1","messages":[{"role":"user","content":"hi"}]}')
    assert.throws(() => deleteSession({ filePath: geminiOauth, homeDir }), /安全限制/)
    assert.equal(fs.existsSync(geminiOauth), true)
    assert.throws(() => deleteSession({ filePath: kimiState, homeDir }), /安全限制/)
    assert.equal(fs.existsSync(kimiState), true)
    deleteSession({ filePath: geminiChat, homeDir })
    assert.equal(fs.existsSync(geminiChat), false)

    // 6) pi 路径引号与元字符注入防护
    const piDir = path.join(homeDir, '.pi', 'agent', 'sessions', 'p1')
    fs.mkdirSync(piDir, { recursive: true })
    const evilFile = process.platform === 'win32'
      ? path.join(piDir, 'bad$var.jsonl')
      : path.join(piDir, 'bad";rm -rf tmp.jsonl')
    fs.writeFileSync(evilFile, '{"type":"session","id":"pi-safe"}\n{"role":"user","content":"hi"}\n')
    const piList = listSessions({ appId: 'pi', homeDir })
    assert.equal(piList.count, 1)
    if (process.platform === 'win32') {
      assert.equal(piList.sessions[0].resumeCmd, '')
    } else {
      assert.ok(piList.sessions[0].resumeCmd.startsWith("pi --session '"))
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('MCP 零误删与高保真编解码：中文不坍缩、My.Server 保留、JSONC/扩展字段、内联 TOML 升级、纯 JS YAML 回退与兄弟快照', async () => {
  const { root, homeDir, openclawDir } = makeTempEnv('clawpanel-mcp-scale-')
  const origHome = process.env.HOME
  const origUserProfile = process.env.USERPROFILE
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  const store = await openSwitchStore(openclawDir)
  try {
    // 1) 原生 ~/.claude.json 已含未纳管中文 MCP + 含点号 My.Server
    const claudeCfgPath = path.join(homeDir, '.claude.json')
    fs.writeFileSync(
      claudeCfgPath,
      JSON.stringify({
        mcpServers: {
          '中文原生助手': { command: 'uvx', args: ['zh-helper'], disabled: true, autoApprove: ['read_file'] },
          'My.Server': { command: 'npx', args: ['my-srv'], cwd: '/srv/work' },
        },
      }, null, 2),
    )

    // 纳管两个纯中文 MCP，均不得坍缩为相同 "mcp-server" 或误删未纳管原生条目
    const savedA = saveMcpServer(store, {
      server: { name: '中文测试工具甲', enabledApps: ['claude-code'], transport: 'stdio', command: 'echo', args: ['a'] },
      autoSync: true,
      homeDir,
      openclawDir,
    })
    const savedB = saveMcpServer(store, {
      server: { name: '中文测试工具乙', enabledApps: ['claude-code'], transport: 'stdio', command: 'echo', args: ['b'] },
      autoSync: true,
      homeDir,
      openclawDir,
    })
    assert.notEqual(savedA.server.id, 'mcp-server')
    assert.notEqual(savedB.server.id, 'mcp-server')
    assert.notEqual(savedA.server.id, savedB.server.id)
    assert.match(savedA.server.id, /^mcp-[0-9a-f]{6}$/)

    const claudeAfter = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'))
    assert.ok(claudeAfter.mcpServers['中文原生助手'])
    assert.equal(claudeAfter.mcpServers['中文原生助手'].disabled, true)
    assert.ok(claudeAfter.mcpServers['My.Server'])
    assert.equal(claudeAfter.mcpServers['My.Server'].cwd, '/srv/work')

    // 2) Cursor JSONC 注释与未管理扩展字段 + OpenCode enabled: false 保留
    const cursorPath = path.join(homeDir, '.cursor', 'mcp.json')
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true })
    fs.writeFileSync(
      cursorPath,
      [
        '// Cursor 用户顶部注释',
        '{',
        '  "mcpServers": {',
        '    "ext-srv": {',
        '      // 行内说明',
        '      "command": "old-cmd",',
        '      "args": ["old"],',
        '      "disabled": true,',
        '      "cwd": "/work/ext",',
        '      "timeout": 9000,',
        '      "autoApprove": ["ping"],',
        '      "alwaysAllow": ["ls"],',
        '      "trust": true,',
        '      "includeTools": ["a"],',
        '      "excludeTools": ["b"]',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    )
    saveMcpServer(store, {
      server: { id: 'ext-srv', name: 'ext-srv', enabledApps: ['grok-build'], transport: 'stdio', command: 'new-cmd', args: ['new'] },
      autoSync: true,
      homeDir,
      openclawDir,
    })
    const cursorRaw = fs.readFileSync(cursorPath, 'utf8')
    assert.ok(cursorRaw.includes('// Cursor 用户顶部注释'))
    const cursorJson = JSON.parse(cursorRaw.replace(/^\s*\/\/.*$/gm, ''))
    assert.equal(cursorJson.mcpServers['ext-srv'].command, 'new-cmd')
    assert.equal(cursorJson.mcpServers['ext-srv'].disabled, true)
    assert.equal(cursorJson.mcpServers['ext-srv'].cwd, '/work/ext')
    assert.equal(cursorJson.mcpServers['ext-srv'].timeout, 9000)
    assert.deepEqual(cursorJson.mcpServers['ext-srv'].autoApprove, ['ping'])
    assert.equal(cursorJson.mcpServers['ext-srv'].trust, true)

    const ocPath = path.join(homeDir, '.config', 'opencode', 'opencode.json')
    fs.mkdirSync(path.dirname(ocPath), { recursive: true })
    fs.writeFileSync(
      ocPath,
      JSON.stringify({
        mcp: {
          'oc-disabled': {
            type: 'local',
            command: ['npx', 'old'],
            enabled: false,
            oauth: { clientId: 'cid' },
            timeout: 12000,
          },
        },
      }, null, 2),
    )
    saveMcpServer(store, {
      server: { id: 'oc-disabled', name: 'oc-disabled', enabledApps: ['opencode'], transport: 'stdio', command: 'npx', args: ['new'] },
      autoSync: true,
      homeDir,
      openclawDir,
    })
    const ocJson = JSON.parse(fs.readFileSync(ocPath, 'utf8'))
    assert.equal(ocJson.mcp['oc-disabled'].enabled, false)
    assert.deepEqual(ocJson.mcp['oc-disabled'].oauth, { clientId: 'cid' })
    assert.equal(ocJson.mcp['oc-disabled'].timeout, 12000)

    // 3) Codex 根级内联 TOML mcp_servers = { ... } 升级 + Codex/ChatGPT 兄弟协同与双快照索引
    const codexTomlPath = path.join(homeDir, '.codex', 'config.toml')
    fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true })
    fs.writeFileSync(
      codexTomlPath,
      'model = "gpt-5"\nmcp_servers = { native_inline = { command = "echo", args = ["ok"], startup_timeout_sec = 45, tool_timeout_sec = 90, env_vars = ["HOME"], bearer_token_env_var = "TOK", enabled_tools = ["run"] } }\n',
    )
    const cxSaved = saveMcpServer(store, {
      server: {
        id: 'cx-sync-1',
        name: 'cx-sync-1',
        enabledApps: ['codex'],
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-cx'],
      },
      autoSync: true,
      homeDir,
      openclawDir,
    })
    assert.ok(cxSaved.server.enabledApps.includes('codex'))
    assert.ok(cxSaved.server.enabledApps.includes('chatgpt'))
    const tomlAfter = fs.readFileSync(codexTomlPath, 'utf8')
    assert.ok(!/^mcp_servers\s*=\s*\{/m.test(tomlAfter))
    assert.ok(tomlAfter.includes('[mcp_servers.native_inline]'))
    assert.ok(tomlAfter.includes('startup_timeout_sec = 45'))
    assert.ok(tomlAfter.includes('bearer_token_env_var = "TOK"'))
    assert.ok(tomlAfter.includes('[mcp_servers.cx-sync-1]'))
    // 兄弟两应用均有快照记录
    assert.ok(store.listSnapshots('codex', 20).length >= 1)
    assert.ok(store.listSnapshots('chatgpt', 20).length >= 1)

    // 4) 纯 JS YAML 回退保留中文未管理键、注释与已管理条目扩展字段（hermes-yaml）
    const hermesYamlPath = path.join(homeDir, '.hermes', 'config.yaml')
    fs.mkdirSync(path.dirname(hermesYamlPath), { recursive: true })
    fs.writeFileSync(
      hermesYamlPath,
      [
        '# Hermes 顶部注释',
        'model:',
        '  default: gpt-5',
        'mcp_servers:',
        '  未纳管中文扩展:',
        '    command: python',
        '    args:',
        '      - -m',
        '      - local_mod',
        '    timeout: 420',
        '  managed-hermes:',
        '    command: node',
        '    args:',
        '      - old.js',
        '    timeout: 600',
        '    enabled: false',
      ].join('\n') + '\n',
    )
    saveMcpServer(store, {
      server: {
        id: 'managed-hermes',
        name: 'managed-hermes',
        enabledApps: ['hermes'],
        transport: 'stdio',
        command: 'node',
        args: ['new.js'],
      },
      autoSync: true,
      homeDir,
      openclawDir,
    })
    const yamlAfter = fs.readFileSync(hermesYamlPath, 'utf8')
    assert.ok(yamlAfter.includes('# Hermes 顶部注释'))
    assert.ok(yamlAfter.includes('未纳管中文扩展:'))
    assert.ok(yamlAfter.includes('timeout: 420'))
    assert.ok(yamlAfter.includes('timeout: 600'))
    assert.ok(yamlAfter.includes('enabled: false'))
    assert.ok(yamlAfter.includes('new.js'))

    const plan = planMcpSync(store, { homeDir, openclawDir })
    assert.ok(Array.isArray(plan))
    assert.ok(listMcpOverview(store).servers.length >= 4)
    const imp = importMcpFromApps(store, { appIds: ['claude-code'], homeDir, openclawDir })
    assert.ok(imp.imported >= 1)
  } finally {
    store.close()
    process.env.HOME = origHome
    process.env.USERPROFILE = origUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Prompts 停用规则回滚、外部手改保护与兄弟共享协同', async () => {
  const { root, homeDir, openclawDir } = makeTempEnv('clawpanel-prompts-')
  const origHome = process.env.HOME
  const origUserProfile = process.env.USERPROFILE
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  const store = await openSwitchStore(openclawDir)
  try {
    const codexAgents = path.join(homeDir, '.codex', 'AGENTS.md')
    fs.mkdirSync(path.dirname(codexAgents), { recursive: true })
    fs.writeFileSync(codexAgents, '# 用户原始规则\nKeep original.\n')

    const p1 = savePromptPreset(store, { id: 'p-rule-1', name: '规则一', content: '# 面板托管规则\nBe concise.\n' })
    const resAct = applyPromptPreset(store, { presetId: p1.preset.id, appIds: ['codex'], homeDir, openclawDir })
    assert.equal(resAct.ok, true)
    // 兄弟应用 chatgpt 同步激活与快照
    const ov1 = listPromptsOverview(store, { homeDir, openclawDir })
    const preset1 = ov1.presets.find((p) => p.id === 'p-rule-1')
    assert.ok(preset1.activeApps.includes('codex'))
    assert.ok(preset1.activeApps.includes('chatgpt'))
    assert.ok(store.listSnapshots('codex', 20).length >= 1)
    assert.ok(store.listSnapshots('chatgpt', 20).length >= 1)

    // 停用规则（"__deactivate__"）：无手改时恢复用户原始文件内容
    const resDeact = applyPromptPreset(store, { presetId: '__deactivate__', appIds: ['codex'], homeDir, openclawDir })
    assert.equal(resDeact.ok, true)
    assert.equal(resDeact.deactivated, true)
    assert.equal(fs.readFileSync(codexAgents, 'utf8'), '# 用户原始规则\nKeep original.\n')
    const presetAfter = listPromptsOverview(store, { homeDir, openclawDir }).presets.find((p) => p.id === 'p-rule-1')
    assert.equal(presetAfter.activeApps.includes('codex'), false)
    assert.equal(presetAfter.activeApps.includes('chatgpt'), false)

    // 无原始文件时激活后用空串 "" 停用应移除面板生成文件
    const claudeMd = path.join(homeDir, '.claude', 'CLAUDE.md')
    applyPromptPreset(store, { presetId: 'p-rule-1', appIds: ['claude-code'], homeDir, openclawDir })
    assert.equal(fs.existsSync(claudeMd), true)
    applyPromptPreset(store, { presetId: '', appIds: ['claude-code'], homeDir, openclawDir })
    assert.equal(fs.existsSync(claudeMd), false)

    // 若磁盘规则已被用户在外部手改，停用不得粗暴覆盖，保留用户编辑
    applyPromptPreset(store, { presetId: 'p-rule-1', appIds: ['claude-code'], homeDir, openclawDir })
    fs.writeFileSync(claudeMd, '# 用户手改的新内容\nDo not lose me.\n')
    const resManual = applyPromptPreset(store, { presetId: '__deactivate__', appIds: ['claude-code'], homeDir, openclawDir })
    assert.equal(resManual.ok, true)
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# 用户手改的新内容\nDo not lose me.\n')

    // importPromptFromApp 对共享目录同步激活 codex + chatgpt
    fs.writeFileSync(codexAgents, '# 导入共享规则\nShared rules.\n')
    const imp = importPromptFromApp(store, { appId: 'codex', homeDir, openclawDir })
    assert.ok(imp.preset.activeApps.includes('codex'))
    assert.ok(imp.preset.activeApps.includes('chatgpt'))
  } finally {
    store.close()
    process.env.HOME = origHome
    process.env.USERPROFILE = origUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Skills Windows Junction 移除、兄弟聚合、内部/逃逸软链、保留 scripts/、GitHub 穿越拦截与 5MB 流式上限', async () => {
  const { root, homeDir, openclawDir } = makeTempEnv('clawpanel-skills-')
  const origHome = process.env.HOME
  const origUserProfile = process.env.USERPROFILE
  const origFetch = globalThis.fetch
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  const store = await openSwitchStore(openclawDir)
  try {
    // 1) 创建带 scripts/ 的技能，启用到 codex（触发与 chatgpt 共享 ~/.codex/skills 兄弟聚合 + Windows Junction）
    fs.mkdirSync(path.join(homeDir, '.codex', 'skills'), { recursive: true })
    const resInstall = installSkill(
      store,
      {
        name: '测试技能',
        slug: 'test-skill-junc',
        description: 'desc',
        content: '---\nname: test-skill-junc\n---\n# Test v1\n',
        enabledApps: ['codex'],
      },
      { homeDir, openclawDir },
    )
    assert.ok(resInstall.skill.enabledApps.includes('codex'))
    assert.ok(resInstall.skill.enabledApps.includes('chatgpt'))

    const repoSkillDir = path.join(centralSkillsDir(openclawDir), 'test-skill-junc')
    const scriptsDir = path.join(repoSkillDir, 'scripts')
    fs.mkdirSync(scriptsDir, { recursive: true })
    fs.writeFileSync(path.join(scriptsDir, 'helper.sh'), '#!/bin/sh\necho ok\n')

    // 重复调用 installSkill 更新 SKILL.md 时保留已有 scripts/
    installSkill(
      store,
      {
        slug: 'test-skill-junc',
        name: 'test-skill-junc',
        content: '---\nname: test-skill-junc\n---\n# Test v2\n',
        enabledApps: ['codex'],
      },
      { homeDir, openclawDir },
    )
    assert.equal(fs.existsSync(path.join(scriptsDir, 'helper.sh')), true)

    // 关闭 codex 启用：在 Windows Junction 下不得报 EPERM，中心仓完好
    const dstLink = path.join(homeDir, '.codex', 'skills', 'test-skill-junc')
    assert.equal(fs.existsSync(dstLink), true)
    const toggled = toggleSkillApps(store, {
      slug: 'test-skill-junc',
      enabledApps: [],
      homeDir,
      openclawDir,
    })
    assert.equal(toggled.skill.enabledApps.length, 0)
    assert.equal(fs.existsSync(dstLink), false)
    assert.equal(fs.existsSync(path.join(repoSkillDir, 'SKILL.md')), true)

    // 2) scanImportSkill：内部有效软链可导入，逃逸仓库根外软链必须被拒绝
    const scanSafe = path.join(root, 'scan-safe')
    fs.mkdirSync(path.join(scanSafe, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(scanSafe, 'SKILL.md'), '---\nname: Safe Link\n---\n')
    fs.writeFileSync(path.join(scanSafe, 'sub', 'real.txt'), 'inside')
    try {
      fs.symlinkSync(path.join(scanSafe, 'sub', 'real.txt'), path.join(scanSafe, 'alias.txt'), 'file')
    } catch {
      // 无软链权限环境跳过符号链测试
    }
    const impSafe = scanImportSkill(store, { sourcePath: scanSafe, homeDir, openclawDir })
    assert.equal(impSafe.ok, true)
    assert.ok(impSafe.skill?.slug)

    const outsideSecret = path.join(root, 'outside-secret.txt')
    fs.writeFileSync(outsideSecret, 'TOP_SECRET')
    const scanEscape = path.join(root, 'scan-escape')
    fs.mkdirSync(scanEscape, { recursive: true })
    fs.writeFileSync(path.join(scanEscape, 'SKILL.md'), '---\nname: Escape Link\n---\n')
    let symlinkCreated = false
    try {
      fs.symlinkSync(outsideSecret, path.join(scanEscape, 'leak.txt'), 'file')
      symlinkCreated = true
    } catch {
      // 无权限创建文件软链则跳过此断言
    }
    if (symlinkCreated) {
      assert.throws(() => scanImportSkill(store, { sourcePath: scanEscape, homeDir, openclawDir }), /软链|逃逸|越界|symlink/i)
    }

    // 3) GitHub owner/repo/branch 路径穿越严格拦截（在 fetch 前阻断）
    let fetchCalled = false
    globalThis.fetch = async () => {
      fetchCalled = true
      throw new Error('不应发起请求')
    }
    await assert.rejects(
      browseSkillRepo(store, { owner: 'octo', repo: 'skills', branch: '../../../../evil/repo' }),
      /非法|穿越|branch|无效/,
    )
    await assert.rejects(
      installRepoSkill(store, { owner: '../evil', repo: 'skills', branch: 'main', skillDir: 's1' }),
      /非法|穿越|owner|无效/,
    )
    assert.equal(fetchCalled, false)

    // 4) 流式 HTTP 5MB 单文件限流测试：6MB 流应在超过 5MB 时立即中止读取
    let bytesReadBeforeAbort = 0
    let cancelCalled = false
    globalThis.fetch = async (url) => {
      if (String(url).includes('/git/trees/')) {
        return new Response(JSON.stringify({
          tree: [{ path: 'huge-s/SKILL.md', type: 'blob', size: 100 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const chunk = new Uint8Array(1024 * 1024)
      let sent = 0
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= 8) {
            controller.close()
            return
          }
          sent += 1
          bytesReadBeforeAbort += chunk.byteLength
          controller.enqueue(chunk)
        },
        cancel() {
          cancelCalled = true
        },
      })
      return new Response(stream, { status: 200 })
    }
    await assert.rejects(
      installRepoSkill(store, { owner: 'anthropics', repo: 'skills', branch: 'main', skillDir: 'huge-s' }),
      /5MB|上限|过大|超出/,
    )
    assert.ok(bytesReadBeforeAbort <= 7 * 1024 * 1024, `expected abort near 5MB, got ${bytesReadBeforeAbort}`)
    assert.equal(cancelCalled, true)

    assert.ok(listSkillsOverview(store, { homeDir, openclawDir }).skills.length >= 1)
  } finally {
    globalThis.fetch = origFetch
    store.close()
    process.env.HOME = origHome
    process.env.USERPROFILE = origUserProfile
    fs.rmSync(root, { recursive: true, force: true })
  }
})
