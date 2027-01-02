/**
 * Milestone 9: 零依赖 CLI、Stdio MCP Server (Content-Length & NDJSON 双帧) 与安全门禁测试
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

import { openSwitchStore, normalizeProviderInput } from '../scripts/switch/db.js'
import { saveAccount } from '../scripts/switch/accounts.js'
import { installCliIntegration, getCliIntegrationStatus } from '../scripts/switch/cli-bridge.js'
import { redactSecrets, MCP_TOOLS } from '../scripts/clawpanel-cli.mjs'

const CLI_PATH = path.resolve('scripts', 'clawpanel-cli.mjs')

function encodeLspFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

function parseLspResponses(buf) {
  const out = []
  let pos = 0
  while (pos < buf.length) {
    const sep = buf.indexOf('\r\n\r\n', pos)
    if (sep < 0) break
    const hdr = buf.subarray(pos, sep).toString('ascii')
    const m = hdr.match(/content-length:\s*(\d+)/i)
    if (!m) break
    const len = Number(m[1])
    const start = sep + 4
    if (buf.length < start + len) break
    out.push(JSON.parse(buf.subarray(start, start + len).toString('utf8')))
    pos = start + len
  }
  return out
}

function runMcpSubprocess(openclawDir, homeDir, inputBuffer) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'mcp', '--openclaw-dir', openclawDir], {
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdoutChunks = []
    const stderrChunks = []
    child.stdout.on('data', c => stdoutChunks.push(c))
    child.stderr.on('data', c => stderrChunks.push(c))
    child.on('error', reject)
    child.on('close', code => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
    child.stdin.write(inputBuffer)
    child.stdin.end()
  })
}

test('CLI: redactSecrets 深度遮罩密钥/enc:v1:/sk-*；status/providers/skill 真实运行且零泄密', async () => {
  const masked = redactSecrets({
    apiKey: 'sk-ant-very-secret-1234',
    token: 'tok-secret',
    nested: { raw: 'enc:v1:abc==', note: 'using sk-proj-9999888877776666 key' },
  })
  assert.equal(masked.apiKey, '[REDACTED]')
  assert.equal(masked.token, '[REDACTED]')
  assert.equal(masked.nested.raw, '[REDACTED_VAULT]')
  assert.equal(masked.nested.note.includes('9999888877776666'), false)

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m9-cli-'))
  const homeDir = path.join(root, 'home')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-cli-1',
      name: 'CLI Test Provider',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-cli-top-secret-88889999',
      models: [{ id: 'gpt-5' }],
      defaultModel: 'gpt-5',
      enabled: true,
    }, null, 10))
    saveAccount(store, { service: 'codex', label: 'CLI Codex', token: 'sk-acc-cli-secret-1234' }, { homeDir })
    store.close()

    const outProviders = execFileSync(process.execPath, [CLI_PATH, 'providers', '--json', '--openclaw-dir', openclawDir], {
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(outProviders.includes('sk-cli-top-secret-88889999'), false, 'CLI 输出绝不可包含明文 apiKey')
    const parsedProv = JSON.parse(outProviders)
    assert.equal(parsedProv.providers.length, 1)
    assert.equal(parsedProv.providers[0].apiKeyMask, 'sk-***9999')

    const outStatus = execFileSync(process.execPath, [CLI_PATH, 'status', '--json', '--openclaw-dir', openclawDir], {
      encoding: 'utf8',
      windowsHide: true,
    })
    const st = JSON.parse(outStatus)
    assert.equal(st.totalApps, 32)
    assert.equal(st.cliAllowWrites, false)

    const outSkill = execFileSync(process.execPath, [CLI_PATH, 'skill', '--export'], {
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.match(outSkill, /ClawPanel CLI & MCP Agent Skill/)
    assert.match(outSkill, /clawpanel_list_apps/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('MCP Stdio Server: 同时支持 Content-Length 与 NDJSON 双帧、9 工具列表及 cli_allow_writes 默认拒绝/授权放行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-m9-mcp-'))
  const homeDir = path.join(root, 'home')
  const openclawDir = path.join(homeDir, '.openclaw')
  fs.mkdirSync(openclawDir, { recursive: true })
  const store = await openSwitchStore(openclawDir)
  try {
    store.upsertProvider(normalizeProviderInput({
      id: 'prov-mcp-1',
      name: 'MCP Switch Target',
      protocol: 'openai-responses',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-mcp-secret-44445555',
      models: [{ id: 'gpt-5' }],
      defaultModel: 'gpt-5',
      enabled: true,
    }, null, 10))
  } finally {
    store.close()
  }

  try {
    // 1. Content-Length 帧：initialize + tools/list + 只读调用 + 写入被默认拒绝
    const lspReq = Buffer.concat([
      encodeLspFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      encodeLspFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      encodeLspFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      encodeLspFrame({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'clawpanel_list_providers', arguments: {} } }),
      encodeLspFrame({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'clawpanel_switch_app', arguments: { appId: 'codex', providerId: 'prov-mcp-1', routeMode: 'direct' } },
      }),
    ])
    const res1 = await runMcpSubprocess(openclawDir, homeDir, lspReq)
    assert.equal(res1.code, 0, res1.stderr)
    assert.equal(res1.stdout.toString('utf8').includes('sk-mcp-secret-44445555'), false)
    const frames1 = parseLspResponses(res1.stdout)
    assert.equal(frames1.length, 4)
    assert.equal(frames1[0].result.serverInfo.name, 'clawpanel-mcp')
    assert.equal(frames1[1].result.tools.length, MCP_TOOLS.length)
    assert.equal(frames1[1].result.tools.length, 9)
    assert.equal(frames1[2].result.structuredContent.providers[0].id, 'prov-mcp-1')
    assert.equal(frames1[3].result.isError, true, 'cli_allow_writes 默认关闭时必须拒绝写入操作')
    assert.match(frames1[3].result.content[0].text, /cli_allow_writes/)

    // 2. 通过 cli-bridge 开启 allowWrites 并注册 MCP 到 claude-code
    const store2 = await openSwitchStore(openclawDir)
    try {
      const bridgeRes = installCliIntegration(store2, {
        appIds: ['claude-code'],
        allowWrites: true,
        homeDir,
        openclawDir,
      })
      assert.equal(bridgeRes.ok, true)
      assert.equal(bridgeRes.status.cliAllowWrites, true)
      assert.equal(bridgeRes.status.mcpRegistered, true)
      const st2 = getCliIntegrationStatus(store2)
      assert.deepEqual(st2.registeredApps, ['claude-code'])
      assert.ok(fs.existsSync(path.join(homeDir, '.claude.json')))
    } finally {
      store2.close()
    }

    // 3. NDJSON 帧：开启写入后，clawpanel_switch_app 正常执行并写出带快照的 codex config.toml
    const ndjsonReq = [
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'clawpanel_router_status', arguments: {} } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'clawpanel_switch_app', arguments: { appId: 'codex', providerId: 'prov-mcp-1', routeMode: 'direct' } },
      }),
    ].join('\n') + '\n'
    const res2 = await runMcpSubprocess(openclawDir, homeDir, Buffer.from(ndjsonReq, 'utf8'))
    assert.equal(res2.code, 0, res2.stderr)
    const lines2 = res2.stdout.toString('utf8').trim().split(/\r?\n/).map(l => JSON.parse(l))
    assert.equal(lines2.length, 2)
    assert.equal(lines2[0].result.structuredContent.cliAllowWrites, true)
    assert.equal(lines2[1].result.isError, undefined)
    assert.ok(fs.existsSync(path.join(homeDir, '.codex', 'config.toml')))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
