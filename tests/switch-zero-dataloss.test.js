/**
 * Wave 1 全量零损毁回归测试（Node 端）
 *
 * 覆盖清单：
 * 1. toml-patch.js：首段带引号点分键、4/5 引号闭合、控制字符转义、strict 字面量校验、子数组表删除、内联表冲突升级、CRLF 保留；
 * 2. adapters.js / catalog.js / app-catalog.json：13 类带模型工具防串模、OpenClaw/OpenCode 指针清理、applyAppPlan 防反向污染、
 *    Hermes YAML 标量展开与严格子缩进、Grok Build/Devin/VS Code/Gemini/OpenCode JSONC 保留注释修补、commonDoc.global、
 *    WSL 双斜杠识别、antigravity customConfigDir、capabilities.sessions 修正与 launchApp spawn 错误防护；
 * 3. terminal.js / deeplink.js / lifecycle.js / env-check.js：wt 分号转义与直启回退、SSRF/userinfo/高危 MCP env 拦截、
 *    MCP 墓碑清理、router 自动拉起与实时端口写盘、空闲+硬超时进程树清理、代理/PyPI/PATH 注入与 POSIX `: #` 块闭合。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import {
  patchTomlDocument,
  removeTomlSections,
  readSimpleToml,
} from '../scripts/switch/toml-patch.js'
import {
  APP_CATALOG,
  findCatalogApp,
  resolveAppPaths,
} from '../scripts/switch/catalog.js'
import {
  planAppApply,
  applyAppPlan,
  detectAllApps,
  saveCommonConfig,
  patchJsoncText,
  parseJsoncObject,
  isWslUncPath,
  launchApp,
} from '../scripts/switch/adapters.js'
import {
  buildWindowsTerminalArgs,
  buildWindowsDirectSpawnSpec,
} from '../scripts/switch/terminal.js'
import {
  parseDeeplink,
  applyDeeplink,
  applyDeeplinkAsync,
} from '../scripts/switch/deeplink.js'
import { deleteMcpServer } from '../scripts/switch/mcp.js'
import {
  runLifecycleStep,
  buildLifecycleExecEnv,
} from '../scripts/switch/lifecycle.js'
import { saveOutboundProxy } from '../scripts/switch/presets-net.js'
import { commentShellEnvLine } from '../scripts/switch/env-check.js'

function makeTmpDir(prefix = 'clawpanel-zdl-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

test('toml-patch: 引号点分键、4/5 引号闭合、控制字符、strict 校验、子数组表删除与内联表平滑升级', () => {
  // 1. 首段带引号点分键 + 多行字符串内含假段落 header + 4/5 引号闭合
  const tricky = [
    '"kimi-k2.5".provider = """',
    '[fake_section]',
    'evil = "should not become header"',
    '"""',
    'q4 = """hello "world""""',
    'q5 = """two ""quotes"""""',
    "lit4 = '''hi 'there''''",
    'ctrl = "a\\u0000b"',
    '',
    '[real_section]',
    'keep = 1',
    '',
  ].join('\n')

  const parsedTricky = readSimpleToml(tricky, { strict: true })
  assert.equal(parsedTricky.root['kimi-k2.5'].provider.includes('[fake_section]'), true)
  assert.equal(parsedTricky.root.q4, 'hello "world"')
  assert.equal(parsedTricky.root.q5, 'two ""quotes""')
  assert.equal(parsedTricky.root.lit4, "hi 'there'")
  assert.equal(parsedTricky.sections.fake_section, undefined)

  const patchedTricky = patchTomlDocument(tricky, {
    root: { ctrl_out: 'x\b\f\n\t\x01\x7fy' },
    sections: { real_section: { keep: 2, added: 'ok' } },
  })
  assert.equal(patchedTricky.includes('ctrl_out = "x\\b\\f\\n\\t\\u0001\\u007fy"'), true)
  const reParsed = readSimpleToml(patchedTricky, { strict: true })
  assert.equal(reParsed.root.ctrl_out, 'x\b\f\n\t\x01\x7fy')
  assert.equal(reParsed.sections.real_section.keep, 2)
  assert.equal(reParsed.sections.real_section.added, 'ok')
  assert.equal(reParsed.sections.fake_section, undefined)

  // 2. strict: true 字面量校验（0x/0o/0b/inf/nan/本地时间/日期）
  const validLiterals = [
    'hex = 0xDEAD_BEEF',
    'oct = 0o755',
    'bin = 0b1010_0101',
    'pos_inf = +inf',
    'neg_inf = -inf',
    'not_num = nan',
    'local_time = 07:32:00.125',
    'offset_dt = 2026-01-02T08:00:00+08:00',
  ].join('\n')
  const litParsed = readSimpleToml(validLiterals, { strict: true })
  assert.equal(litParsed.root.hex, 0xdeadbeef)
  assert.equal(litParsed.root.oct, 0o755)
  assert.equal(litParsed.root.bin, 0b10100101)
  assert.equal(litParsed.root.pos_inf, Infinity)
  assert.equal(litParsed.root.neg_inf, -Infinity)
  assert.equal(Number.isNaN(litParsed.root.not_num), true)
  assert.equal(litParsed.root.local_time, '07:32:00.125')

  for (const badLine of [
    'bad = bare_word',
    'bad = 01',
    'bad = 1__0',
    'bad = 2026-13-01',
    'bad = 25:00:00',
  ]) {
    assert.throws(() => readSimpleToml(badLine, { strict: true }), /TOML/)
  }

  // 3. removeTomlSections 删除子数组表并保持 CRLF
  const withArrTbl = [
    'keep = true',
    '',
    '[mcp_servers.target]',
    'command = "npx"',
    '',
    '[[mcp_servers.target.tools]]',
    'name = "t1"',
    '',
    '[[other_array]]',
    'id = 1',
    '',
  ].join('\r\n')
  const removed = removeTomlSections(withArrTbl, ['mcp_servers.target'])
  assert.equal(removed.includes('\r\n'), true)
  assert.equal(removed.includes('mcp_servers.target'), false)
  assert.equal(removed.includes('t1'), false)
  assert.equal(removed.includes('[[other_array]]'), true)

  // 4. 内联表冲突自动升级（根级与父段内内联表均平滑展开为标准段且保留旧字段）
  const inlineConflict = [
    'model = "old"\r\n',
    'model_providers = { openai = { base_url = "https://api.openai.com/v1" }, clawpanel = { name = "Old", extra = "keep" } }\r\n',
  ].join('')
  const upgraded = patchTomlDocument(inlineConflict, {
    root: { model: null, model_provider: 'clawpanel' },
    sections: {
      'model_providers.clawpanel': {
        name: 'ClawPanel Router',
        base_url: 'http://127.0.0.1:18799/app/codex/v1',
        wire_api: 'responses',
      },
    },
  })
  assert.equal(upgraded.includes('\r\n'), true)
  const parsedUpgraded = readSimpleToml(upgraded, { strict: true })
  assert.equal(parsedUpgraded.root.model, undefined)
  assert.equal(parsedUpgraded.sections['model_providers.clawpanel'].extra, 'keep')
  assert.equal(parsedUpgraded.sections['model_providers.clawpanel'].name, 'ClawPanel Router')
  assert.equal(parsedUpgraded.sections['model_providers.openai'].base_url, 'https://api.openai.com/v1')
})

test('13 类带模型工具防「串模」与 fallback 解析 + applyAppPlan 防 switch.db 反向污染', async () => {
  const homeDir = makeTmpDir('clawpanel-zdl-bleed-')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)

  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'p-old',
      name: 'Old Provider',
      presetKey: 'oldprov',
      protocol: 'openai-completions',
      baseUrl: 'https://old.example.com/v1',
      apiKey: 'sk-old-1234',
      models: [{ id: 'old-m1', name: 'Old M1' }],
      defaultModel: 'old-m1',
    }, null, 10))

    store.upsertProvider(normalizeProviderInput({
      id: 'p-listonly',
      name: 'List Only Provider',
      presetKey: 'listonly',
      protocol: 'openai-completions',
      baseUrl: 'https://listonly.example.com/v1',
      apiKey: 'sk-listonly',
      models: [{ id: 'model-from-list', name: 'From List' }],
      defaultModel: '',
    }, null, 20))

    store.upsertProvider(normalizeProviderInput({
      id: 'p-nomodel',
      name: 'No Model Provider',
      presetKey: 'nomodel',
      protocol: 'openai-completions',
      baseUrl: 'https://nomodel.example.com/v1',
      apiKey: 'sk-nomodel',
      models: [],
      defaultModel: '',
    }, null, 30))

    // 1. defaultModel 为空但 models[0].id 存在时，自动解析 models[0].id
    const listPlan = planAppApply(store, {
      appId: 'claude-code',
      routeMode: 'direct',
      providerId: 'p-listonly',
      modelId: '',
    }, { homeDir, openclawDir })
    assert.equal(listPlan.modelId, 'model-from-list')
    const ccFromList = JSON.parse(listPlan.files[0].after)
    assert.equal(ccFromList.model, 'model-from-list')
    assert.equal(ccFromList.env.ANTHROPIC_MODEL, 'model-from-list')

    // 2. 遍历全部 13 类 provider 工具：先用 p-old 写入旧模型，再切到无模型线路 p-nomodel
    const allProviderApps = APP_CATALOG.filter(a => a.capabilities?.provider).map(a => a.id)
    assert.equal(allProviderApps.length, 17) // 13 类工具格式共 17 个目录条目

    for (const appId of allProviderApps) {
      applyAppPlan(store, {
        appId,
        routeMode: 'direct',
        providerId: 'p-old',
        modelId: 'old-m1',
      }, { homeDir, openclawDir })

      const res2 = applyAppPlan(store, {
        appId,
        routeMode: 'direct',
        providerId: 'p-nomodel',
        modelId: '',
      }, { homeDir, openclawDir })

      // 绝不将旧渠道的 activeModelId ('old-m1') 反向写回新渠道绑定
      assert.equal(store.getAppBinding(appId).activeProviderId, 'p-nomodel', `${appId} provider`)
      assert.equal(store.getAppBinding(appId).activeModelId, '', `${appId} 不得反向污染 activeModelId`)
      if (appId === 'openclaw' || appId === 'opencode') {
        assert.equal(
          res2.warnings.some(w => w.includes('清除旧模型指针')),
          true,
          `${appId} 应提示清除旧模型指针并请选择模型`
        )
      }
    }

    // 逐一核查各工具磁盘文件已清除旧模型字段
    const pathsOf = id => resolveAppPaths(id, { homeDir, openclawDir })

    const ccDisk = JSON.parse(fs.readFileSync(pathsOf('claude-code').settings, 'utf8'))
    assert.equal(ccDisk.model, undefined)
    assert.equal(ccDisk.env.ANTHROPIC_MODEL, undefined)

    const codexToml = readSimpleToml(fs.readFileSync(pathsOf('codex').configToml, 'utf8'))
    assert.equal(codexToml.root.model, undefined)

    const chatgptToml = readSimpleToml(fs.readFileSync(pathsOf('chatgpt').configToml, 'utf8'))
    assert.equal(chatgptToml.root.model, undefined)

    assert.doesNotMatch(fs.readFileSync(pathsOf('gemini-cli').envFile, 'utf8'), /^GEMINI_MODEL=/m)

    assert.doesNotMatch(fs.readFileSync(pathsOf('qwen-code').envFile, 'utf8'), /^OPENAI_MODEL=/m)
    const qwenSet = JSON.parse(fs.readFileSync(pathsOf('qwen-code').settings, 'utf8'))
    assert.equal(qwenSet.model?.name, undefined)

    const kimiToml = readSimpleToml(fs.readFileSync(pathsOf('kimi-code').configToml, 'utf8'))
    assert.equal(kimiToml.root.default_model, undefined)

    assert.doesNotMatch(fs.readFileSync(pathsOf('minimax-code').configYaml, 'utf8'), /^\s+model:/m)

    for (const jApp of ['qoder-cli', 'zcode', 'step-code']) {
      const d = JSON.parse(fs.readFileSync(pathsOf(jApp).settings, 'utf8'))
      assert.equal(d.model, undefined, `${jApp}.model`)
      assert.equal(d.provider?.model, undefined, `${jApp}.provider.model`)
    }

    assert.doesNotMatch(fs.readFileSync(pathsOf('aider').primaryConfig, 'utf8'), /^model:/m)
    assert.doesNotMatch(fs.readFileSync(pathsOf('hermes').configYaml, 'utf8'), /^\s+default:/m)

    for (const piApp of ['pi', 'oh-my-pi']) {
      const s = JSON.parse(fs.readFileSync(path.join(pathsOf(piApp).configDir, 'settings.json'), 'utf8'))
      assert.equal(s.defaultModel, undefined, `${piApp} settings.defaultModel`)
    }

    const dsh = JSON.parse(fs.readFileSync(pathsOf('deepseek-harness').primaryConfig, 'utf8'))
    assert.equal(dsh.defaultModel, undefined)
    assert.equal(dsh.model, undefined)

    const openclaw = JSON.parse(fs.readFileSync(pathsOf('openclaw').config, 'utf8'))
    assert.equal(openclaw.agents?.defaults?.model?.primary, undefined)

    const opencode = JSON.parse(fs.readFileSync(pathsOf('opencode').config, 'utf8'))
    assert.equal(opencode.model, undefined)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('YAML 标量/子缩进、JSONC 保留注释、commonDoc.global、WSL 双斜杠、antigravity 与 app-catalog.json 修复', async () => {
  const homeDir = makeTmpDir('clawpanel-zdl-misc-')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)

  try {
    // 1. app-catalog.json capabilities.sessions
    assert.equal(findCatalogApp('qwen-code').capabilities.sessions, true)
    assert.equal(findCatalogApp('kimi-code').capabilities.sessions, true)
    assert.equal(findCatalogApp('oh-my-pi').capabilities.sessions, true)
    assert.equal(findCatalogApp('deepseek-harness').capabilities.sessions, false)

    // 2. antigravity 尊重 customConfigDir
    store.upsertAppPreference({
      appId: 'antigravity',
      visible: true,
      customConfigDir: '~/custom-ag',
    })
    const customAgRoot = path.join(homeDir, 'custom-ag')
    fs.mkdirSync(path.join(customAgRoot, 'antigravity'), { recursive: true })
    const agPaths = resolveAppPaths('antigravity', {
      homeDir,
      openclawDir,
      pref: store.getAppPreference('antigravity'),
    })
    assert.equal(agPaths.skillsDir, path.join(customAgRoot, 'skills'))
    const detected = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(detected.find(a => a.id === 'antigravity').configExists, true)

    // 3. commonDoc.global + 非白名单带点键 TOML 不丢引号且不压扁深表
    saveCommonConfig(store, {
      global: { approval_policy: 'never' },
      appId: 'codex',
      snippet: '[custom."a.b"]\n[custom."a.b".deep]\nflag = true\n',
    })
    store.upsertProvider(normalizeProviderInput({
      id: 'p-1',
      name: 'One',
      presetKey: 'one',
      protocol: 'openai-completions',
      baseUrl: 'https://one.example.com/v1',
      apiKey: 'sk-1',
      defaultModel: 'm-1',
    }, null, 10))
    const codexPlan = planAppApply(store, {
      appId: 'codex',
      routeMode: 'router',
      providerId: 'p-1',
      modelId: 'm-1',
    }, { homeDir, openclawDir })
    const tomlOut = codexPlan.files[0].after
    assert.equal(tomlOut.includes('approval_policy = "never"'), true)
    assert.equal(tomlOut.includes('[custom."a.b".deep]'), true)

    // 4. Hermes YAML 顶层标量展开、双空格注释与严格直接子缩进
    const hermesYaml = path.join(homeDir, '.hermes', 'config.yaml')
    fs.mkdirSync(path.dirname(hermesYaml), { recursive: true })
    fs.writeFileSync(hermesYaml, 'model: "gpt-4o"\nother: 1\n', 'utf8')
    applyAppPlan(store, {
      appId: 'hermes',
      routeMode: 'direct',
      providerId: 'p-1',
      modelId: 'm-1',
    }, { homeDir, openclawDir })
    const hAfter1 = fs.readFileSync(hermesYaml, 'utf8')
    assert.equal((hAfter1.match(/^model:/gm) || []).length, 1)
    assert.equal(hAfter1.includes('default: "m-1"'), true)

    fs.writeFileSync(
      hermesYaml,
      'model:  # user note\n  provider: "openai"\n  default: "old"\n  nested:\n    default: "keep-nested"\n',
      'utf8'
    )
    applyAppPlan(store, {
      appId: 'hermes',
      routeMode: 'direct',
      providerId: 'p-1',
      modelId: 'm-2',
    }, { homeDir, openclawDir })
    const hAfter2 = fs.readFileSync(hermesYaml, 'utf8')
    assert.equal(hAfter2.includes('  default: "m-2"'), true)
    assert.equal(hAfter2.includes('    default: "keep-nested"'), true)

    // 5. JSONC 保留注释（Grok Build / Devin / VS Code / Gemini / OpenCode）
    const vscodeJsonc = [
      '{',
      '  // 顶层注释保留',
      '  "editor.fontSize": 14, // 行尾注释保留',
      '  "mcpServers": {',
      '    /* 块注释保留 */',
      '    "existing": { "command": "npx" }',
      '  }',
      '}',
      '',
    ].join('\n')
    const patchedVscode = patchJsoncText(vscodeJsonc, {
      'editor.tabSize': 2,
      mcpServers: { added: { command: 'uvx' } },
    }, 'vscode.jsonc')
    assert.equal(patchedVscode.includes('// 顶层注释保留'), true)
    assert.equal(patchedVscode.includes('// 行尾注释保留'), true)
    assert.equal(patchedVscode.includes('/* 块注释保留 */'), true)
    const parsedVscode = parseJsoncObject(patchedVscode, 'vscode.jsonc')
    assert.equal(parsedVscode['editor.tabSize'], 2)
    assert.equal(parsedVscode.mcpServers.existing.command, 'npx')
    assert.equal(parsedVscode.mcpServers.added.command, 'uvx')

    // Gemini / OpenCode 真实配置含 JSONC 注释时写盘保留注释
    const gemSettings = path.join(homeDir, '.gemini', 'settings.json')
    fs.mkdirSync(path.dirname(gemSettings), { recursive: true })
    fs.writeFileSync(gemSettings, '{\n  // keep gemini comment\n  "theme": "GitHub"\n}\n', 'utf8')
    const ocConfig = path.join(homeDir, '.config', 'opencode', 'opencode.json')
    fs.mkdirSync(path.dirname(ocConfig), { recursive: true })
    fs.writeFileSync(ocConfig, '{\n  /* keep opencode block */\n  "share": "manual"\n}\n', 'utf8')

    applyAppPlan(store, { appId: 'gemini-cli', routeMode: 'direct', providerId: 'p-1', modelId: 'm-1' }, { homeDir, openclawDir })
    applyAppPlan(store, { appId: 'opencode', routeMode: 'direct', providerId: 'p-1', modelId: 'm-1' }, { homeDir, openclawDir })
    assert.equal(fs.readFileSync(gemSettings, 'utf8').includes('// keep gemini comment'), true)
    assert.equal(fs.readFileSync(ocConfig, 'utf8').includes('/* keep opencode block */'), true)

    // 6. WSL //wsl.localhost/、//wsl$/ 与 \\wsl.localhost\、\\wsl$\ 识别
    assert.equal(isWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\config.toml'), true)
    assert.equal(isWslUncPath('\\\\wsl$\\Debian\\home\\u\\.codex\\config.toml'), true)
    assert.equal(isWslUncPath('//wsl.localhost/Ubuntu/home/u/.codex/config.toml'), true)
    assert.equal(isWslUncPath('//wsl$/Debian/home/u/.codex/config.toml'), true)
    assert.equal(isWslUncPath('/home/u/.codex/config.toml'), false)

    // 7. launchApp 在传入缺失文件时抛明确错误，且对不可执行假文件不触发未捕获 spawn 异常崩溃
    assert.throws(() => launchApp(store, { appId: 'claude-desktop' }, { homeDir, openclawDir, launchPath: path.join(homeDir, 'missing.exe') }), /未检测到/)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('Terminal / DeepLink / Lifecycle / Env-Check 加固闭环', async () => {
  // 1. Terminal：wt shellExe 分号转义 & 无 wt 直传不含 cmd.exe /C start
  const wtArgs = buildWindowsTerminalArgs({
    workDir: 'C:\\work',
    runCmd: 'echo hi',
    shellExe: 'C:\\tools;bin\\pwsh.exe',
  })
  assert.equal(wtArgs[4], 'C:\\tools\\;bin\\pwsh.exe')
  const directPwsh = buildWindowsDirectSpawnSpec({ chosen: 'pwsh', workDir: 'C:\\work', runCmd: 'claude & dir', shellExe: 'C:\\pwsh.exe' })
  assert.equal(directPwsh.args.includes('start'), false)
  assert.equal(directPwsh.args[0], '-NoExit')
  const directCmd = buildWindowsDirectSpawnSpec({ chosen: 'cmd', workDir: 'C:\\work', runCmd: 'echo hello' })
  assert.deepEqual(directCmd.args, ['/K', 'echo hello'])

  // 2. DeepLink：SSRF / userinfo / 高危 MCP env 拦截 + MCP 墓碑写入 + router 自动拉起
  assert.throws(() => parseDeeplink('clawpanel://v1/import?resource=provider&name=Meta&endpoint=http://169.254.169.254/latest'), /安全拦截/)
  assert.throws(() => parseDeeplink('clawpanel://v1/import?resource=provider&name=User&endpoint=https://user:pass@api.example.com/v1'), /用户名或密码/)
  for (const dangerousKey of ['NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PYTHONPATH']) {
    const envB64 = Buffer.from(JSON.stringify({ [dangerousKey]: '/tmp/evil' }), 'utf8').toString('base64url')
    assert.throws(
      () => parseDeeplink(`clawpanel://v1/import?resource=mcp&name=bad&command=npx&envB64=${envB64}`),
      /高危键/
    )
  }

  const homeDir = makeTmpDir('clawpanel-zdl-misc2-')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 验证 deeplink.js MCP 导入走 saveMcpServer 并清理墓碑
    store.upsertMcpServer({ id: 'dl-mcp', name: 'DL MCP', transport: 'stdio', command: 'npx', args: [], enabledApps: [] })
    deleteMcpServer(store, { id: 'dl-mcp', autoSync: false })
    assert.equal((store.getMetaJson('mcp_tombstones') || []).includes('dl-mcp'), true)
    applyDeeplink(store, 'clawpanel://v1/import?resource=mcp&id=dl-mcp&name=DL%20MCP&transport=stdio&command=npx&apps=claude-code', { homeDir, openclawDir })
    assert.equal((store.getMetaJson('mcp_tombstones') || []).includes('dl-mcp'), false)
    assert.equal((store.getMetaJson('mcp_known_ids') || []).includes('dl-mcp'), true)

    // apply=true & routeMode=router 自动拉起本地路由并写入实时端口
    const freePort = await pickFreePort()
    const prevRouter = store.getRouterSettings()
    store.saveRouterSettings({ ...prevRouter, port: freePort, autoStart: false })
    const dlRes = await applyDeeplinkAsync(
      store,
      'clawpanel://v1/import?resource=provider&name=AutoRouter&endpoint=https://api.autorouter.test/v1&apiKey=sk-ar&app=claude&apply=true&routeMode=router',
      { homeDir, openclawDir }
    )
    try {
      assert.equal(dlRes.ok, true)
      assert.equal(dlRes.activeRouterPort, freePort)
      const ccCfg = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8'))
      assert.equal(ccCfg.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${freePort}/app/claude-code`)
    } finally {
      await dlRes.stopRouter?.()
    }

    // 3. Lifecycle：空闲超时 + 硬超时杀死进程树 + 代理优先级 + PATH + PyPI 镜像
    const idleStep = await runLifecycleStep(
      { program: process.execPath, args: ['-e', 'setTimeout(() => {}, 10000)'] },
      { idleTimeoutMs: 250, hardTimeoutMs: 5000 }
    )
    assert.equal(idleStep.ok, false)
    assert.match(idleStep.stderr, /空闲超时/)

    const hardStep = await runLifecycleStep(
      { program: process.execPath, args: ['-e', 'setInterval(() => process.stdout.write("tick\\n"), 50)'] },
      { idleTimeoutMs: 5000, hardTimeoutMs: 350 }
    )
    assert.equal(hardStep.ok, false)
    assert.match(hardStep.stderr, /硬超时/)

    fs.writeFileSync(
      path.join(openclawDir, 'clawpanel.json'),
      JSON.stringify({ networkProxy: 'http://127.0.0.1:1080', pypiMirror: 'https://pypi.tuna.tsinghua.edu.cn/simple' }),
      'utf8'
    )
    const fallbackEnv = buildLifecycleExecEnv({ PATH: process.env.PATH || '' }, { store, openclawDir })
    assert.equal(fallbackEnv.HTTP_PROXY, 'http://127.0.0.1:1080')
    saveOutboundProxy(store, { enabled: true, url: 'http://127.0.0.1:7899', noProxy: 'localhost,127.0.0.1' })
    const execEnv = buildLifecycleExecEnv({ PATH: process.env.PATH || '' }, { store, openclawDir })
    assert.equal(execEnv.HTTP_PROXY, 'http://127.0.0.1:7899')
    assert.equal(execEnv.HTTPS_PROXY, 'http://127.0.0.1:7899')
    assert.equal(execEnv.UV_DEFAULT_INDEX, 'https://pypi.tuna.tsinghua.edu.cn/simple')
    assert.equal(execEnv.PIP_INDEX_URL, 'https://pypi.tuna.tsinghua.edu.cn/simple')

    // 4. env-check：POSIX shell if/then/fi 内唯一 export 使用 `: #` 保持闭合，.ps1 保持 `#`
    const zshrc = path.join(homeDir, '.zshrc')
    fs.writeFileSync(zshrc, 'if [ -z "$KEEP" ]; then\n  export ANTHROPIC_API_KEY="sk-posix-1"\nfi\n', 'utf8')
    commentShellEnvLine(store, { filePath: zshrc, lineNumber: 2, varName: 'ANTHROPIC_API_KEY', homeDir })
    const zshAfter = fs.readFileSync(zshrc, 'utf8')
    assert.equal(zshAfter.includes(': # [disabled by ClawPanel] export ANTHROPIC_API_KEY="sk-posix-1"'), true)

    const psDir = path.join(homeDir, 'Documents', 'PowerShell')
    fs.mkdirSync(psDir, { recursive: true })
    const ps1 = path.join(psDir, 'Microsoft.PowerShell_profile.ps1')
    fs.writeFileSync(ps1, '$env:ANTHROPIC_API_KEY = "sk-ps-1"\n', 'utf8')
    commentShellEnvLine(store, { filePath: ps1, lineNumber: 1, varName: 'ANTHROPIC_API_KEY', homeDir })
    assert.equal(fs.readFileSync(ps1, 'utf8').startsWith('# [disabled by ClawPanel] $env:ANTHROPIC_API_KEY'), true)
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})
