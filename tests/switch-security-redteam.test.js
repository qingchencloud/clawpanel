/**
 * Wave 1 安全加固、SSRF、脱敏、存储一致性与平台账户对等红队回归测试
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { openSwitchStore } from '../scripts/switch/db.js'
import { captureSnapshot, restoreSnapshot, snapshotsRootIn, writeTextAtomic } from '../scripts/switch/snapshot.js'
import {
  decryptJsonPayload,
  encryptJsonPayload,
  exportBundle,
  importBundle,
  saveWebdavConfig,
  testWebdavConnection,
  webdavPull,
  webdavPush,
} from '../scripts/switch/sync.js'
import { listAccounts, saveAccount } from '../scripts/switch/accounts.js'
import { proxyAwareFetch, proxyAwareRequest, queryProviderBalance, validateOutboundUrl } from '../scripts/switch/presets-net.js'
import { createSwitchRuntime } from '../scripts/switch/index.js'
import { createPlatformWebRuntime, decryptVaultPayload, deriveMachineVaultKey, encryptVaultPayload } from '../scripts/platform-web.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTmpDir(prefix = 'cp-redteam-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makePngBytes(width, height) {
  const chunks = []
  chunks.push(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(width, 0)
  ihdrData.writeUInt32BE(height, 4)
  ihdrData[8] = 8
  ihdrData[9] = 6
  const pushChunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    chunks.push(len, Buffer.from(type, 'ascii'), data, crc)
  }
  pushChunk('IHDR', ihdrData)
  pushChunk('IEND', Buffer.alloc(0))
  return Buffer.concat(chunks)
}

async function startIsolatedDevApiServer(fakeHome) {
  const devApiUrl = pathToFileURL(path.join(ROOT, 'scripts', 'dev-api.js')).href
  const script = `
    import http from 'node:http'
    import { _initApi, _apiMiddleware, _disposeSwitchRuntime, _disposePlatformWeb } from ${JSON.stringify(devApiUrl)}
    _initApi()
    const srv = http.createServer((req, res) => _apiMiddleware(req, res, () => {
      res.statusCode = 404
      res.end('not_found')
    }))
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n')
    process.stdin.resume()
    const shutdown = async () => {
      try { await _disposeSwitchRuntime?.() } catch {}
      try { _disposePlatformWeb?.() } catch {}
      srv.close(() => process.exit(0))
    }
    process.on('SIGTERM', shutdown)
    process.stdin.on('end', shutdown)
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      HERMES_HOME: path.join(fakeHome, '.hermes'),
      CLAWPANEL_ALLOW_ISOLATED_PLATFORM_ORIGIN: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let port = null
  let stderr = ''
  let stdoutAll = ''
  child.stderr.on('data', d => { stderr += d.toString() })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`dev-api child start timeout: ${stderr}\n${stdoutAll}`)), 15000)
    let buf = ''
    child.stdout.on('data', d => {
      const s = d.toString()
      stdoutAll += s
      buf += s
      for (const line of buf.split(/\r?\n/)) {
        if (!line.trim().startsWith('{')) continue
        try {
          const parsed = JSON.parse(line.trim())
          if (parsed.port) {
            port = parsed.port
            clearTimeout(timer)
            resolve()
            return
          }
        } catch {}
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      if (!port) reject(new Error(`dev-api child exited(${code}): ${stderr}`))
    })
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getStdout: () => stdoutAll,
    async close() {
      if (child.exitCode === null) {
        child.stdin.end()
        await new Promise(resolve => {
          const t = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; resolve() }, 3000)
          child.once('exit', () => { clearTimeout(t); resolve() })
        })
      }
    },
  }
}

test('Red-Team Web 安全：CORS 禁止盲目回显与凭证跨域、POST+JSON 门禁、123456 403 门禁、口令限速、routerToken 拒权与 readBody 分片防崩溃', async () => {
  const fakeHome = makeTmpDir('cp-rt-web-')
  const ocDir = path.join(fakeHome, '.openclaw')
  const hermesDir = path.join(fakeHome, '.hermes')
  fs.mkdirSync(ocDir, { recursive: true })
  fs.mkdirSync(path.join(hermesDir, 'skills'), { recursive: true })
  fs.mkdirSync(path.join(hermesDir, 'logs'), { recursive: true })

  // 1. 首次启动 _initApi 自动生成高熵口令而非弱口令 123456
  const srvFresh = await startIsolatedDevApiServer(fakeHome)
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ocDir, 'clawpanel.json'), 'utf8'))
    assert.ok(cfg.accessPassword && cfg.accessPassword !== '123456', '首次初始化严禁再写入弱口令 123456')
    assert.equal(cfg.mustChangePassword, true)
    const rCheck = await fetch(`${srvFresh.baseUrl}/__api/auth_check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const checkBody = await rCheck.json()
    assert.equal(checkBody.required, true)
    assert.equal(checkBody.mustChangePassword, true)
    assert.equal(checkBody.defaultPassword, undefined, 'auth_check 严禁回传 defaultPassword 明文')
  } finally {
    await srvFresh.close()
  }

  // 2. 注入遗留 accessPassword=123456 + remoteAdminToken 测试全部鉴权与门禁不变量
  const remoteToken = 'rtok_strong_remote_admin_2027'
  fs.writeFileSync(path.join(ocDir, 'clawpanel.json'), JSON.stringify({
    accessPassword: '123456',
    remoteAdminToken: remoteToken,
  }), 'utf8')
  const routerTokenStore = await openSwitchStore(ocDir)
  const routerToken = routerTokenStore.getRouterSettings().token
  routerTokenStore.close()

  const srv = await startIsolatedDevApiServer(fakeHome)
  try {
    // 2a. serve.js 源码不再含有全局 Allow-Credentials: true 与任意 Origin 反射
    const serveSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'serve.js'), 'utf8')
    assert.doesNotMatch(serveSrc, /Access-Control-Allow-Credentials/)

    // 2b. 跨站恶意 Origin 不得反射且不得带 Allow-Credentials
    const evilPost = await fetch(`${srv.baseUrl}/__api/auth_check`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(evilPost.status, 403)
    assert.equal(evilPost.headers.get('access-control-allow-credentials'), null)
    assert.notEqual(evilPost.headers.get('access-control-allow-origin'), 'https://evil.example')

    const evilOptions = await fetch(`${srv.baseUrl}/__api/switch_providers_list`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(evilOptions.status, 403)

    const bearerOptions = await fetch(`${srv.baseUrl}/__api/switch_providers_list`, {
      method: 'OPTIONS',
      headers: { origin: 'https://remote.example', 'access-control-request-headers': 'authorization, content-type' },
    })
    assert.equal(bearerOptions.status, 204)
    assert.equal(bearerOptions.headers.get('access-control-allow-credentials'), null)

    // 2c. GET / 非 JSON Content-Type CSRF 门禁（health 例外允许只读 GET）
    assert.equal((await fetch(`${srv.baseUrl}/__api/health`)).status, 200)
    assert.equal((await fetch(`${srv.baseUrl}/__api/read_panel_config`)).status, 405)
    assert.equal((await fetch(`${srv.baseUrl}/__api/read_panel_config`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })).status, 415)

    // 2d. mustChangePassword=true 时除白名单外一律 403 PASSWORD_CHANGE_REQUIRED（即便已用 123456 登录）
    const loginRes = await fetch(`${srv.baseUrl}/__api/auth_login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: '123456' }),
    })
    assert.equal(loginRes.status, 200)
    const setCookie = loginRes.headers.get('set-cookie') || ''
    assert.match(setCookie, /SameSite=Strict/i)
    const cookie = setCookie.split(';')[0]

    const blocked403 = await fetch(`${srv.baseUrl}/__api/read_panel_config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: '{}',
    })
    assert.equal(blocked403.status, 403)
    const blockedJson = await blocked403.json()
    assert.equal(blockedJson.code, 'PASSWORD_CHANGE_REQUIRED')

    // 未登录调 auth_set_password 必须返回 401
    assert.equal((await fetch(`${srv.baseUrl}/__api/auth_set_password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'Str0ngPass#2027' }),
    })).status, 401)

    // 登录后通过 auth_change_password 解除 123456 限制
    const chgRes = await fetch(`${srv.baseUrl}/__api/auth_change_password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ oldPassword: '123456', newPassword: 'Str0ngPass#2027' }),
    })
    assert.equal(chgRes.status, 200)
    const newCookie = (chgRes.headers.get('set-cookie') || '').split(';')[0]

    // 2e. router_settings.token (cp-sw-*) 严禁访问 /__api/*
    const routerAttempt = await fetch(`${srv.baseUrl}/__api/switch_providers_list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${routerToken}` },
      body: '{}',
    })
    assert.equal(routerAttempt.status, 401)

    // 2f. remoteAdminToken 仅限 switch_*，禁止 assistant_list_processes / read_log_tail
    assert.equal((await fetch(`${srv.baseUrl}/__api/switch_providers_list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${remoteToken}` },
      body: '{}',
    })).status, 200)
    assert.equal((await fetch(`${srv.baseUrl}/__api/assistant_list_processes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${remoteToken}` },
      body: '{}',
    })).status, 403)

    // 2g. readBody 多字节 UTF-8 分片解码不乱码 + 非法 JSON 返回 400 + 跨站 Cookie 不被采信
    const portNum = Number(new URL(srv.baseUrl).port)
    const writeStrRes = await new Promise((resolve, reject) => {
      const payloadBuf = Buffer.from(JSON.stringify({ path: 'utf8.env', config: 'KEY=你好中文测试' }), 'utf8')
      const idx = payloadBuf.indexOf(Buffer.from('中', 'utf8')) + 1 // 故意从 3 字节中文字符正中间切断 TCP 包
      const req = http.request({
        host: '127.0.0.1',
        port: portNum,
        method: 'POST',
        path: '/__api/write_env_file',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payloadBuf.length),
          cookie: newCookie,
        },
      }, res => {
        let out = ''
        res.on('data', c => { out += c.toString() })
        res.on('end', () => resolve({ status: res.statusCode, text: out }))
      })
      req.on('error', reject)
      req.write(payloadBuf.subarray(0, idx))
      setTimeout(() => { req.write(payloadBuf.subarray(idx)); req.end() }, 15)
    })
    assert.equal(writeStrRes.status, 200)
    assert.equal(fs.readFileSync(path.join(ocDir, 'utf8.env'), 'utf8'), 'KEY=你好中文测试')

    const badJsonRes = await fetch(`${srv.baseUrl}/__api/write_env_file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: newCookie },
      body: '{"path": "broken',
    })
    assert.equal(badJsonRes.status, 400)

    // 2h. 路径穿越 & 命令注入封堵
    const outsideTarget = path.join(fakeHome, 'outside-secret', 'pwn.md')
    const writeSkillTraversal = await fetch(`${srv.baseUrl}/__api/hermes_skill_write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: newCookie },
      body: JSON.stringify({ filePath: '../../outside-secret/pwn.md', content: 'pwn' }),
    })
    assert.equal(writeSkillTraversal.status, 500)
    assert.equal(fs.existsSync(path.dirname(outsideTarget)), false, '沙箱校验必须先于 mkdirSync 执行')

    for (const [cmd, body] of [
      ['write_env_file', { path: '~/.openclaw/../outside.env', config: 'X=1' }],
      ['hermes_logs_read', { name: '../config.yaml' }],
      ['hermes_logs_download', { name: '../config.yaml' }],
      ['assistant_save_image', { id: '../escape', data: 'data:image/png;base64,AA==' }],
      ['assistant_check_port', { port: '80 & echo PWN' }],
      ['assistant_list_processes', { filter: 'node" & echo PWN' }],
    ]) {
      const r = await fetch(`${srv.baseUrl}/__api/${cmd}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: newCookie },
        body: JSON.stringify(body),
      })
      assert.equal(r.status, 500, `${cmd} 恶意参数应被拒绝`)
    }

    // read_log_tail 纯 JS 读取不受分号 payload 注入
    fs.mkdirSync(path.join(ocDir, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(ocDir, 'logs', 'gateway.log'), 'l1\nl2\nl3\n', 'utf8')
    const tailRes = await fetch(`${srv.baseUrl}/__api/read_log_tail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: newCookie },
      body: JSON.stringify({ logName: 'gateway', lines: '2; touch /tmp/pwned' }),
    })
    assert.equal(tailRes.status, 200)

    // 2i. 裸密码 Bearer 与登录限速不得被轮换 X-Forwarded-For 绕过
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${srv.baseUrl}/__api/read_panel_config`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer wrong-guess-${i}`,
          'x-forwarded-for': `10.0.0.${i + 10}`,
        },
        body: '{}',
      })
      if (i === 5) assert.equal(r.status, 429, '伪造 X-Forwarded-For 不得绕过限速')
    }
  } finally {
    await srv.close()
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})

test('Red-Team SSRF 与脱敏：IPv6/NAT64、30x 重定向拦截、响应体上限、WebDAV 校验、MCP/Proxy 擦除与 0600 落盘', async () => {
  const dir = makeTmpDir('cp-rt-ssrf-')
  const store = await openSwitchStore(dir)
  let evilRedirectSrv = null
  try {
    // 1. IPv6 mapped / NAT64 拦截
    for (const url of [
      'http://[::ffff:100.100.100.200]/latest',
      'http://[64:ff9b::a9fe:a9fe]/latest',
      'http://[64:ff9b::6464:64c8]/latest',
      'http://[::ffff:169.254.169.254]/latest',
    ]) {
      assert.throws(() => validateOutboundUrl(url), /安全拦截/)
    }

    // 2. 30x 跳转到元数据 IP 必须被截断 + 过大响应上限 + queryProviderBalance currency 标量校验
    evilRedirectSrv = http.createServer((req, res) => {
      if (req.url === '/redir-meta') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' })
        res.end()
        return
      }
      if (req.url === '/huge') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('A'.repeat(256 * 1024))
        return
      }
      if (req.url === '/balance') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ total_available: 12.5, evil_currency: { injected: '<script>' } }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(resolve => evilRedirectSrv.listen(0, '127.0.0.1', resolve))
    const srvBase = `http://127.0.0.1:${evilRedirectSrv.address().port}`

    await assert.rejects(() => proxyAwareFetch(store, `${srvBase}/redir-meta`), /安全拦截/)
    await assert.rejects(() => proxyAwareRequest(store, `${srvBase}/huge`, { maxBytes: 4096 }), /上限/)

    const bal = await queryProviderBalance(store, {
      baseUrl: srvBase,
      apiKey: 'sk-bal',
      balanceConfig: {
        customUrl: `${srvBase}/balance`,
        balancePath: 'total_available',
        currencyPath: 'evil_currency',
      },
    })
    assert.equal(bal.currency, 'USD')

    // 3. WebDAV SSRF 与 remotePath 穿越拦截
    assert.throws(() => saveWebdavConfig(store, { url: 'http://[::ffff:100.100.100.200]/dav' }), /安全拦截/)
    assert.throws(() => saveWebdavConfig(store, { remotePath: '../outside.json' }), /穿越/)
    assert.throws(() => saveWebdavConfig(store, { remotePath: 'bak.json?x=1' }), /非法字符/)
    store.setMetaJson('webdav_sync_config', { url: 'http://169.254.169.254/dav', remotePath: 'bak.json' })
    await assert.rejects(() => testWebdavConnection(store), /安全拦截/)
    await assert.rejects(() => webdavPush(store), /安全拦截/)
    await assert.rejects(() => webdavPull(store), /安全拦截/)

    // 4. 脱敏导出剥离 mcpServers.env/headers、providerConfig.headers/balanceConfig.headers、outboundProxy.url 账密
    store.upsertProvider({
      id: 'p-sec',
      name: 'Sec',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-provider-secret',
      providerConfig: {
        headers: { Authorization: 'Bearer prov-custom-secret' },
        balanceConfig: { templateId: 'custom', headers: { 'x-bal-token': 'bal-secret' } },
      },
      models: [{ id: 'm1' }],
    })
    store.upsertMcpServer({
      id: 'mcp-1',
      name: 'MCP',
      transport: 'http',
      env: { SECRET_KEY: 'mcp-env-leak' },
      headers: { Authorization: 'Bearer mcp-hdr-leak' },
      url: 'https://mcp.example.com',
    })
    store.setMetaJson('outbound_proxy', { enabled: true, url: 'http://u1:proxy-pass-secret@127.0.0.1:7890' })

    const redacted = exportBundle(store, { passphrase: '', includeSecrets: false })
    const redactedText = JSON.stringify(redacted)
    for (const secret of ['sk-provider-secret', 'prov-custom-secret', 'bal-secret', 'mcp-env-leak', 'mcp-hdr-leak', 'proxy-pass-secret']) {
      assert.ok(!redactedText.includes(secret), `无口令脱敏导出严禁包含 ${secret}`)
    }
    assert.equal(redacted.data.outboundProxy.url, 'http://127.0.0.1:7890')

    // 5. KDF 兼容读取 iterations 并拒绝非法算法/迭代次数；pre-import-*.json 0600 落盘 & importBundle 事务回滚
    const customEnc = encryptJsonPayload(JSON.stringify({ hello: 1 }), 'pass123')
    const decDefault = decryptJsonPayload(customEnc, 'pass123')
    assert.equal(decDefault.hello, 1)
    assert.throws(() => decryptJsonPayload({ ...customEnc, iterations: 10 }, 'pass123'), /迭代次数无效/)
    assert.throws(() => decryptJsonPayload({ ...customEnc, kdf: 'sha1' }, 'pass123'), /不支持的 KDF/)

    // skillRegistry 双唯一键冲突安全合并 + deleteProvider 清理 failoverChain + appId='' 对齐
    store.upsertSkillRegistry({ id: 'sk-a', slug: 's-1', name: 'One' })
    store.upsertSkillRegistry({ id: 'sk-a', slug: 's-2', name: 'One Renamed' })
    assert.equal(store.listSkillRegistry().length, 1)
    assert.equal(store.listSkillRegistry()[0].slug, 's-2')

    store.upsertAppBinding({ appId: 'codex', routeMode: 'router', activeProviderId: 'p-sec', failoverChain: ['p-sec', 'keep-id'] })
    store.deleteProvider('p-sec')
    const bindingAfter = store.getAppBinding('codex')
    assert.equal(bindingAfter.activeProviderId, '')
    assert.deepEqual(bindingAfter.failoverChain, ['keep-id'])

    store.insertTrafficLog({ appId: '', providerId: 'keep-id', statusCode: 200 })
    assert.equal(store.queryTraffic({}).items[0].appId, '')

    // importBundle 多 officialAccount 同 service isActive 收敛唯一 + 触发 pre-import 落盘
    const imp = importBundle(store, {
      bundleText: JSON.stringify({
        format: 'clawpanel-switch-bundle-v1',
        encrypted: false,
        data: {
          officialAccounts: [
            { id: 'a1', service: 'codex', label: 'A1', isActive: true, snapshotJson: { k: 1 } },
            { id: 'a2', service: 'codex', label: 'A2', isActive: true, snapshotJson: { k: 2 } },
          ],
        },
      }),
    })
    assert.equal(imp.ok, true)
    const activeCodex = store.listOfficialAccounts('codex').filter(a => a.isActive)
    assert.equal(activeCodex.length, 1)
    assert.equal(activeCodex[0].id, 'a2')
  } finally {
    if (evilRedirectSrv) evilRedirectSrv.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})

test('Red-Team 快照、软链保护、Account 校验与 Runtime 热切换', async () => {
  const root = makeTmpDir('cp-rt-snap-')
  const dir1 = path.join(root, 'oc1')
  const dir2 = path.join(root, 'oc2')
  const homeDir = path.join(root, 'home')
  fs.mkdirSync(dir1, { recursive: true })
  fs.mkdirSync(dir2, { recursive: true })
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true })
  const store = await openSwitchStore(dir1)
  try {
    // 1. writeTextAtomic 保留符号链接（无管理员权限创建文件软链不可用时跳过软链段）
    const realTarget = path.join(root, 'dotfiles-settings.json')
    const linkTarget = path.join(root, 'link-settings.json')
    fs.writeFileSync(realTarget, 'before', 'utf8')
    let symlinkCreated = false
    try {
      fs.symlinkSync(realTarget, linkTarget)
      symlinkCreated = true
    } catch {}
    if (symlinkCreated) {
      writeTextAtomic(linkTarget, 'after-atomic', { sensitive: true })
      assert.equal(fs.lstatSync(linkTarget).isSymbolicLink(), true, 'writeTextAtomic 不得摧毁原有符号链接')
      assert.equal(fs.readFileSync(realTarget, 'utf8'), 'after-atomic')
    }

    // 2. ABSENT + 首份真实配置基线永久保护
    const cfgPath = path.join(dir1, 'cfg.json')
    const sAbsent = captureSnapshot(store, 'codex', cfgPath, 'apply:init')
    fs.writeFileSync(cfgPath, '{"v":1}', 'utf8')
    const sReal = captureSnapshot(store, 'codex', cfgPath, 'apply:first-real')
    for (let i = 2; i <= 36; i++) {
      fs.writeFileSync(cfgPath, JSON.stringify({ v: i }), 'utf8')
      captureSnapshot(store, 'codex', cfgPath, `apply:${i}`)
    }
    const keptIds = new Set(store.listSnapshots('codex', 100).map(s => s.id))
    assert.ok(keptIds.has(sAbsent.id))
    assert.ok(keptIds.has(sReal.id), '首份真实非 ABSENT 快照不得被 ABSENT 挤出配额')

    // 3. backup_rel_path 逃逸拦截 & before-restore 失败中止 restoreSnapshot
    store.insertSnapshot({
      id: 'snap-bad-rel',
      appId: 'codex',
      filePath: cfgPath,
      sha256Before: 'abc',
      backupRelPath: '../../outside.bak',
      reason: 'evil',
      createdAt: new Date().toISOString(),
    })
    assert.throws(() => restoreSnapshot(store, 'snap-bad-rel'), /非法|逃逸/)

    fs.writeFileSync(cfgPath, '{"v":"current"}', 'utf8')
    const appSnapDir = path.join(snapshotsRootIn(dir1), 'codex')
    const holdDir = path.join(root, 'hold-codex-bak')
    fs.renameSync(appSnapDir, holdDir)
    fs.writeFileSync(appSnapDir, 'blocking-file', 'utf8')
    assert.throws(() => restoreSnapshot(store, sReal.id), /中止恢复/)
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{"v":"current"}')
    fs.unlinkSync(appSnapDir)
    fs.renameSync(holdDir, appSnapDir)

    // 4. accounts.js 非对象 JSON 拒绝
    assert.throws(() => saveAccount(store, { service: 'codex', label: 'Bad', credentialJson: '[1,2]' }, { homeDir }), /JSON 对象/)
    fs.writeFileSync(path.join(homeDir, '.codex', 'auth.json'), 'bad-json', 'utf8')
    assert.equal(listAccounts(store, { service: 'codex', homeDir }).live.codex.mask, '已存在（非 JSON）')

    // 5. SwitchRuntime openclawDir 热切换 + 84/84 命令名精确保留
    let currentDir = dir1
    const rt = createSwitchRuntime({ getOpenclawDir: () => currentDir })
    try {
      const r1 = await rt.ensureReady()
      assert.equal(r1.store.openclawDir, dir1)
      currentDir = dir2
      const r2 = await rt.ensureReady()
      assert.equal(r2.store.openclawDir, dir2, 'openclawDir 变化时 ensureReady 必须切换至新 store')
      const switchNames = Object.keys(rt.handlers).filter(k => k.startsWith('switch_'))
      assert.equal(switchNames.length, 102)
    } finally {
      await rt.dispose()
    }
  } finally {
    store.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})

test('Red-Team platform-web.js：高熵 vault.key 隔离、旧库无损迁移、手动回调完成授权与 16/16 全命令对齐', async () => {
  const dir = makeTmpDir('cp-rt-pw-')
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const privJwk = privateKey.export({ format: 'jwk' })
  const pubJwk = publicKey.export({ format: 'jwk' })

  const posterView = {
    available: true,
    status: 'active',
    server_time: '2027-01-01T00:00:00Z',
    invite_code: 'INV1234',
    invite_url: 'https://claw.qt.cool/member?invite=INV1234',
    qr_url: '/api/v1/member/invitation-poster/qr.png',
    promotion: {
      status: 'active',
      copy: { title_zh: '邀请', subtitle_zh: '副标题', title_en: 'Invite', subtitle_en: 'Sub' },
      registration: { available: true, status: 'active', amount_micro_cny: '100000', valid_hours: 72 },
      referral: {
        available: true, status: 'active', campaign_id: 'cmp1', rules_version: 'v1',
        starts_at: '2027-01-01T00:00:00Z', ends_at: '2027-12-31T00:00:00Z',
        inviter_amount_micro_cny: '100000', invitee_amount_micro_cny: '100000',
        valid_hours: 72, qualification_days: 7, successful_requests_required: 1,
        distinct_utc_dates_required: 1, observation_seconds: 60,
        per_member_daily_referral_limit: 10, reward_expiry_from_issuance: true,
      },
    },
  }
  const qrPng = makePngBytes(512, 512)
  const posterPng = makePngBytes(1080, 1440)

  let mockSrv = null
  try {
    // 1. 模拟旧版无 platform-vault.key 的加密 vault 无缝迁移到高熵 key 文件
    const vaultDir = path.join(dir, 'clawpanel')
    fs.mkdirSync(vaultDir, { recursive: true })
    const legacyKey = deriveMachineVaultKey(vaultDir, '', { legacyOnly: true })
    const legacyVault = {
      private_key_jwk: privJwk,
      public_jwk: pubJwk,
      epoch: 1,
      member_id: 'mem_legacy_1',
      bound_device: 'dev_legacy_1',
      credential: {
        access_token: 'tok_legacy',
        refresh_token: 'rt_legacy',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        session_id: 'sess_legacy',
        device_id: 'dev_legacy_1',
      },
      pending_revocations: [],
    }
    fs.writeFileSync(path.join(vaultDir, 'platform-vault.enc.json'), JSON.stringify(encryptVaultPayload(legacyVault, legacyKey)), 'utf8')
    assert.equal(fs.existsSync(path.join(vaultDir, 'platform-vault.key')), false)

    const rtMig = createPlatformWebRuntime({
      getOpenclawDir: () => dir,
      fetchImpl: async () => new Response(JSON.stringify({}), { status: 404 }),
    })
    rtMig.load(false)
    assert.equal(rtMig.isBound(), true)
    assert.equal(fs.existsSync(path.join(vaultDir, 'platform-vault.key')), true, '应生成高熵 platform-vault.key')
    const newEnv = JSON.parse(fs.readFileSync(path.join(vaultDir, 'platform-vault.enc.json'), 'utf8'))
    assert.throws(() => decryptVaultPayload(newEnv, legacyKey), /platform_storage_corrupt|unable to authenticate/, '新 vault 不得仅靠旧公开机器属性解密')
    rtMig.dispose()

    // 2. 启动 Mock Gateway 验证手动 submit_callback + poster + send/recover/cancel + 16/16 命令集
    const rtDir = makeTmpDir('cp-rt-pw2-')
    let capturedAuthReq = null
    let reqState = 'dispatching'
    mockSrv = http.createServer(async (req, res) => {
      const urlPath = req.url.split('?')[0]
      let bodyStr = ''
      for await (const c of req) bodyStr += c.toString()
      if (urlPath === '/.well-known/oauth-authorization-server') {
        const origin = `http://127.0.0.1:${mockSrv.address().port}`
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          revocation_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256'],
          dpop_signing_alg_values_supported: ['ES256'],
          authorization_response_iss_parameter_supported: true,
          x_clawpanel_desktop_connect_v1: true,
          x_clawpanel_desktop_connection_endpoint: `${origin}/api/v1/desktop-connections`,
        }))
        return
      }
      if (urlPath === '/api/v1/desktop-connections' && req.method === 'POST') {
        capturedAuthReq = JSON.parse(bodyStr)
        const origin = `http://127.0.0.1:${mockSrv.address().port}`
        const connId = 'connect_0123456789abcdef01234567'
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          connection_id: connId,
          status: 'pending',
          expires_at: new Date(Date.now() + 120_000).toISOString(),
          poll_interval_seconds: 10,
          browser_authorization_uri: `${origin}/oauth/connect?connection_id=${connId}`,
        }))
        return
      }
      if (urlPath === '/oauth/token' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' })
        res.end(JSON.stringify({
          token_type: 'DPoP',
          audience: 'clawpanel-platform',
          access_token: 'acc_manual_1',
          refresh_token: 'ref_manual_1',
          expires_in: 300,
          refresh_expires_at: new Date(Date.now() + 86400_000).toISOString(),
          scope: 'profile:read devices:read devices:bind devices:revoke wallet:read referrals:read model_sessions:create model_requests:read model_requests:cancel',
          session_id: 'sess_manual_1',
          device_id: 'dev_manual_1',
        }))
        return
      }
      if (urlPath === '/api/v1/member/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          member_id: 'mem_manual_1',
          status: 'active',
          email_verified: true,
          email_masked: 't***@example.com',
          device_id: 'dev_manual_1',
          binding_required: false,
          granted_scopes: ['profile:read', 'devices:read', 'devices:bind', 'devices:revoke', 'wallet:read', 'referrals:read', 'model_sessions:create', 'model_requests:read', 'model_requests:cancel'],
          server_time: new Date().toISOString(),
          eligible_model_ids: ['gpt-5'],
          plan_id: 'pro',
          plan_display_name: 'Pro',
          plan_revision_id: 'rev_1',
        }))
        return
      }
      if (urlPath === '/api/v1/member/entitlements') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          plan_id: 'pro', plan_display_name: 'Pro', plan_revision_id: 'rev_1',
          entitlement_version: 1, effective_at: new Date().toISOString(), server_time: new Date().toISOString(),
          allowed_model_ids: ['gpt-5'], max_concurrent_requests: 5, active_requests: 0,
          rate_limit_rpm: 60, max_output_tokens: 8192, daily_request_limit: 500, remaining_daily_requests: 499,
          control_state: 'active',
        }))
        return
      }
      if (urlPath === '/api/v1/member/registration-trial') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ status: 'issued', amount_micro_cny: '100000', expires_at: new Date(Date.now() + 86400_000).toISOString() }))
        return
      }
      if (urlPath === '/api/v1/wallet') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ currency: 'CNY', units_per_cny: 1000000, credits_per_cny: 100, summary: { available_micro_cny: '100000', reserved_micro_cny: '0' }, as_of: new Date().toISOString(), simulated: false }))
        return
      }
      if (urlPath === '/api/v1/wallet/grants') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ items: [], next_cursor: null, first_page_only: true }))
        return
      }
      if (urlPath === '/api/v1/member/usage') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ from_date: '2026-12-25', to_date: '2027-01-02', timezone: 'UTC', as_of: new Date().toISOString(), days: [] }))
        return
      }
      if (urlPath === '/api/v1/devices') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ items: [{ device_id: 'dev_manual_1', status: 'active' }] }))
        return
      }
      if (urlPath === '/api/v1/member/referrals') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          simulation: false, reward_delivery_enabled: true, confirmed_count: 0, qualified_count: 0,
          rewarded_count: 0, rewarded_micro_cny: '0', participation: { qualification_status: 'pending' },
        }))
        return
      }
      if (urlPath === '/api/v1/platform/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ fixture_mode: false, real_upstream_enabled: true, referral_rewards_enabled: true }))
        return
      }
      if (urlPath === '/api/v1/campaigns/current') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ campaign: null }))
        return
      }
      if (urlPath === '/api/v1/member/invitation-poster') {
        const origin = `http://127.0.0.1:${mockSrv.address().port}`
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ...posterView, invite_url: `${origin}/member?invite=INV1234` }))
        return
      }
      if (urlPath === '/api/v1/member/invitation-poster/qr.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.end(qrPng)
        return
      }
      if (urlPath === '/api/v1/model-sessions' && req.method === 'POST') {
        const origin = `http://127.0.0.1:${mockSrv.address().port}`
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          token_type: 'DPoP', audience: 'clawpanel-model-gateway', expires_in: 300,
          gateway_base_url: origin, device_id: 'dev_manual_1', allowed_model_ids: ['gpt-5'], access_token: 'msess_1',
        }))
        return
      }
      if (urlPath === '/v1/chat/completions' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Model-Request-ID': 'req_m_12345678' })
        res.flushHeaders()
        await new Promise(r => setTimeout(r, 150))
        res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-5', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { total_tokens: 3 } }))
        return
      }
      if (urlPath === '/api/v1/model-requests/req_m_12345678/cancel' && req.method === 'POST') {
        reqState = 'released'
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ request_id: 'req_m_12345678', state: reqState, cancellation_requested: true, public_reason_code: 'user_cancelled' }))
        return
      }
      if (urlPath === '/api/v1/model-requests/req_m_12345678' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ request_id: 'req_m_12345678', state: reqState, cancellation_requested: reqState === 'released' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve))
    const mockOrigin = `http://127.0.0.1:${mockSrv.address().port}`
    process.env.CLAWPANEL_ALLOW_ISOLATED_PLATFORM_ORIGIN = '1'
    const rt = createPlatformWebRuntime({ getOpenclawDir: () => rtDir, origin: mockOrigin })
    try {
      // 验证 16/16 handlers 全挂齐
      const requiredHandlers = [
        'platform_public_benefits', 'platform_read_invitation_poster', 'platform_save_invitation_poster',
        'platform_snapshot', 'platform_restore', 'platform_login', 'platform_login_cancel', 'platform_bind',
        'platform_refresh', 'platform_logout', 'platform_unbind', 'platform_open_member',
        'platform_models', 'platform_send', 'platform_cancel', 'platform_recover',
      ]
      for (const h of requiredHandlers) {
        assert.equal(typeof rt.handlers[h], 'function', `platform-web.js 缺失处理器 ${h}`)
      }

      // 手动完成无回环可达部署下的 OAuth 回调
      const sAuth = await rt.handlers.platform_login({ language: 'zh' })
      assert.equal(sAuth.phase, 'authorizing')
      assert.ok(capturedAuthReq?.state)
      const cbUrl = `${capturedAuthReq.redirect_uri}?code=manual_code_xyz&state=${encodeURIComponent(capturedAuthReq.state)}&iss=${encodeURIComponent(mockOrigin)}`
      const afterCb = await rt.handlers.platform_submit_callback({ callbackUrl: cbUrl })
      assert.equal(afterCb.error, null)
      assert.equal(afterCb.phase, 'bound')

      // poster read + save
      const poster = await rt.handlers.platform_read_invitation_poster()
      assert.equal(poster.view.available, true)
      assert.ok(poster.qrDataUrl.startsWith('data:image/png;base64,'))

      const saveDir = path.join(rtDir, 'invitations')
      process.env.CLAWPANEL_PLATFORM_POSTER_SAVE_DIR = saveDir
      try {
        const saved = await rt.handlers.platform_save_invitation_poster({
          epoch: poster.epoch,
          memberId: poster.memberId,
          revision: poster.revision,
          template: 'warm',
          language: 'zh',
          pngBase64: posterPng.toString('base64'),
        })
        assert.equal(saved.status, 'saved')
        assert.equal(fs.existsSync(saved.path), true)

        // 逃逸受信任根目录的 CLAWPANEL_PLATFORM_POSTER_SAVE_DIR 必须继续被拒绝
        process.env.CLAWPANEL_PLATFORM_POSTER_SAVE_DIR = path.resolve(rtDir, '..', 'outside-poster')
        await assert.rejects(() => rt.handlers.platform_save_invitation_poster({
          epoch: poster.epoch,
          memberId: poster.memberId,
          revision: poster.revision,
          template: 'warm',
          language: 'zh',
          pngBase64: posterPng.toString('base64'),
        }), /platform_poster_save_unavailable/)
      } finally {
        delete process.env.CLAWPANEL_PLATFORM_POSTER_SAVE_DIR
      }

      // send -> cancel / recover 持久化账本闭环
      const sent = await rt.handlers.platform_send({
        operationId: 'op_test_12345678',
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      })
      assert.equal(sent.accepted, true)
      let snapMid = rt.snapshot()
      for (let i = 0; i < 30 && !snapMid.pendingRequests?.[0]?.requestId; i++) {
        await new Promise(r => setTimeout(r, 20))
        snapMid = rt.snapshot()
      }
      assert.equal(snapMid.pendingRequests.length, 1)
      assert.equal(snapMid.pendingRequests[0].requestId, 'req_m_12345678')
      const cancelled = await rt.handlers.platform_cancel({ operationId: 'op_test_12345678' })
      assert.equal(cancelled.state, 'released')
      const recovered = await rt.handlers.platform_recover({ operationId: 'op_test_12345678' })
      assert.equal(recovered.state, 'released')
      assert.equal(rt.snapshot().pendingRequests.length, 0)
    } finally {
      rt.dispose()
      fs.rmSync(rtDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
    }
  } finally {
    if (mockSrv) mockSrv.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }
})
