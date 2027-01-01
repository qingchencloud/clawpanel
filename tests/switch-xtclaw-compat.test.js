import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import {
  APP_CATALOG,
  detectDesktopAppInstalled,
  findCatalogApp,
  resolveAppPaths,
} from '../scripts/switch/catalog.js'
import {
  appCompatCheck,
  checkAppUpdate,
  compareSemver,
  detectAllApps,
  extractSemver,
  launchApp,
  resolveXintianClientState,
} from '../scripts/switch/adapters.js'
import { detectProviderProtocol } from '../scripts/switch/presets-net.js'
import { extractCleanSessionTitle, listSessions } from '../scripts/switch/sessions.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks).toString('utf8')
      try {
        await handler(req, res, body)
      } catch (err) {
        res.statusCode = 500
        res.end(String(err?.message || err))
      }
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

test('心甜Claw (xintian-claw) 目录元数据、置顶索引 0、跨平台路径解析与运行态检测', async () => {
  assert.equal(APP_CATALOG.length, 29)
  assert.equal(APP_CATALOG[0].id, 'xintian-claw', '心甜Claw 必须位于工具目录首位 (index 0)')
  const xt = findCatalogApp('xintian-claw')
  assert.ok(xt)
  assert.equal(xt.name, '心甜Claw')
  assert.equal(xt.glyph, 'XT')
  assert.equal(xt.kind, 'managed')
  assert.equal(xt.binary, 'xtcli')
  assert.equal(xt.deepRoute, '/x/landing')
  assert.equal(xt.setupRoute, '/x/landing')
  assert.equal(xt.downloadUrl, 'https://xtclaw.xtnet.cc/download')
  assert.equal(xt.capabilities.versionManage, true)
  assert.equal(xt.capabilities.launchable, true)
  assert.equal(xt.capabilities.provider, false)

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-xt-det-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    const emptyPaths = resolveAppPaths('xintian-claw', { homeDir, openclawDir })
    assert.equal(emptyPaths.configDir, path.join(homeDir, '.xintian-claw'))
    assert.equal(emptyPaths.primaryConfig, path.join(homeDir, '.xintian-claw', '.claw-edition.json'))
    assert.equal(detectDesktopAppInstalled('xintian-claw', homeDir, { platform: 'win32', localAppData: path.join(homeDir, 'Local'), applicationsDir: path.join(homeDir, 'Apps') }), false)

    // 模拟 Windows 本地目录安装 + macOS /Applications 检测
    const fakeLocal = path.join(homeDir, 'Local')
    fs.mkdirSync(path.join(fakeLocal, '心甜Claw'), { recursive: true })
    fs.writeFileSync(path.join(fakeLocal, '心甜Claw', 'xtcli.exe'), 'MZ', 'utf8')
    assert.equal(detectDesktopAppInstalled('xintian-claw', homeDir, { platform: 'win32', localAppData: fakeLocal }), true)

    const fakeApps = path.join(homeDir, 'Apps')
    fs.mkdirSync(path.join(fakeApps, '心甜Claw.app'), { recursive: true })
    assert.equal(detectDesktopAppInstalled('xintian-claw', homeDir, { platform: 'darwin', applicationsDir: fakeApps }), true)

    // 模拟 ~/.xintian-claw/.claw-edition.json、remote_prompts_cache.json 与 runtime/debug-server.json
    const xtDir = path.join(homeDir, '.xintian-claw')
    fs.mkdirSync(path.join(xtDir, 'runtime'), { recursive: true })
    fs.writeFileSync(path.join(xtDir, '.claw-edition.json'), '{"edition":"consumer"}\n', 'utf8')
    fs.writeFileSync(path.join(xtDir, 'remote_prompts_cache.json'), JSON.stringify({ app_version: '1.2.103' }), 'utf8')
    fs.writeFileSync(path.join(xtDir, 'runtime', 'debug-server.json'), JSON.stringify({ port: 50974, pid: 1234, client_version: '1.2.103' }), 'utf8')

    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(apps.length, 29)
    assert.equal(apps[0].id, 'xintian-claw', 'detectAllApps 首项应为心甜Claw')
    const xtApp = apps.find(a => a.id === 'xintian-claw')
    assert.equal(xtApp.installed, true)
    assert.equal(xtApp.configExists, true)
    assert.equal(xtApp.running, true)
    assert.equal(xtApp.version, '1.2.103')
    assert.equal(xtApp.downloadUrl, 'https://xtclaw.xtnet.cc/download')

    const claudeApp = apps.find(a => a.id === 'claude-code')
    assert.equal(claudeApp.running, false)

    assert.throws(() => launchApp(store, { appId: 'xintian-claw' }, { homeDir, openclawDir, launchPath: path.join(homeDir, 'missing.exe') }), /未检测到/)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('SemVer 解析比较与 switch_app_check_update（npm CLI + 心甜Claw 下载页噪声过滤）', async () => {
  assert.equal(extractSemver('2.1.178 (Claude Code)'), '2.1.178')
  assert.equal(extractSemver('xtcli 1.2.80'), '1.2.80')
  assert.equal(compareSemver('1.2.80', '1.2.103'), -1)
  assert.equal(compareSemver('2.1.358', '2.1.358'), 0)
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0'), -1)

  const mock = await startMockServer((req, res) => {
    if (req.url === '/@anthropic-ai/claude-code/latest') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.358' }))
      return
    }
    if (req.url === '/download') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      // 包含 SVG 路径坐标（1.34.03 / 225.563.363）以验证必须要求前置 v 才会匹配 v1.2.103
      res.end(`
        <html><body>
          <svg><path d="M1.34.03 L225.563.363" /></svg>
          <span class="chip chip-mono">v1.2.103</span>
          <span>v1.2.99</span>
        </body></html>
      `)
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-upd-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    const ccUpd = await checkAppUpdate(store, { appId: 'claude-code' }, {
      homeDir,
      openclawDir,
      npmRegistry: mock.baseUrl,
      currentVersion: '2.1.178 (Claude Code)',
    })
    assert.equal(ccUpd.ok, true)
    assert.equal(ccUpd.currentVersion, '2.1.178')
    assert.equal(ccUpd.latestVersion, '2.1.358')
    assert.equal(ccUpd.hasUpdate, true)
    assert.equal(ccUpd.canAutoUpgrade, true)
    assert.equal(ccUpd.packageName, '@anthropic-ai/claude-code')

    const ccSame = await checkAppUpdate(store, { appId: 'claude-code' }, {
      homeDir,
      openclawDir,
      npmRegistry: mock.baseUrl,
      currentVersion: '2.1.358',
    })
    assert.equal(ccSame.hasUpdate, false)

    const xtUpd = await checkAppUpdate(store, { appId: 'xintian-claw' }, {
      homeDir,
      openclawDir,
      downloadPageUrl: `${mock.baseUrl}/download`,
      currentVersion: 'xtcli 1.2.80',
    })
    assert.equal(xtUpd.ok, true)
    assert.equal(xtUpd.currentVersion, '1.2.80')
    assert.equal(xtUpd.latestVersion, '1.2.103')
    assert.equal(xtUpd.hasUpdate, true)
    assert.equal(xtUpd.canAutoUpgrade, false)
    assert.equal(xtUpd.downloadUrl, 'https://xtclaw.xtnet.cc/download')

    // 未传入 currentVersion 时，应通过 remote_prompts_cache.json 解析客户端真实版本 1.2.103（非 xtcli 1.2.80）并返回 hasUpdate=false
    const xtDirUpd = path.join(homeDir, '.xintian-claw')
    fs.mkdirSync(xtDirUpd, { recursive: true })
    fs.writeFileSync(path.join(xtDirUpd, 'remote_prompts_cache.json'), JSON.stringify({ app_version: '1.2.103' }), 'utf8')
    const fakeXtCli = path.join(homeDir, 'missing-xtcli.exe')
    const xtSame = await checkAppUpdate(store, { appId: 'xintian-claw' }, {
      homeDir,
      openclawDir,
      binaryPath: fakeXtCli,
      downloadPageUrl: `${mock.baseUrl}/download`,
    })
    assert.equal(xtSame.currentVersion, '1.2.103')
    assert.equal(xtSame.latestVersion, '1.2.103')
    assert.equal(xtSame.hasUpdate, false)

    // 验证 Windows 下 xtcli.cmd 优先级：1. health --json > 2. version --json > 3. remote_prompts_cache.json
    if (process.platform === 'win32') {
      const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-xtcli-prio-'))
      try {
        const fakeXt = path.join(cliDir, 'xtcli.cmd')
        const fakeCfg = path.join(cliDir, 'cfg')
        fs.mkdirSync(fakeCfg, { recursive: true })
        fs.writeFileSync(path.join(fakeCfg, 'remote_prompts_cache.json'), JSON.stringify({ app_version: '1.2.101' }), 'utf8')
        // 1) health --json 成功返回 ok + client_version 1.2.103，压过 --version 1.2.80
        fs.writeFileSync(fakeXt, [
          '@echo off',
          'if "%1"=="health" (echo {"ok":true,"client_version":"1.2.103"}& exit /b 0)',
          'if "%1"=="version" (echo {"client_version":"1.2.102"}& exit /b 0)',
          'echo xtcli 1.2.80',
          'exit /b 0',
        ].join('\r\n'), 'utf8')
        assert.deepEqual(resolveXintianClientState({ configDir: fakeCfg }, fakeXt, true), { running: true, version: '1.2.103' })

        // 2) health 无 client_version 时回退 version --json
        fs.writeFileSync(fakeXt, [
          '@echo off',
          'if "%1"=="health" (exit /b 1)',
          'if "%1"=="version" (echo {"client_version":"1.2.104"}& exit /b 0)',
          'echo xtcli 1.2.80',
          'exit /b 0',
        ].join('\r\n'), 'utf8')
        assert.deepEqual(resolveXintianClientState({ configDir: fakeCfg }, fakeXt, true), { running: false, version: '1.2.104' })

        // 3) health 与 version 均未连接时回退 remote_prompts_cache.json app_version
        fs.writeFileSync(fakeXt, [
          '@echo off',
          'if "%1"=="health" (exit /b 1)',
          'if "%1"=="version" (exit /b 1)',
          'echo xtcli 1.2.80',
          'exit /b 0',
        ].join('\r\n'), 'utf8')
        assert.deepEqual(resolveXintianClientState({ configDir: fakeCfg }, fakeXt, true), { running: false, version: '1.2.101' })
      } finally {
        fs.rmSync(cliDir, { recursive: true, force: true })
      }
    }
  } finally {
    store.close()
    await mock.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('switch_detect_provider_protocol URL 规范化、存储 Key 自动回填与四协议本地 Mock 精准识别', async () => {
  const srvOpenai = await startMockServer((req, res) => {
    if (req.url === '/v1/models' && req.headers.authorization === 'Bearer sk-openai-stored') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'deepseek-chat' }] }))
      return
    }
    if (req.url === '/v1/models') {
      res.statusCode = 401
      res.end('unauthorized')
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const srvResponses = await startMockServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/responses') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ id: 'resp_1', output_text: 'hi' }))
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const srvAnthropic = await startMockServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/messages' && req.headers['x-api-key'] === 'sk-ant-1' && req.headers['anthropic-version'] === '2023-06-01') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'hi' }] }))
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const srvGemini = await startMockServer((req, res) => {
    if (req.url.startsWith('/v1beta/models') && req.url.includes('key=sk-gem-1')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }))
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-proto-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-oa',
      name: 'OpenAI Saved',
      protocol: 'openai-completions',
      baseUrl: `${srvOpenai.baseUrl}/v1`,
      apiKey: 'sk-openai-stored',
    }, null, 10))

    // 1. 留空 apiKey 时自动从 switch.db 读取 p-oa 密钥，且规范化 /v1/chat/completions/ -> /v1
    const r1 = await detectProviderProtocol(store, {
      baseUrl: `${srvOpenai.baseUrl}/v1/chat/completions/`,
      apiKey: '',
      providerId: 'p-oa',
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.wasNormalized, true)
    assert.equal(r1.normalizedUrl, `${srvOpenai.baseUrl}/v1`)
    assert.equal(r1.recommendedProtocol, 'openai-completions')
    assert.equal(r1.candidates.find(c => c.protocol === 'openai-completions').ok, true)

    // 2. OpenAI Responses 专属服务识别
    const r2 = await detectProviderProtocol(store, {
      baseUrl: `${srvResponses.baseUrl}/v1/responses`,
      apiKey: 'sk-resp',
    })
    assert.equal(r2.wasNormalized, true)
    assert.equal(r2.normalizedUrl, `${srvResponses.baseUrl}/v1`)
    assert.equal(r2.recommendedProtocol, 'openai-responses')

    // 3. Anthropic Messages 识别（剥离 /v1/messages 保持 Claude Code 兼容基址）
    const r3 = await detectProviderProtocol(store, {
      baseUrl: `${srvAnthropic.baseUrl}/v1/messages`,
      apiKey: 'sk-ant-1',
    })
    assert.equal(r3.wasNormalized, true)
    assert.equal(r3.normalizedUrl, srvAnthropic.baseUrl)
    assert.equal(r3.recommendedProtocol, 'anthropic-messages')

    // 4. Google Gemini 识别
    const r4 = await detectProviderProtocol(store, {
      baseUrl: `${srvGemini.baseUrl}/v1beta/models`,
      apiKey: 'sk-gem-1',
    })
    assert.equal(r4.wasNormalized, true)
    assert.equal(r4.normalizedUrl, `${srvGemini.baseUrl}/v1beta`)
    assert.equal(r4.recommendedProtocol, 'google-generative-ai')

    // 5. SSRF 拦截云元数据地址
    await assert.rejects(
      () => detectProviderProtocol(store, { baseUrl: 'http://169.254.169.254/latest/meta-data' }),
      /安全拦截/
    )
  } finally {
    store.close()
    await Promise.all([srvOpenai.close(), srvResponses.close(), srvAnthropic.close(), srvGemini.close()])
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('switch_app_compat_check 4 步诊断：配置语法、环境变量精确过滤、跨协议 switch_to_router 与 1-Token 流式测活', async () => {
  const sseMock = await startMockServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.setHeader('content-type', 'text/event-stream')
      res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-compat-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-ds',
      name: 'DeepSeek Mock',
      protocol: 'openai-completions',
      baseUrl: `${sseMock.baseUrl}/v1`,
      apiKey: 'sk-ds-mock',
      models: [{ id: 'deepseek-chat' }],
      defaultModel: 'deepseek-chat',
    }, null, 10))

    // Claude Code（原生 anthropic-messages）在 direct 模式接入 openai-completions -> 协议警告 switch_to_router + 流式通过
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), '{"env":{}}\n', 'utf8')
    // 写入只影响 codex 的环境变量，不应干扰 claude-code 的 env 检查
    fs.writeFileSync(path.join(homeDir, '.zshrc'), 'export OPENAI_BASE_URL="https://other.example/v1"\n', 'utf8')

    const c1 = await appCompatCheck(store, {
      appId: 'claude-code',
      providerId: 'p-ds',
      modelId: 'deepseek-chat',
    }, { homeDir, openclawDir, includeProcessEnv: false })
    assert.equal(c1.ok, true)
    assert.equal(c1.overall, 'warn')
    assert.equal(c1.checks.find(c => c.id === 'config').status, 'pass')
    assert.equal(c1.checks.find(c => c.id === 'env').status, 'pass')
    const protoCheck = c1.checks.find(c => c.id === 'protocol')
    assert.equal(protoCheck.status, 'warn')
    assert.equal(protoCheck.fixAction, 'switch_to_router')
    assert.equal(c1.checks.find(c => c.id === 'stream').status, 'pass')

    // 切换为本地路由模式后，4 项全绿
    const c2 = await appCompatCheck(store, {
      appId: 'claude-code',
      providerId: 'p-ds',
      modelId: 'deepseek-chat',
      routeMode: 'router',
    }, { homeDir, openclawDir, includeProcessEnv: false })
    assert.equal(c2.overall, 'pass')
    assert.equal(c2.checks.find(c => c.id === 'protocol').status, 'pass')

    // 损坏 JSON 配置触发 config fail
    fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), '{ broken json', 'utf8')
    const c3 = await appCompatCheck(store, {
      appId: 'claude-code',
      providerId: 'p-ds',
      modelId: 'deepseek-chat',
      routeMode: 'router',
    }, { homeDir, openclawDir, includeProcessEnv: false })
    assert.equal(c3.overall, 'fail')
    assert.equal(c3.checks.find(c => c.id === 'config').status, 'fail')
  } finally {
    store.close()
    await sseMock.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('会话标题清洗：跳过 Codex AGENTS.md / INSTRUCTIONS / automation 模板并规整截断至 80 字符', () => {
  assert.equal(extractCleanSessionTitle('# AGENTS.md instructions\n\n<INSTRUCTIONS>\n# 全局规则\n</INSTRUCTIONS>'), '')
  assert.equal(extractCleanSessionTitle('<external_automation_run>Automation: 每日同步\n详情</external_automation_run>'), '')
  assert.equal(extractCleanSessionTitle('<environment_context><cwd>/app</cwd></environment_context>'), '')

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-sess-title-'))
  try {
    const codexDay = path.join(homeDir, '.codex', 'sessions', '2027', '01')
    fs.mkdirSync(codexDay, { recursive: true })
    const longRealPrompt = '### 修复   Windows   终端启动失败\n并且支持超长标题自动规整裁剪测试零一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥一二三四五六七八九十'
    fs.writeFileSync(path.join(codexDay, 'codex-1.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-clean-1', cwd: '/repo/demo' } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '<external_automation_run>Automation: daily</external_automation_run>' }] } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n遵循中文规范\n</INSTRUCTIONS>\n<environment_context><cwd>/repo/demo</cwd></environment_context>' }] } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: longRealPrompt }] } }),
    ].join('\n'), 'utf8')

    // 纯模板会话应安全回退到文件名 stem
    fs.writeFileSync(path.join(codexDay, 'codex-boilerplate-only.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-only-bp', cwd: '/repo/demo' } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\n仅有指令\n</INSTRUCTIONS>' }] } }),
    ].join('\n'), 'utf8')

    const res = listSessions({ homeDir, appId: 'codex', limit: 10 })
    const s1 = res.sessions.find(s => s.id === 'cx-clean-1')
    assert.ok(s1)
    assert.ok(s1.title.startsWith('修复 Windows 终端启动失败 并且支持超长标题'))
    assert.ok(!s1.title.includes('\n'))
    assert.ok(!s1.title.includes('#'))
    assert.ok(!s1.title.includes('AGENTS.md'))
    assert.ok(Array.from(s1.title).length <= 80)

    const s2 = res.sessions.find(s => s.id === 'cx-only-bp')
    assert.ok(s2)
    assert.equal(s2.title, 'codex-boilerplate-only')
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('4 个新增 switch_* 命令在 Rust 与 Node 注册完整且 installCliApp 使用 @latest', () => {
  const libRs = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'src', 'lib.rs'), 'utf8')
  const modRs = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'src', 'commands', 'switch', 'mod.rs'), 'utf8')
  const indexJs = fs.readFileSync(path.join(repoRoot, 'scripts', 'switch', 'index.js'), 'utf8')
  const adaptersJs = fs.readFileSync(path.join(repoRoot, 'scripts', 'switch', 'adapters.js'), 'utf8')
  const adaptersRs = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'src', 'commands', 'switch', 'adapters.rs'), 'utf8')

  for (const cmd of [
    'switch_app_check_update',
    'switch_app_launch',
    'switch_detect_provider_protocol',
    'switch_app_compat_check',
  ]) {
    assert.ok(libRs.includes(`switch::${cmd}`), `lib.rs 缺少命令: ${cmd}`)
    assert.ok(modRs.includes(`pub async fn ${cmd}`), `switch/mod.rs 缺少命令: ${cmd}`)
    assert.ok(indexJs.includes(`async ${cmd}(`), `scripts/switch/index.js 缺少命令: ${cmd}`)
  }

  assert.match(adaptersJs, /@latest/)
  assert.match(adaptersRs, /@latest/)
})
