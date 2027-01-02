import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore } from '../scripts/switch/db.js'
import { APP_CATALOG, appLifecycleFlags, findCatalogApp, resolveInstallMethod } from '../scripts/switch/catalog.js'
import {
  checkAppUpdate,
  clearVersionCache,
  detectAllApps,
  readNpmPackageVersionFallback,
  readVersionFast,
} from '../scripts/switch/adapters.js'
import {
  appendProgressLogLines,
  buildLifecyclePlan,
  cleanupOrphanedWindowsNpmShims,
  detectInstallSource,
  getLifecycleProgress,
  isOpenClawZhInstalled,
  isolatedBinDirs,
  resetLifecycleProgressForTest,
  runAppLifecycle,
  runLifecycleStep,
  sanitizeNpmRegistry,
  stripAnsi,
} from '../scripts/switch/lifecycle.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const NPM_APPS = {
  'claude-code': '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  'gemini-cli': '@google/gemini-cli',
  'qwen-code': '@qwen-code/qwen-code',
  'copilot-cli': '@github/copilot',
  openclaw: 'openclaw',
  opencode: 'opencode-ai',
  pi: '@earendil-works/pi-coding-agent',
}

const argv = plan => plan.steps.map(s => `${s.program} ${s.args.join(' ')}`)
const ok = () => ({ ok: true, code: 0, stdout: '', stderr: '' })
const fail = stderr => ({ ok: false, code: 1, stdout: '', stderr })
// 测试专用：永不触达真实 npm / pip / uv
const fakeDeps = (runStep, runner = '') => ({
  runStep,
  detectRunner: () => runner,
  probeVersion: () => ({ binaryPath: '/fake/bin', version: '9.9.9' }),
})

test('应用目录：32 个应用均有安装方式与官方链接，仅真实 npm/pip 包可一键管理', () => {
  assert.equal(APP_CATALOG.length, 32)
  for (const meta of APP_CATALOG) {
    const flags = appLifecycleFlags(meta)
    assert.ok(flags.downloadUrl, `${meta.id} 缺少 downloadUrl`)
    assert.ok(['npm', 'pip', 'wizard', 'download'].includes(flags.installMethod), `${meta.id} installMethod=${flags.installMethod}`)
    if (NPM_APPS[meta.id]) {
      assert.equal(flags.installMethod, 'npm')
      assert.equal(meta.installPkg, NPM_APPS[meta.id])
    } else if (meta.id === 'aider') {
      assert.equal(flags.installMethod, 'pip')
      assert.equal(meta.installPkg, 'aider-chat')
    } else {
      assert.equal(meta.installPkg, '', `${meta.id} 不得虚构包名`)
    }
    const auto = Boolean(meta.installPkg)
    for (const key of ['canAutoInstall', 'canAutoUpgrade', 'canAutoReinstall', 'canAutoUninstall']) {
      assert.equal(flags[key], auto, `${meta.id}.${key}`)
    }
  }
  assert.equal(resolveInstallMethod(findCatalogApp('hermes')), 'wizard')
  assert.equal(resolveInstallMethod(findCatalogApp('deepseek-harness')), 'wizard')
  assert.equal(resolveInstallMethod(findCatalogApp('xintian-claw')), 'download')
  // 缺省推导：installPkg → setupRoute → downloadUrl
  assert.equal(resolveInstallMethod({ installPkg: 'x' }), 'npm')
  assert.equal(resolveInstallMethod({ setupRoute: '/s' }), 'wizard')
  assert.equal(resolveInstallMethod({ downloadUrl: 'https://a' }), 'download')
  assert.equal(resolveInstallMethod({ installMethod: 'bogus' }), '')
})

test('Rust 与 Node 目录契约一致：CatalogApp 解析 installMethod / pythonVersion', () => {
  const catalogRs = fs.readFileSync(path.join(repoRoot, 'src-tauri/src/commands/switch/catalog.rs'), 'utf8')
  const adaptersRs = fs.readFileSync(path.join(repoRoot, 'src-tauri/src/commands/switch/adapters.rs'), 'utf8')
  assert.match(catalogRs, /pub install_method: String/)
  assert.match(catalogRs, /pub python_version: String/)
  for (const key of ['installMethod', 'canAutoInstall', 'canAutoUpgrade', 'canAutoReinstall', 'canAutoUninstall', 'downloadUrl']) {
    assert.ok(catalogRs.includes(`"${key}":`), `Rust lifecycle_flags 缺少 ${key}`)
  }
  assert.match(adaptersRs, /meta\.lifecycle_flags\(\)/, 'Rust switch_apps_status 必须合并 lifecycle_flags')
})

test('npm 镜像校验：仅接受干净的 http(s) URL', () => {
  assert.equal(sanitizeNpmRegistry(' https://registry.npmmirror.com/ '), 'https://registry.npmmirror.com/')
  assert.equal(sanitizeNpmRegistry('http://127.0.0.1:4873'), 'http://127.0.0.1:4873')
  for (const bad of ['', 'file:///etc/passwd', 'https://a.com & calc', 'https://a.com/|x', 'https://a.com/?q=1', 'https://user:pw@a.com', 'https://a.com/%PATH%']) {
    assert.equal(sanitizeNpmRegistry(bad), '', bad)
  }
})

test('npm 步骤清单：安装 / 升级 / 重装 / 卸载逐字精确', () => {
  const meta = findCatalogApp('claude-code')
  const reg = 'https://registry.npmmirror.com'
  assert.deepEqual(argv(buildLifecyclePlan(meta, 'install', { registry: reg })), [
    'npm install -g @anthropic-ai/claude-code@latest --registry https://registry.npmmirror.com',
  ])
  assert.deepEqual(argv(buildLifecyclePlan(meta, 'upgrade', { registry: 'bad url' })), [
    'npm install -g @anthropic-ai/claude-code@latest',
  ])
  const re = buildLifecyclePlan(meta, 'reinstall')
  assert.deepEqual(argv(re), [
    'npm uninstall -g @anthropic-ai/claude-code',
    'npm install -g @anthropic-ai/claude-code@latest --force',
  ])
  assert.equal(re.steps[0].tolerateFailure, true)
  assert.equal(re.steps[1].tolerateFailure, false)
  assert.deepEqual(argv(buildLifecyclePlan(meta, 'uninstall', { registry: reg })), [
    'npm uninstall -g @anthropic-ai/claude-code',
  ])
  assert.throws(() => buildLifecyclePlan(meta, 'explode'), /未知生命周期操作/)
})

test('pip 步骤清单：优先 uv（固定 Python 3.12），回退 python -m pip', () => {
  const meta = findCatalogApp('aider')
  const uv = action => argv(buildLifecyclePlan(meta, action, { pipRunner: 'uv' }))
  assert.deepEqual(uv('install'), ['uv tool install --upgrade --python 3.12 aider-chat'])
  assert.deepEqual(uv('upgrade'), ['uv tool upgrade aider-chat', 'uv tool install --upgrade --python 3.12 aider-chat'])
  assert.deepEqual(uv('reinstall'), ['uv tool install --reinstall --python 3.12 aider-chat'])
  assert.deepEqual(uv('uninstall'), ['uv tool uninstall aider-chat'])
  const up = buildLifecyclePlan(meta, 'upgrade', { pipRunner: 'uv' })
  assert.equal(up.steps[0].tolerateFailure, true)
  assert.equal(up.steps[1].onlyIfPrevFailed, true)

  const py = action => argv(buildLifecyclePlan(meta, action, { pipRunner: 'python3' }))
  assert.deepEqual(py('install'), ['python3 -m pip install --upgrade aider-chat'])
  assert.deepEqual(py('upgrade'), ['python3 -m pip install --upgrade aider-chat'])
  assert.deepEqual(py('reinstall'), ['python3 -m pip install --force-reinstall --no-cache-dir aider-chat'])
  assert.deepEqual(py('uninstall'), ['python3 -m pip uninstall -y aider-chat'])
  assert.throws(() => buildLifecyclePlan(meta, 'install'), /未检测到 uv 或 Python 3/)
})

test('不支持一键管理的应用返回清晰中文指引', async () => {
  assert.throws(() => buildLifecyclePlan(findCatalogApp('grok-build'), 'uninstall'), /无法一键卸载.*设置 → 应用/)
  assert.throws(() => buildLifecyclePlan(findCatalogApp('cursor'), 'reinstall'), /https:\/\/x\.ai/)
  assert.throws(() => buildLifecyclePlan(findCatalogApp('devin-desktop'), 'reinstall'), /https:\/\/cognition\.ai/)
  assert.throws(() => buildLifecyclePlan(findCatalogApp('hermes'), 'install'), /专属安装向导/)
  const neverRun = () => { throw new Error('不应执行任何命令') }
  await assert.rejects(runAppLifecycle('nope', 'install', fakeDeps(neverRun)), /未知工具: nope/)
  await assert.rejects(runAppLifecycle('claude-desktop', 'uninstall', fakeDeps(neverRun)), /无法一键卸载/)
})

test('执行器：重装容忍预卸载失败，必需步骤失败即中止，uv 升级按需回退', async () => {
  const seen = []
  const res = await runAppLifecycle({ toString: () => 'codex' }.toString(), 'reinstall', fakeDeps(async s => {
    seen.push(s.args.join(' '))
    return s.args[0] === 'uninstall' ? fail('not installed') : ok()
  }))
  assert.equal(seen.length, 2)
  assert.equal(res.ok, true)
  assert.equal(res.action, 'reinstall')
  assert.equal(res.package, '@openai/codex')
  assert.equal(res.configPreserved, true)
  assert.equal(res.version, '9.9.9')
  assert.equal(res.binaryPath, '/fake/bin')

  await assert.rejects(
    runAppLifecycle('codex', 'uninstall', fakeDeps(async () => fail('EACCES'))),
    /^Error: 卸载 @openai\/codex 失败 \(exit 1\): EACCES/,
  )

  let calls = 0
  await runAppLifecycle('aider', 'upgrade', fakeDeps(async () => { calls++; return ok() }, 'uv'))
  assert.equal(calls, 1, 'uv tool upgrade 成功时不应执行回退步骤')

  const order = []
  await runAppLifecycle('aider', 'upgrade', fakeDeps(async s => {
    order.push(s.args[1])
    return s.args[1] === 'upgrade' ? fail('not installed') : ok()
  }, 'uv'))
  assert.deepEqual(order, ['upgrade', 'install'])

  await assert.rejects(
    runAppLifecycle('aider', 'install', fakeDeps(async () => fail('error: externally-managed-environment'), 'python3')),
    /建议先安装 uv/,
  )

  // 真实 Ubuntu 24.04 PEP 668 完整 stderr（>1019 字符）：头部标记超出末尾 600 字符截断窗口时仍需触发 uv 提示
  const ubuntuPep668 = [
    'error: externally-managed-environment',
    '',
    '× This environment is externally managed',
    '╰─> To install Python packages system-wide, try apt install',
    '    python3-xyz, where xyz is the package you are trying to',
    '    install.',
    '    ',
    '    If you wish to install a non-Debian-packaged Python package,',
    '    create a virtual environment using python3 -m venv path/to/venv.',
    '    Then use path/to/venv/bin/python and path/to/venv/bin/pip. Make',
    '    sure you have python3-full installed.',
    '    ',
    '    If you wish to install a non-Debian packaged Python application,',
    '    it may be easiest to use pipx install xyz, which will manage a',
    '    virtual environment for you. Make sure you have pipx installed.',
    '    ',
    '    See /usr/share/doc/python3.12/README.venv for more information.',
    '',
    'note: If you believe this is a mistake, please contact your Python installation or OS distribution provider. You can override this, at the risk of breaking your Python installation or OS distribution provider\'s OS packages.',
    'hint: See PEP 668 for the detailed specification.',
    '',
  ].join('\n')
  assert.ok(Buffer.byteLength(ubuntuPep668, 'utf8') >= 1019, `长度应 >= 1019，实际 ${Buffer.byteLength(ubuntuPep668, 'utf8')}`)
  assert.equal(ubuntuPep668.trim().slice(-600).includes('externally-managed-environment'), false)
  await assert.rejects(
    runAppLifecycle('aider', 'install', fakeDeps(async () => fail(ubuntuPep668), 'python3')),
    /uv/,
  )

  // 即使尾部不含 PEP 668 字样，也应基于未截断原文识别头部的 externally-managed-environment
  const headOnlyPep668 = `error: externally-managed-environment\n${'x'.repeat(750)}`
  await assert.rejects(
    runAppLifecycle('aider', 'install', fakeDeps(async () => fail(headOnlyPep668), 'python3')),
    /建议先安装 uv/,
  )
})

test('readVersionFast 支持自定义超时（用于生命周期操作后的慢启动冷探测）', () => {
  clearVersionCache()
  const slowArgs = ['-e', 'setTimeout(() => console.log("0.86.2"), 250)']
  assert.equal(readVersionFast(process.execPath, slowArgs, 40), '')
  clearVersionCache()
  assert.equal(readVersionFast(process.execPath, slowArgs, 10_000), '0.86.2')
})

test('执行器：并发请求串行排队，互不交叠', async () => {
  let active = 0
  let maxActive = 0
  const slow = async () => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise(r => setTimeout(r, 20))
    active--
    return ok()
  }
  await Promise.all([
    runAppLifecycle('codex', 'install', fakeDeps(slow)),
    runAppLifecycle('gemini-cli', 'upgrade', fakeDeps(slow)),
    runAppLifecycle('codex', 'uninstall', fakeDeps(slow)),
  ])
  assert.equal(maxActive, 1)
})

test('隔离环境：NPM_CONFIG_PREFIX / UV_TOOL_BIN_DIR 目录优先探测', () => {
  assert.deepEqual(isolatedBinDirs({ NPM_CONFIG_PREFIX: '/tmp/p', UV_TOOL_BIN_DIR: '/tmp/uv' }, 'linux'), [path.join('/tmp/p', 'bin'), '/tmp/uv'])
  assert.deepEqual(isolatedBinDirs({ npm_config_prefix: 'C:\\p' }, 'win32'), ['C:\\p'])
  assert.deepEqual(isolatedBinDirs({}, 'linux'), [])
})

test('switch_apps_status 每项携带生命周期能力位；PyPI 版本检查', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-lifecycle-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  const server = http.createServer((req, res) => {
    if (req.url === '/pypi/aider-chat/json') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ info: { version: '0.86.1' } }))
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const byId = id => apps.find(a => a.id === id)
    for (const key of ['canAutoInstall', 'canAutoUpgrade', 'canAutoReinstall', 'canAutoUninstall']) {
      assert.equal(byId('claude-code')[key], true, key)
      assert.equal(byId('aider')[key], true, key)
      assert.equal(byId('grok-build')[key], false, key)
      assert.equal(byId('devin-desktop')[key], false, key)
      assert.equal(byId('hermes')[key], false, key)
    }
    assert.equal(byId('aider').installMethod, 'pip')
    assert.equal(byId('hermes').installMethod, 'wizard')
    assert.equal(byId('grok-build').downloadUrl, 'https://x.ai')
    assert.equal(byId('devin-desktop').downloadUrl, 'https://cognition.ai')
    assert.ok(apps.every(a => a.downloadUrl))

    const upd = await checkAppUpdate(store, { appId: 'aider' }, {
      currentVersion: 'aider 0.80.0',
      pypiBaseUrl: `http://127.0.0.1:${server.address().port}/`,
    })
    assert.equal(upd.latestVersion, '0.86.1')
    assert.equal(upd.currentVersion, '0.80.0')
    assert.equal(upd.hasUpdate, true)
    assert.equal(upd.installMethod, 'pip')
    assert.equal(upd.canAutoUpgrade, true)
    assert.equal(upd.packageName, 'aider-chat')
  } finally {
    await new Promise(r => server.close(r))
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('前端 API 与远程转发：四个生命周期命令 + 进度与重排命令封装完整', () => {
  const tauriApi = fs.readFileSync(path.join(repoRoot, 'src/lib/tauri-api.js'), 'utf8')
  for (const [fn, cmd] of [
    ['switchAppInstall', 'switch_app_install'],
    ['switchAppUpgrade', 'switch_app_upgrade'],
    ['switchAppReinstall', 'switch_app_reinstall'],
    ['switchAppUninstall', 'switch_app_uninstall'],
  ]) {
    assert.ok(tauriApi.includes(`${fn}: (arg) => switchLifecycleInvoke('${cmd}', arg)`), fn)
  }
  assert.ok(tauriApi.includes("switchAppLifecycleProgress: () => invoke('switch_app_lifecycle_progress')"))
  assert.ok(tauriApi.includes("return invoke('switch_apps_reorder', { orderedAppIds })"))
  assert.match(tauriApi, /invoke\(cmd, \{ appId \}\)\.finally\(\(\) => invalidate\('switch_apps_status'\)\)/)
  assert.match(tauriApi, /LONG_RUNNING_SWITCH_CMDS\.has\(cmd\) \? 15 \* 60 \* 1000 : 15000/)
})

test('DB 迁移与批量重排：幂等补齐 installed_at、upsert 保留已有 installedAt、事务重排不丢其他字段', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-prefs-migrate-'))
  const cpDir = path.join(tmpDir, 'clawpanel')
  fs.mkdirSync(cpDir, { recursive: true })
  const dbPath = path.join(cpDir, 'switch.db')

  // 1. 模拟旧版 switch.db（app_preferences 无 installed_at 列）
  const sqlite = await import('node:sqlite')
  const legacyDb = new sqlite.DatabaseSync(dbPath)
  legacyDb.exec(`
    CREATE TABLE app_preferences (
      app_id TEXT PRIMARY KEY,
      visible INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      custom_config_dir TEXT NOT NULL DEFAULT '',
      edition TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 100,
      updated_at TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO app_preferences (app_id, visible, pinned, custom_config_dir, edition, sort_order, updated_at)
    VALUES ('codex', 1, 1, '/custom/codex', 'pro', 50, '2026-01-01T00:00:00.000Z');
  `)
  legacyDb.close()

  // 2. 打开 SwitchStore 自动执行幂等迁移
  const store = await openSwitchStore(tmpDir)
  try {
    const initial = store.getAppPreference('codex')
    assert.equal(initial.installedAt, '')
    assert.equal(initial.pinned, true)
    assert.equal(initial.customConfigDir, '/custom/codex')

    // 3. 写入 installedAt 后，不传 installedAt 的 upsertAppPreference 必须保留原值
    const ts = '2027-01-02T03:04:05.000Z'
    store.setAppInstalledAt('codex', ts)
    assert.equal(store.getAppPreference('codex').installedAt, ts)

    store.upsertAppPreference({
      appId: 'codex',
      visible: false,
      pinned: true,
      customConfigDir: '/custom/codex',
      edition: 'pro',
      sortOrder: 80,
    })
    const afterUpsert = store.getAppPreference('codex')
    assert.equal(afterUpsert.visible, false)
    assert.equal(afterUpsert.installedAt, ts, '未传 installedAt 时应保留原安装时间')

    // 4. reorderAppPreferences 在单事务内按 (idx + 1) * 10 更新 sortOrder，完整保留其余字段
    const count = store.reorderAppPreferences(['gemini-cli', 'codex', 'claude-code', 'codex'])
    assert.equal(count, 3, '重复 appId 应自动去重')
    const codexReordered = store.getAppPreference('codex')
    assert.equal(codexReordered.sortOrder, 20)
    assert.equal(codexReordered.visible, false)
    assert.equal(codexReordered.pinned, true)
    assert.equal(codexReordered.customConfigDir, '/custom/codex')
    assert.equal(codexReordered.edition, 'pro')
    assert.equal(codexReordered.installedAt, ts)
    assert.equal(store.getAppPreference('gemini-cli').sortOrder, 10)
    assert.equal(store.getAppPreference('claude-code').sortOrder, 30)

    // 5. 非法参数校验
    assert.throws(() => store.reorderAppPreferences('not-an-array'), /字符串数组/)
    assert.throws(() => store.reorderAppPreferences(['codex', 123]), /字符串数组/)
  } finally {
    store.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('生命周期自动记录/清除 installedAt，且 switch_apps_status 优先 pref 并回退文件 mtime', async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-installed-at-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    // 1. 安装成功自动记录 installedAt
    await runAppLifecycle('codex', 'install', {
      ...fakeDeps(async () => ok()),
      store,
    })
    const installedTs = store.getAppPreference('codex')?.installedAt
    assert.ok(installedTs && !Number.isNaN(Date.parse(installedTs)), `安装后应写入有效 ISO installedAt: ${installedTs}`)

    // 2. detectAllApps 优先返回 pref.installedAt
    const apps1 = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    assert.equal(apps1.find(a => a.id === 'codex').installedAt, installedTs)

    // 3. 卸载成功但仍残留 binaryPath 时不清空 installedAt
    await runAppLifecycle('codex', 'uninstall', {
      ...fakeDeps(async () => ok()),
      probeVersion: () => ({ binaryPath: '/still/exists/codex', version: '1.0.0' }),
      store,
    })
    assert.equal(store.getAppPreference('codex').installedAt, installedTs)

    // 4. 卸载成功且 binaryPath 为空时清空 installedAt
    await runAppLifecycle('codex', 'uninstall', {
      ...fakeDeps(async () => ok()),
      probeVersion: () => ({ binaryPath: '', version: '' }),
      store,
    })
    assert.equal(store.getAppPreference('codex').installedAt, '')

    // 5. 当 pref.installedAt 为空但已安装且存在 launchPath/binaryPath 时回退至文件 mtime
    const xtDir = path.join(homeDir, 'AppData', 'Local', '心甜Claw')
    fs.mkdirSync(xtDir, { recursive: true })
    const fakeLaunch = path.join(xtDir, '心甜Claw.exe')
    fs.writeFileSync(fakeLaunch, 'dummy')
    const expectedMtime = fs.statSync(fakeLaunch).mtime.toISOString()
    if (process.platform === 'win32') {
      const apps2 = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
      const xt = apps2.find(a => a.id === 'xintian-claw')
      if (xt && xt.launchPath === fakeLaunch) {
        assert.equal(xt.installedAt, expectedMtime)
      }
    }
  } finally {
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('实时流式进度：ANSI 清理、30 行环形日志上限、阶段流转、单调时间保底与 60s 过期', async () => {
  resetLifecycleProgressForTest()

  // 1. ANSI CSI & OSC 转义清理
  assert.equal(stripAnsi('\x1b[32madded 42 packages\x1b[0m in 3s'), 'added 42 packages in 3s')
  assert.equal(stripAnsi('\x1b]0;npm install\x07\x1b[1;34mreify:foo\x1b[39m'), 'reify:foo')

  // 2. 真实流式子进程输出（逐行实时回调 + ANSI 剥离 + \r 分隔）
  const streamed = []
  const stepRes = await runLifecycleStep(
    {
      program: process.execPath,
      args: ['-e', 'process.stdout.write("\\x1b[36midealTree:build\\x1b[0m\\r\\x1b[32mreify:done\\x1b[0m\\n"); process.stderr.write("added 12 packages in 2s\\n")'],
    },
    { onLine: line => streamed.push(stripAnsi(line).trim()) },
  )
  assert.equal(stepRes.ok, true)
  assert.deepEqual(streamed, ['idealTree:build', 'reify:done', 'added 12 packages in 2s'])

  // 3. 运行中实时进度观测：阶段、里程碑推进、单调时间保底（不超 82%）、30 行日志上限、完成 100%
  resetLifecycleProgressForTest()
  let snapshotDuringRun = null
  let floorSnapshot = null
  let taskIdSeen = ''
  await runAppLifecycle('gemini-cli', 'install', {
    detectRunner: () => '',
    probeVersion: () => ({ binaryPath: '/fake/gemini', version: '0.74.1' }),
    runStep: async (_s, { onLine }) => {
      const snapStart = getLifecycleProgress()
      assert.equal(snapStart.activeCount, 1)
      assert.equal(snapStart.tasks.length, 1)
      const t0 = snapStart.tasks[0]
      taskIdSeen = t0.id
      assert.equal(t0.appId, 'gemini-cli')
      assert.equal(t0.status, 'running')
      assert.equal(t0.phase, 'installing')
      assert.equal(t0.percent, 25)

      // 注入 45 行带 ANSI 的日志，验证 30 行环形上限
      for (let i = 1; i <= 45; i++) {
        onLine(`\x1b[33mstep line ${i}\x1b[0m`)
      }
      onLine('\x1b[32mnpm http fetch GET 200\x1b[0m')
      snapshotDuringRun = getLifecycleProgress()

      // 模拟长时间无输出：时间保底应单调推进且绝不触碰 100%（上限 82%）
      floorSnapshot = getLifecycleProgress(Date.now() + 120_000)
      return ok()
    },
  })

  assert.equal(snapshotDuringRun.tasks[0].recentLogs.length, 30)
  assert.equal(snapshotDuringRun.tasks[0].recentLogs[0], 'step line 17')
  assert.equal(snapshotDuringRun.tasks[0].recentLogs[29], 'npm http fetch GET 200')
  assert.ok(snapshotDuringRun.tasks[0].percent >= 52 && snapshotDuringRun.tasks[0].percent <= 84)
  assert.equal(floorSnapshot.tasks[0].percent, 82, '时间保底上限为 82%，完成前绝不虚报 100%')

  // 完成后达到 100% 且 activeCount 归 0
  const afterDone = getLifecycleProgress()
  assert.equal(afterDone.activeCount, 0)
  const doneTask = afterDone.tasks.find(t => t.id === taskIdSeen)
  assert.equal(doneTask.status, 'done')
  assert.equal(doneTask.phase, 'done')
  assert.equal(doneTask.percent, 100)
  assert.ok(doneTask.stepLabel.includes('0.74.1'))
  assert.ok(doneTask.finishedAt)

  // 超过 60s 后自动从缓冲区清理
  const afterTtl = getLifecycleProgress(Date.now() + 65_000)
  assert.equal(afterTtl.tasks.length, 0)

  // 4. 错误状态保留日志与错误信息
  resetLifecycleProgressForTest()
  await assert.rejects(
    runAppLifecycle('codex', 'install', {
      detectRunner: () => '',
      probeVersion: () => ({ binaryPath: '', version: '' }),
      runStep: async (_s, { onLine }) => {
        onLine('\x1b[31mERR! EACCES permission denied\x1b[0m')
        return fail('EACCES permission denied')
      },
    }),
    /EACCES/,
  )
  const errSnap = getLifecycleProgress()
  assert.equal(errSnap.activeCount, 0)
  assert.equal(errSnap.tasks[0].status, 'error')
  assert.ok(errSnap.tasks[0].error.includes('EACCES'))
  assert.ok(errSnap.tasks[0].recentLogs.includes('ERR! EACCES permission denied'))

  // 5. 16 条环形缓冲区上限验证
  resetLifecycleProgressForTest()
  for (let i = 0; i < 20; i++) {
    await runAppLifecycle('codex', 'install', fakeDeps(async () => ok()))
  }
  const capped = getLifecycleProgress()
  assert.equal(capped.tasks.length, 16)
  appendProgressLogLines(capped.tasks[0].id, '\x1b[35mextra\x1b[0m')
  resetLifecycleProgressForTest()
})

test('OpenClaw 中文版（@qingchencloud/openclaw-zh）：升级/重装保留中文版，卸载双包全清，版本检查命中 zh 包', async () => {
  const meta = findCatalogApp('openclaw')
  assert.deepEqual(meta.altInstallPkgs, ['@qingchencloud/openclaw-zh'])

  // 1. 升级中文版 -> 目标为 @qingchencloud/openclaw-zh@latest
  const upSteps = []
  const upRes = await runAppLifecycle('openclaw', 'upgrade', {
    preProbe: () => ({ binaryPath: 'C:\\Users\\u\\AppData\\Roaming\\npm\\openclaw.cmd', version: 'OpenClaw 2026.7.1-zh.2 (2d2ddc4)' }),
    probeVersion: () => ({ binaryPath: 'C:\\Users\\u\\AppData\\Roaming\\npm\\openclaw.cmd', version: '2026.7.2-zh.1' }),
    runStep: async s => { upSteps.push(`${s.program} ${s.args.join(' ')}`); return ok() },
  })
  assert.deepEqual(upSteps, ['npm install -g @qingchencloud/openclaw-zh@latest'])
  assert.equal(upRes.package, '@qingchencloud/openclaw-zh')

  // 2. 重装中文版 -> 卸载并强制安装 @qingchencloud/openclaw-zh@latest
  const reSteps = []
  await runAppLifecycle('openclaw', 'reinstall', {
    preProbe: () => ({ binaryPath: '/usr/local/bin/openclaw', version: '2026.7.1-ZH.2' }),
    probeVersion: () => ({ binaryPath: '/usr/local/bin/openclaw', version: '2026.7.2-zh.1' }),
    runStep: async s => { reSteps.push(`${s.program} ${s.args.join(' ')}`); return ok() },
  })
  assert.deepEqual(reSteps, [
    'npm uninstall -g @qingchencloud/openclaw-zh',
    'npm install -g @qingchencloud/openclaw-zh@latest --force',
  ])

  // 3. 卸载 OpenClaw -> 同时卸载 openclaw 与 @qingchencloud/openclaw-zh（含 pnpm 附加卸载测试）
  const unSteps = []
  const unRes = await runAppLifecycle('openclaw', 'uninstall', {
    preProbe: () => ({ binaryPath: 'C:\\Users\\u\\AppData\\Local\\pnpm\\openclaw.cmd', version: '2026.7.1-zh.2' }),
    detectExtraManagers: () => ['pnpm'],
    probeVersion: () => ({ binaryPath: '', version: '' }),
    runStep: async s => { unSteps.push(`${s.program} ${s.args.join(' ')}`); return ok() },
  })
  assert.deepEqual(unSteps, [
    'npm uninstall -g openclaw',
    'npm uninstall -g @qingchencloud/openclaw-zh',
    'pnpm remove -g openclaw',
    'pnpm remove -g @qingchencloud/openclaw-zh',
  ])
  assert.equal(unRes.fullyRemoved, true)
  assert.equal(unRes.remainingBinaryPath, '')
  assert.equal(unRes.remainingHint, '')

  // 4. 通过 node_modules/@qingchencloud/openclaw-zh/package.json 也能识别中文版
  const fakePrefix = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-oc-zh-'))
  try {
    const zhPkgDir = path.join(fakePrefix, 'node_modules', '@qingchencloud', 'openclaw-zh')
    fs.mkdirSync(zhPkgDir, { recursive: true })
    fs.writeFileSync(path.join(zhPkgDir, 'package.json'), JSON.stringify({ name: '@qingchencloud/openclaw-zh', version: '2026.7.1-zh.2' }), 'utf8')
    assert.equal(isOpenClawZhInstalled({ version: '2026.7.1', binaryPath: '', env: { NPM_CONFIG_PREFIX: fakePrefix } }), true)
  } finally {
    fs.rmSync(fakePrefix, { recursive: true, force: true })
  }

  // 5. checkAppUpdate 对 -zh 版本查询 @qingchencloud/openclaw-zh/latest
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-oc-upd-'))
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  const hitUrls = []
  const server = http.createServer((req, res) => {
    hitUrls.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/@qingchencloud/openclaw-zh/latest') {
      res.end(JSON.stringify({ version: '2026.7.5-zh.1' }))
    } else if (req.url === '/openclaw/latest') {
      res.end(JSON.stringify({ version: '2026.7.9' }))
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    const regUrl = `http://127.0.0.1:${server.address().port}`
    const zhUpd = await checkAppUpdate(store, { appId: 'openclaw' }, {
      currentVersion: 'OpenClaw 2026.7.1-zh.2 (2d2ddc4)',
      npmRegistry: regUrl,
    })
    assert.equal(zhUpd.packageName, '@qingchencloud/openclaw-zh')
    assert.equal(zhUpd.latestVersion, '2026.7.5-zh.1')
    assert.equal(zhUpd.hasUpdate, true)
    assert.ok(hitUrls.includes('/@qingchencloud/openclaw-zh/latest'))

    // 仅存在 openclaw.json 无二进制时，openclaw 必须是 installed: false
    fs.writeFileSync(path.join(openclawDir, 'openclaw.json'), '{"agents":{"defaults":{"model":{"primary":"openai/gpt-5"}}}}\n', 'utf8')
    const apps = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const oc = apps.find(a => a.id === 'openclaw')
    assert.equal(oc.installed, false)
    assert.equal(oc.configExists, true)
  } finally {
    await new Promise(r => server.close(r))
    store.close()
    fs.rmSync(homeDir, { recursive: true, force: true })
  }
})

test('pip（aider）多管理器彻底卸载：依次尝试 uv + pipx + pip，且诚实报告残留副本与来源', async () => {
  const seen = []
  const res = await runAppLifecycle('aider', 'uninstall', {
    detectPipRunners: () => ['uv', 'pipx', 'python3'],
    preProbe: () => ({ binaryPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\aider.exe', version: '0.86.0' }),
    probeVersion: () => ({ binaryPath: '', version: '' }),
    runStep: async s => {
      seen.push(`${s.program} ${s.args.join(' ')}`)
      // 模拟 uv 与 pipx 均未安装该包，仅 python3 -m pip 成功卸载
      return s.program === 'python3' ? ok() : fail('not installed')
    },
  })
  assert.deepEqual(seen, [
    'uv tool uninstall aider-chat',
    'pipx uninstall aider-chat',
    'python3 -m pip uninstall -y aider-chat',
  ])
  assert.equal(res.ok, true)
  assert.equal(res.fullyRemoved, true)
  assert.equal(res.remainingBinaryPath, '')

  // 卸载后外部影子副本仍存在时，诚实返回 fullyRemoved: false + remainingBinaryPath + remainingHint
  const shadowPath = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe'
  const partial = await runAppLifecycle('claude-code', 'uninstall', {
    preProbe: () => ({ binaryPath: 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd', version: '2.1.0' }),
    probeVersion: () => ({ binaryPath: shadowPath, version: '2.1.0' }),
    runStep: async () => ok(),
  })
  assert.equal(partial.ok, true)
  assert.equal(partial.fullyRemoved, false)
  assert.equal(partial.remainingBinaryPath, shadowPath)
  assert.equal(partial.remainingSource, 'winget')
  assert.equal(partial.remainingSourceLabel, 'WinGet')
  assert.match(partial.remainingHint, /仍检测到其他来源的程序副本/)
  assert.ok(partial.remainingHint.includes(shadowPath))
})

test('detectInstallSource 精确分类全部安装来源，且 Windows 孤立 npm shim 清理仅作用于 npm 前缀目录', () => {
  const cases = [
    ['C:\\Users\\u\\AppData\\Roaming\\npm\\openclaw.cmd', 'npm'],
    ['D:\\AIData\\Dev\\npm-global\\codex.cmd', 'npm'],
    ['C:\\Users\\u\\AppData\\Local\\pnpm\\openclaw.cmd', 'pnpm'],
    ['C:\\Users\\u\\.bun\\bin\\openclaw.exe', 'bun'],
    ['C:\\Users\\u\\AppData\\Roaming\\uv\\tools\\aider-chat\\Scripts\\aider.exe', 'uv'],
    ['/Users/u/.local/pipx/venvs/aider-chat/bin/aider', 'pipx'],
    ['C:\\Users\\u\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\aider.exe', 'pip'],
    ['/opt/homebrew/bin/claude', 'homebrew'],
    ['C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe', 'winget'],
    ['C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe', 'windows-store'],
    ['C:\\Users\\u\\.local\\bin\\claude.exe', 'standalone'],
    ['/Applications/Claude.app/Contents/MacOS/Claude', 'desktop-app'],
    ['C:\\Users\\u\\.openclaw\\clawpanel\\opencode\\runtime\\bin\\opencode', 'managed-runtime'],
  ]
  for (const [binPath, expected] of cases) {
    const res = detectInstallSource(binPath)
    assert.equal(res.source, expected, `${binPath} -> got ${res.source}, want ${expected}`)
    assert.ok(res.label, `${binPath} 缺少中文来源标签`)
  }

  // 验证 Windows 孤立 shim 清理（仅当 node_modules/<pkg> 已不存在且位于 npm 前缀内才清理）
  const tmpPrefix = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-npm-shim-'))
  try {
    fs.mkdirSync(path.join(tmpPrefix, 'node_modules'), { recursive: true })
    const cmdShim = path.join(tmpPrefix, 'openclaw.cmd')
    const ps1Shim = path.join(tmpPrefix, 'openclaw.ps1')
    fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8')
    fs.writeFileSync(ps1Shim, '# shim\n', 'utf8')
    const meta = findCatalogApp('openclaw')
    const removed = cleanupOrphanedWindowsNpmShims(meta, cmdShim, { NPM_CONFIG_PREFIX: tmpPrefix }, 'win32')
    assert.equal(removed.length, 2)
    assert.equal(fs.existsSync(cmdShim), false)
    assert.equal(fs.existsSync(ps1Shim), false)

    // 若位于非 npm 前缀目录，绝不误删
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-ext-bin-'))
    try {
      const extCmd = path.join(externalDir, 'openclaw.cmd')
      fs.writeFileSync(extCmd, '@echo off\r\n', 'utf8')
      const untouched = cleanupOrphanedWindowsNpmShims(meta, extCmd, { NPM_CONFIG_PREFIX: tmpPrefix }, 'win32')
      assert.equal(untouched.length, 0)
      assert.equal(fs.existsSync(extCmd), true)
    } finally {
      fs.rmSync(externalDir, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(tmpPrefix, { recursive: true, force: true })
  }
})

test('三端实测回归：isOpenClawZhInstalled 拒绝空二进制误判、Node 版本报错友好提示与 npm package.json 版本兜底', async () => {
  // 1. 仅存在残留目录且无有效 binaryPath 时，绝不误判为已安装中文版；具备 binaryPath + package.json 时准确识别
  const tmpPrefix = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-zh-guard-'))
  try {
    const zhDir = path.join(tmpPrefix, 'node_modules', '@qingchencloud', 'openclaw-zh')
    fs.mkdirSync(zhDir, { recursive: true })
    assert.equal(isOpenClawZhInstalled({ version: '', binaryPath: '', env: { NPM_CONFIG_PREFIX: tmpPrefix } }), false)

    const fakeBin = path.join(tmpPrefix, 'openclaw.cmd')
    fs.writeFileSync(fakeBin, '@echo off\r\n', 'utf8')
    // 仅有空目录无 package.json 时仍返回 false
    assert.equal(isOpenClawZhInstalled({ version: '', binaryPath: fakeBin, env: { NPM_CONFIG_PREFIX: tmpPrefix } }), false)
    fs.writeFileSync(path.join(zhDir, 'package.json'), JSON.stringify({ name: '@qingchencloud/openclaw-zh', version: '2026.7.5-zh.1' }), 'utf8')
    assert.equal(isOpenClawZhInstalled({ version: '', binaryPath: fakeBin, env: { NPM_CONFIG_PREFIX: tmpPrefix } }), true)

    // 2. npm package.json 版本毫秒级兜底（解决低配 Linux 上 gemini-cli --version 超时）
    const geminiPkgDir = path.join(tmpPrefix, 'node_modules', '@google', 'gemini-cli')
    fs.mkdirSync(geminiPkgDir, { recursive: true })
    fs.writeFileSync(path.join(geminiPkgDir, 'package.json'), JSON.stringify({ name: '@google/gemini-cli', version: '0.74.1' }), 'utf8')
    const geminiBin = path.join(tmpPrefix, 'gemini.cmd')
    fs.writeFileSync(geminiBin, '@echo off\r\n', 'utf8')
    assert.equal(readNpmPackageVersionFallback(geminiBin, findCatalogApp('gemini-cli')), '0.74.1')
  } finally {
    fs.rmSync(tmpPrefix, { recursive: true, force: true })
  }

  // 3. OpenClaw preinstall Node 版本门槛报错：剥离尾部日志噪音并追加清晰中文升级指引
  await assert.rejects(
    () => runAppLifecycle('openclaw', 'install', {
      runStep: async () => ({
        ok: false,
        code: 1,
        stdout: '',
        stderr: [
          'npm error command sh -c node scripts/preinstall-package-manager-warning.mjs',
          'npm error [openclaw] error: this OpenClaw release requires Node >=24.16.0 <25 || >=26.1.0.',
          'npm error [openclaw] detected Node 22.22.2.',
          'npm error A complete log of this run can be found in: /tmp/very-long-path-to-npm-debug-0.log',
        ].join('\n'),
      }),
    }),
    err => {
      assert.match(err.message, /requires Node >=24\.16\.0/)
      assert.match(err.message, /当前本机 Node\.js 版本不满足该工具运行要求/)
      assert.doesNotMatch(err.message, /A complete log of this run/)
      return true
    },
  )
})
