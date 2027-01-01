import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { openSwitchStore } from '../scripts/switch/db.js'
import { APP_CATALOG, appLifecycleFlags, findCatalogApp, resolveInstallMethod } from '../scripts/switch/catalog.js'
import { checkAppUpdate, detectAllApps } from '../scripts/switch/adapters.js'
import {
  buildLifecyclePlan,
  isolatedBinDirs,
  runAppLifecycle,
  sanitizeNpmRegistry,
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

test('应用目录：29 个应用均有安装方式与官方链接，仅真实 npm/pip 包可一键管理', () => {
  assert.equal(APP_CATALOG.length, 29)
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
  assert.throws(() => buildLifecyclePlan(findCatalogApp('cursor'), 'uninstall'), /无法一键卸载.*设置 → 应用/)
  assert.throws(() => buildLifecyclePlan(findCatalogApp('cursor'), 'reinstall'), /https:\/\/cursor\.com\/downloads/)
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
      assert.equal(byId('cursor')[key], false, key)
      assert.equal(byId('hermes')[key], false, key)
    }
    assert.equal(byId('aider').installMethod, 'pip')
    assert.equal(byId('hermes').installMethod, 'wizard')
    assert.equal(byId('cursor').downloadUrl, 'https://cursor.com/downloads')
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

test('前端 API 与远程转发：四个生命周期命令封装完整、缓存前后失效、远程放宽超时', () => {
  const tauriApi = fs.readFileSync(path.join(repoRoot, 'src/lib/tauri-api.js'), 'utf8')
  for (const [fn, cmd] of [
    ['switchAppInstall', 'switch_app_install'],
    ['switchAppUpgrade', 'switch_app_upgrade'],
    ['switchAppReinstall', 'switch_app_reinstall'],
    ['switchAppUninstall', 'switch_app_uninstall'],
  ]) {
    assert.ok(tauriApi.includes(`${fn}: (arg) => switchLifecycleInvoke('${cmd}', arg)`), fn)
  }
  assert.match(tauriApi, /invoke\(cmd, \{ appId \}\)\.finally\(\(\) => invalidate\('switch_apps_status'\)\)/)
  assert.match(tauriApi, /LONG_RUNNING_SWITCH_CMDS\.has\(cmd\) \? 15 \* 60 \* 1000 : 15000/)
})
