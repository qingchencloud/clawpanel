import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { LocalRouter } from '../scripts/switch/router.js'
import { rectifyRequest } from '../scripts/switch/rectifier.js'
import {
  providerPresetsDoc,
  fetchProviderModels,
  testProviderEndpoints,
  queryProviderBalance,
  getOutboundProxy,
  saveOutboundProxy,
} from '../scripts/switch/presets-net.js'
import { listTerminals, savePreferredTerminal } from '../scripts/switch/terminal.js'
import {
  listSkillRepos,
  saveSkillRepos,
  installZipSkills,
} from '../scripts/switch/skills-hub.js'
import {
  listAccounts,
  captureCurrentAccount,
  saveAccount,
  activateAccount,
  deleteAccount,
} from '../scripts/switch/accounts.js'
import { detectAllApps, planAppApply } from '../scripts/switch/adapters.js'
import { restoreSnapshot } from '../scripts/switch/snapshot.js'

/** 构造最小合法 ZIP 压缩包（支持 stored / deflate，用于 ZIP Skill 导入与 Zip-Slip 防护测试） */
function buildMiniZip(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const rawBuf = Buffer.from(f.content, 'utf8')
    const method = f.deflate ? 8 : 0
    const compBuf = f.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf
    const crc = crc32(rawBuf)

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(compBuf.length, 18)
    lh.writeUInt32LE(rawBuf.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lh, nameBuf, compBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compBuf.length, 20)
    cd.writeUInt32LE(rawBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    centralParts.push(cd, nameBuf)

    offset += lh.length + nameBuf.length + compBuf.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

async function startMockServer(handler) {
  const srv = http.createServer(handler)
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  return { srv, port, baseUrl: `http://127.0.0.1:${port}` }
}

test('M5 厂商预设目录 + 拉取模型 + 多端点测速 + 声明式余额查询 + 出站代理校验', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m5-net-'))
  const store = await openSwitchStore(tmp)

  const doc = providerPresetsDoc()
  assert.equal(doc.officialChannel?.id, 'clawpanel-official')
  assert.equal(doc.presets.length, 5, `期望 5 套纯通用协议模板，实际 ${doc.presets.length}`)
  assert.equal(doc.balanceTemplates.length, 6, `期望 6 套通用余额模板，实际 ${doc.balanceTemplates.length}`)

  const mock = await startMockServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }))
      return
    }
    if (req.url === '/v1/dashboard/billing/subscription') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ hard_limit_usd: 100.0 }))
      return
    }
    if (req.url === '/v1/dashboard/billing/usage') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ total_usage: 2550 })) // $25.50
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  try {
    const prov = normalizeProviderInput({
      id: 'p-mock',
      name: 'Mock Relay',
      protocol: 'openai-completions',
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'sk-test-balance-9999',
      models: [{ id: 'deepseek-chat' }],
      defaultModel: 'deepseek-chat',
    })
    store.upsertProvider(prov)

    // 1. 拉取上游模型
    const fetched = await fetchProviderModels(store, { providerId: 'p-mock' })
    assert.equal(fetched.ok, true)
    assert.equal(fetched.count, 2)
    assert.deepEqual(fetched.models.map(m => m.id), ['deepseek-chat', 'deepseek-reasoner'])

    // 2. 多端点并行测速优选
    const speed = await testProviderEndpoints(store, {
      providerId: 'p-mock',
      endpoints: [`${mock.baseUrl}/v1`, 'http://127.0.0.1:1/v1'],
    })
    assert.equal(speed.results.length, 2)
    assert.equal(speed.fastestUrl, `${mock.baseUrl}/v1`)
    assert.equal(speed.results[0].ok, true)
    assert.equal(speed.results[1].ok, false)

    // 3. 安全声明式余额查询（通用 OpenAI Billing 双接口聚合）
    const bal = await queryProviderBalance(store, { providerId: 'p-mock', templateId: 'openai-billing-standard' })
    assert.equal(bal.ok, true)
    assert.equal(bal.total, 100)
    assert.equal(bal.used, 25.5)
    assert.equal(bal.remaining, 74.5)
    assert.equal(bal.summary, '$74.50 / $100.00')

    // 4. 出站代理持久化与合法性校验
    const defProxy = getOutboundProxy(store)
    assert.equal(defProxy.enabled, false)
    assert.throws(() => saveOutboundProxy(store, { enabled: true, url: 'ftp://bad' }))
    const savedProxy = saveOutboundProxy(store, { enabled: true, url: 'http://127.0.0.1:7890', noProxy: 'localhost,127.0.0.1' })
    assert.equal(savedProxy.enabled, true)
    assert.equal(getOutboundProxy(store).url, 'http://127.0.0.1:7890')
  } finally {
    await new Promise(r => mock.srv.close(r))
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M5 聚合模式（Aggregation Mode）：统一 /v1/models 合并多渠道 + 按模型名/前缀自动分发上游', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m5-agg-'))
  const store = await openSwitchStore(tmp)

  const hits = []
  const upA = await startMockServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      hits.push({ upstream: 'A', model: parsed.model })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'cmpl-a',
        model: parsed.model,
        choices: [{ message: { role: 'assistant', content: 'from-A' }, finish_reason: 'stop' }],
      }))
    })
  })
  const upB = await startMockServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}')
      hits.push({ upstream: 'B', model: parsed.model })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'cmpl-b',
        model: parsed.model,
        choices: [{ message: { role: 'assistant', content: 'from-B' }, finish_reason: 'stop' }],
      }))
    })
  })

  const router = new LocalRouter(store)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-alpha',
      name: 'Alpha',
      protocol: 'openai-completions',
      baseUrl: `${upA.baseUrl}/v1`,
      apiKey: 'sk-a',
      models: [{ id: 'model-alpha' }],
      defaultModel: 'model-alpha',
    }))
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-beta',
      name: 'Beta',
      protocol: 'openai-completions',
      baseUrl: `${upB.baseUrl}/v1`,
      apiKey: 'sk-b',
      models: [{ id: 'model-beta' }],
      defaultModel: 'model-beta',
    }))
    store.upsertAppBinding({
      appId: 'claude-code',
      routeMode: 'aggregate',
      activeProviderId: 'prov-alpha',
      activeModelId: 'model-alpha',
      tierModels: {},
      failoverChain: [],
      failoverEnabled: true,
      officialFallback: false,
    })

    const st = await router.start(0)
    const token = store.getRouterSettings().token

    // 1. /v1/models 应包含两家渠道的裸名 + 前缀全名
    const mRes = await fetch(`${st.baseUrl}/app/claude-code/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const mJson = await mRes.json()
    const ids = mJson.data.map(x => x.id)
    assert.ok(ids.includes('model-alpha'))
    assert.ok(ids.includes('model-beta'))
    assert.ok(ids.includes('prov-alpha/model-alpha'))
    assert.ok(ids.includes('prov-beta/model-beta'))

    // 2. 请求裸名 model-beta 自动路由至 prov-beta
    const r1 = await fetch(`${st.baseUrl}/app/claude-code/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'model-beta', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('x-clawpanel-provider'), 'prov-beta')

    // 3. 请求显式前缀 prov-alpha/custom-x 自动剥离前缀并路由至 prov-alpha
    const r2 = await fetch(`${st.baseUrl}/app/claude-code/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'prov-alpha/custom-x', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r2.status, 200)
    assert.equal(r2.headers.get('x-clawpanel-provider'), 'prov-alpha')
    assert.deepEqual(hits, [
      { upstream: 'B', model: 'model-beta' },
      { upstream: 'A', model: 'custom-x' },
    ])
  } finally {
    await router.stop()
    await new Promise(r => upA.srv.close(r))
    await new Promise(r => upB.srv.close(r))
    store.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M5 Rectifier 图片降级黄金用例 + Skills ZIP 导入与 Zip-Slip 拦截 + 官方多账号中心 + 28 款应用', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m5-full-'))
  const openclawDir = path.join(home, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)

  try {
    // 1. Rectifier 图片降级黄金用例
    const fx = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tests/fixtures/switch/rectifier-cases.json'), 'utf8'))
    const imgFx = fx.stripImagesFallback
    const anth = rectifyRequest('anthropic-messages', imgFx.anthropicInput, { enabled: true, stripImages: true })
    assert.equal(anth.changed, true)
    assert.equal(anth.body.messages[0].content[1].type, 'text')
    assert.equal(anth.body.messages[0].content[1].text, imgFx.expectedPlaceholder)

    const oai = rectifyRequest('openai-completions', imgFx.openaiInput, { enabled: true, stripImages: true })
    assert.equal(oai.changed, true)
    assert.equal(oai.body.messages[0].content[1].text, imgFx.expectedPlaceholder)

    // 2. Skills 预设仓库列表 & 保存 + ZIP 技能包安全导入 + Zip-Slip 拒绝
    const repos0 = listSkillRepos(store)
    assert.ok(repos0.repos.length >= 3)
    saveSkillRepos(store, [...repos0.repos, { owner: 'custom-org', repo: 'my-skills', branch: 'main' }])
    assert.equal(listSkillRepos(store).repos.length, repos0.repos.length + 1)

    const goodZip = buildMiniZip([
      { name: 'my-cool-skill/SKILL.md', content: '---\nname: Cool Skill\ndescription: From zip\n---\n\nHello!\n', deflate: true },
      { name: 'my-cool-skill/helper.txt', content: 'ok', deflate: false },
    ])
    const zipRes = installZipSkills(store, {
      filename: 'bundle.zip',
      zipBase64: goodZip.toString('base64'),
      homeDir: home,
      openclawDir,
    })
    assert.equal(zipRes.ok, true)
    assert.equal(zipRes.count, 1)
    assert.equal(zipRes.skills[0].slug, 'my-cool-skill')

    const evilZip = buildMiniZip([
      { name: '../escaped.txt', content: 'pwned', deflate: false },
    ])
    assert.throws(() => installZipSkills(store, {
      filename: 'evil.zip',
      zipBase64: evilZip.toString('base64'),
      homeDir: home,
      openclawDir,
    }), /路径穿越/)

    // 3. 官方多账号中心：捕获 -> 新建 -> 切换生效（自动快照）-> 回滚 -> 删除
    const codexDir = path.join(home, '.codex')
    fs.mkdirSync(codexDir, { recursive: true })
    const authPath = path.join(codexDir, 'auth.json')
    fs.writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: 'sk-account-one-1111', email: 'acc-a@example.com' }, null, 2))
    const prevCodexHome = process.env.CODEX_HOME
    delete process.env.CODEX_HOME
    try {
      const cap = captureCurrentAccount(store, { service: 'codex', label: '主账号 A', homeDir: home })
      assert.equal(cap.ok, true)
      const saved2 = saveAccount(store, { service: 'codex', label: '备用账号 B', token: 'sk-account-two-2222' }, { homeDir: home })
      assert.equal(saved2.ok, true)

      // 同 handle 重复 capture 去重；且硬盘轮换 refresh_token -> activateAccount 切走前写回原激活槽位
      fs.writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: 'sk-account-one-1111', email: 'acc-a@example.com', tokens: { refresh_token: 'rt-fresh' } }, null, 2))
      const capDup = captureCurrentAccount(store, { service: 'codex', homeDir: home })
      assert.equal(capDup.account.id, cap.account.id)
      fs.writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: 'sk-account-one-1111', email: 'acc-a@example.com', tokens: { refresh_token: 'rt-fresh-2' } }, null, 2))

      const list = listAccounts(store, { service: 'codex', homeDir: home })
      assert.equal(list.accounts.length, 2)
      assert.ok(!JSON.stringify(list).includes('sk-account-one-1111'), '账号列表严禁泄露明文 Token')

      const act = activateAccount(store, { id: saved2.account.id, homeDir: home })
      assert.equal(act.ok, true)
      assert.ok(fs.readFileSync(authPath, 'utf8').includes('sk-account-two-2222'))
      assert.equal(store.getOfficialAccount(cap.account.id).snapshotJson.tokens.refresh_token, 'rt-fresh-2')
      // 自动快照可回滚回主账号 A
      restoreSnapshot(store, act.snapshotId)
      assert.ok(fs.readFileSync(authPath, 'utf8').includes('sk-account-one-1111'))

      // 验证 Claude / Gemini 手动 Token 写入格式
      const ccManual = saveAccount(store, { service: 'claude', label: 'Claude 手动', token: 'sk-ant-manual' }, { homeDir: home })
      assert.equal(store.getOfficialAccount(ccManual.account.id).snapshotJson.claudeAiOauth.accessToken, 'sk-ant-manual')
      const gmManual = saveAccount(store, { service: 'gemini', label: 'Gemini 手动', token: 'ya29-manual' }, { homeDir: home })
      assert.equal(store.getOfficialAccount(gmManual.account.id).snapshotJson.access_token, 'ya29-manual')

      assert.equal(deleteAccount(store, { id: saved2.account.id }).deleted, true)
    } finally {
      if (prevCodexHome !== undefined) process.env.CODEX_HOME = prevCodexHome
    }

    // 4. 终端检测 + savePreferredTerminal 持久化 + 28 款应用 + aggregate 模式 Dry-Run
    const terms = listTerminals(store)
    assert.ok(Array.isArray(terms.terminals))
    if (terms.terminals.length > 0) {
      const savedTerm = savePreferredTerminal(store, { terminalId: terms.terminals[0].id })
      assert.equal(savedTerm.ok, true)
      assert.equal(savedTerm.preferred, terms.terminals[0].id)
    }
    assert.throws(() => savePreferredTerminal(store, { terminalId: 'invalid-term-id' }), /无效/)

    // 验证新增 4 个 Stage 1 命令在 Rust lib.rs 与 Node index.js 中均有对等注册，且 serve.js/dev-api.js 支持 Bearer 与 Origin 回显
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
    const libRs = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'lib.rs'), 'utf8')
    const switchIdx = fs.readFileSync(path.join(root, 'scripts', 'switch', 'index.js'), 'utf8')
    for (const cmd of ['switch_save_preferred_terminal', 'switch_get_common_config', 'switch_save_common_config', 'switch_test_webdav']) {
      assert.ok(libRs.includes(`switch::${cmd}`), `lib.rs 缺少命令 ${cmd}`)
      assert.ok(switchIdx.includes(`async ${cmd}(`), `scripts/switch/index.js 缺少命令 ${cmd}`)
    }
    const linuxDeploy = fs.readFileSync(path.join(root, 'scripts', 'linux-deploy.sh'), 'utf8')
    assert.match(linuxDeploy, /PANEL_NODE_MIN_VERSION="22\.13\.0"/)

    const apps = detectAllApps(store, { homeDir: home, openclawDir, detectBinaries: false })
    assert.equal(apps.length, 32)
    for (const id of ['oh-my-pi', 'zcode', 'step-code', 'xintian-claw']) {
      assert.ok(apps.some(a => a.id === id), `应用目录缺少 ${id}`)
    }
    const plan = planAppApply(store, { appId: 'zcode', routeMode: 'aggregate' }, { homeDir: home, openclawDir, activeRouterPort: 18799 })
    assert.equal(plan.routeMode, 'aggregate')
    assert.ok(plan.files[0].after.includes('127.0.0.1:18799/app/zcode/v1'))
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
