/**
 * Milestone 7: 声明式多开实例与 Windows WSL2 同步回归与安全红线测试
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { APP_CATALOG, findCatalogApp } from '../scripts/switch/catalog.js'
import { detectAllApps } from '../scripts/switch/adapters.js'
import {
  saveInstance,
  listInstances,
  deleteInstance,
  stopInstance,
  isPidRunning,
  validateInstanceEnv,
} from '../scripts/switch/instances.js'
import {
  parseWslListOutput,
  validateWslDistroName,
  buildWslUncHome,
  resolveWslUncTarget,
  planWslSyncIntoHome,
  wslListDistros,
} from '../scripts/switch/wsl.js'

function makeTmpTree(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `cp-m7-${tag}-`))
  const homeDir = path.join(root, 'home')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  return { root, homeDir, openclawDir }
}

test('Catalog: 15 款支持声明式多开的 CLI/IDE 均携带标准 instanceSpec 并透传至 detectAllApps', async () => {
  const { root, homeDir, openclawDir } = makeTmpTree('spec')
  const store = await openSwitchStore(openclawDir)
  try {
    const eligible = APP_CATALOG.filter(a => Boolean(a.instanceSpec))
    assert.equal(eligible.length, 15)
    for (const id of ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'kimi-code', 'openclaw', 'hermes', 'opencode', 'deepseek-harness', 'pi']) {
      const app = findCatalogApp(id)
      assert.equal(app?.instanceSpec?.kind, 'env-dir', `${id} 应配置 env-dir instanceSpec`)
      assert.ok(app?.instanceSpec?.envVar, `${id} 应声明 envVar`)
    }
    for (const id of ['antigravity', 'grok-build', 'devin-desktop', 'trae', 'zed']) {
      const app = findCatalogApp(id)
      assert.equal(app?.instanceSpec?.kind, 'user-data-dir', `${id} 应配置 user-data-dir instanceSpec`)
      assert.equal(app?.instanceSpec?.flag, '--user-data-dir')
    }
    const detected = detectAllApps(store, { homeDir, openclawDir, detectBinaries: false })
    const claude = detected.find(a => a.id === 'claude-code')
    assert.equal(claude?.instanceSpec?.envVar, 'CLAUDE_CONFIG_DIR')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Multi-Instance: 隔离物化零宿主污染、危险 env 拦截、pid<=1 安全保护与沙盒目录删除校验', async () => {
  const { root, homeDir, openclawDir } = makeTmpTree('inst')
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-isolated',
      name: 'Work Claude',
      protocol: 'anthropic-messages',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-ant-isolated-m7',
      defaultModel: 'claude-sonnet-4',
      models: [{ id: 'claude-sonnet-4' }],
      enabled: true,
    }, null, 10))

    // 1. 拒绝危险 env 覆盖与非法键名
    assert.throws(() => validateInstanceEnv({ PATH: '/tmp/bad' }), /禁止/)
    assert.throws(() => validateInstanceEnv({ LD_PRELOAD: '/tmp/evil.so' }), /禁止/)
    assert.throws(() => validateInstanceEnv({ NODE_OPTIONS: '--inspect' }), /禁止/)
    assert.throws(() => validateInstanceEnv({ '123INVALID': 'x' }), /非法环境变量名/)

    assert.throws(() => saveInstance(store, {
      id: 'bad-env',
      appId: 'claude-code',
      name: 'Bad',
      extraEnv: { DYLD_INSERT_LIBRARIES: '/evil.dylib' },
    }, { homeDir, openclawDir }), /禁止/)

    // 2. 正常创建 Claude Code 隔离实例并物化配置，绝不写入宿主 ~/.claude
    const res = saveInstance(store, {
      id: 'work-profile',
      appId: 'claude-code',
      name: '工作专号',
      providerId: 'prov-isolated',
      modelId: 'claude-sonnet-4',
      routeMode: 'direct',
      extraArgs: ['--verbose'],
      extraEnv: { CUSTOM_PROFILE_TAG: 'work' },
      pinned: true,
    }, { homeDir, openclawDir })
    assert.equal(res.ok, true)
    const pDir = res.instance.profileDir
    assert.ok(fs.existsSync(path.join(pDir, 'settings.json')), '应在隔离目录物化 settings.json')
    const cfg = JSON.parse(fs.readFileSync(path.join(pDir, 'settings.json'), 'utf8'))
    assert.equal(cfg.env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-isolated-m7')
    assert.equal(fs.existsSync(path.join(homeDir, '.claude', 'settings.json')), false, '严禁污染宿主 .claude 目录')

    const listed = listInstances(store, { appId: 'claude-code' })
    assert.equal(listed.instances.length, 1)
    assert.equal(listed.instances[0].pinned, true)
    assert.equal(listed.instances[0].running, false)

    // 3. pid <= 1 绝对不得执行 kill
    assert.equal(isPidRunning(0), false)
    assert.equal(isPidRunning(1), false)
    assert.equal(isPidRunning(-5), false)
    const st = stopInstance(store, { id: 'work-profile' })
    assert.equal(st.stopped, false)

    // 4. 沙盒外目录拒绝 deleteProfileDir=true 清理
    const outsideDir = path.join(root, 'external-dir')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'precious', 'utf8')
    saveInstance(store, {
      id: 'ext-profile',
      appId: 'codex',
      name: '外部目录',
      profileDir: outsideDir,
    }, { homeDir, openclawDir })
    assert.throws(() => deleteInstance(store, { id: 'ext-profile', deleteProfileDir: true }, { openclawDir }), /安全拦截/)
    assert.equal(fs.existsSync(path.join(outsideDir, 'keep.txt')), true)

    // 5. 删除实例：沙盒内允许连带删除；另外删除绑定 provider 时自动清空 dangling providerId
    const deleted = deleteInstance(store, { id: 'work-profile', deleteProfileDir: true }, { openclawDir })
    assert.equal(deleted.ok, true)
    assert.equal(fs.existsSync(pDir), false)

    saveInstance(store, {
      id: 'p-cascade',
      appId: 'claude-code',
      name: 'Cascade',
      providerId: 'prov-isolated',
    }, { homeDir, openclawDir })
    store.deleteProvider('prov-isolated')
    assert.equal(store.getAppInstance('p-cascade')?.providerId, '')
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('WSL Sync: UTF-16LE 解析、发行版正则校验、UNC $HOME 防逃逸与非 Windows 降级', async () => {
  const raw = '  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Running         2\r\n  Debian          Stopped         2\r\n  ../evil         Running         2\r\n'
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(raw, 'utf16le')])
  const parsed = parseWslListOutput(utf16)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].name, 'Ubuntu-24.04')
  assert.equal(parsed[0].isDefault, true)
  assert.equal(parsed[0].state, 'Running')
  assert.equal(parsed[1].name, 'Debian')
  assert.equal(parsed[1].isDefault, false)

  assert.equal(validateWslDistroName('Ubuntu-24.04'), 'Ubuntu-24.04')
  assert.throws(() => validateWslDistroName('../bad'), /非法字符/)
  assert.throws(() => validateWslDistroName('bad distro'), /非法字符/)

  const uncHome = buildWslUncHome(path.join(os.tmpdir(), 'wsl-mock'), 'Ubuntu-24.04', '/home/alice')
  assert.ok(resolveWslUncTarget(uncHome, '.claude/settings.json').endsWith('settings.json'))
  assert.throws(() => resolveWslUncTarget(uncHome, '../../etc/passwd'), /逃逸/)
  assert.throws(() => resolveWslUncTarget(uncHome, '/etc/passwd'), /非法/)

  if (process.platform !== 'win32') {
    const res = wslListDistros()
    assert.equal(res.supported, false)
  }

  // 验证 planWslSyncIntoHome 基于绑定或宿主配置生成精确目标与 Diff
  const { root, homeDir, openclawDir } = makeTmpTree('wsl')
  const uncMockHome = path.join(root, 'wsl-home')
  fs.mkdirSync(uncMockHome, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-wsl',
      name: 'WSL Direct',
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-wsl-key',
      defaultModel: 'gpt-5',
      models: [{ id: 'gpt-5' }],
      enabled: true,
    }, null, 10))
    store.upsertAppBinding({
      appId: 'codex',
      activeProviderId: 'prov-wsl',
      activeModelId: 'gpt-5',
      routeMode: 'direct',
    })
    const { files } = planWslSyncIntoHome(store, {
      distro: 'Ubuntu-24.04',
      uncHome: uncMockHome,
      appIds: ['codex'],
      hostHome: homeDir,
      hostOpenclawDir: openclawDir,
    })
    assert.ok(files.some(f => f.appId === 'codex' && f.targetPath.startsWith(uncMockHome) && f.changed))
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
