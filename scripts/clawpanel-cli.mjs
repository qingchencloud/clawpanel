#!/usr/bin/env node
/**
 * ClawPanel 零依赖命令行与标准 Stdio MCP 服务端（支持 Content-Length 与 NDJSON 双帧格式）
 *
 * 特性：
 * - 零第三方依赖，仅基于 Node.js 内置模块与 `./switch/*.js`；
 * - 支持 `--openclaw-dir <dir>` 本地隔离模式与 `--node <url> [--token <tok>]` 远程 HTTP 模式；
 * - 全局输出递归脱敏（严禁回传 API Key、Bearer Token、加密密文 `enc:v1:*` 或 `sk-*` 明文）；
 * - MCP 工具写入操作默认关闭，仅当用户显式开启 `meta["cli_allow_writes"] = true` 后放行。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openSwitchStore, sanitizeProviderForRead } from './switch/db.js'
import { detectAllApps, applyAppPlan } from './switch/adapters.js'
import { listInstances, launchInstance, stopInstance } from './switch/instances.js'
import { wslListDistros, wslPlanSync, wslApplySync } from './switch/wsl.js'
import { listAccounts } from './switch/accounts.js'
import { LocalRouter } from './switch/router.js'

const SENSITIVE_KEY_RE = /^(api[_-]?key|token|secret|password|authorization|credentialJson|snapshotJson|payloadJson|accessToken|refreshToken)$/i
const SECRET_VALUE_RE = /^(enc:v1:|sk-[A-Za-z0-9_-]{8,})/

/** 递归脱敏任何即将输出的 CLI JSON 或 MCP 响应，防止敏感凭据外泄 */
export function redactSecrets(input, seen = new WeakSet()) {
  if (input === null || input === undefined) return input
  if (typeof input === 'string') {
    if (input.startsWith('enc:v1:')) return '[REDACTED_VAULT]'
    if (/\bsk-[A-Za-z0-9_-]{8,}/.test(input)) {
      return input.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, m => `${m.slice(0, 5)}***`)
    }
    return input
  }
  if (typeof input !== 'object') return input
  if (seen.has(input)) return '[Circular]'
  seen.add(input)
  if (Array.isArray(input)) {
    return input.map(item => redactSecrets(item, seen))
  }
  const out = {}
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEY_RE.test(k) && v !== '' && v !== null && v !== undefined) {
      out[k] = typeof v === 'string' && SECRET_VALUE_RE.test(v) ? '[REDACTED]' : '[REDACTED]'
      continue
    }
    out[k] = redactSecrets(v, seen)
  }
  return out
}

export function buildSkillMarkdown() {
  return `# ClawPanel CLI & MCP Agent Skill

ClawPanel manages 32 AI Coding CLIs, IDEs, local model routing, multi-instance isolated workspaces, WSL2 syncing, and usage analytics.

## CLI Quick Reference
- \`clawpanel status [--json]\` — Show local router settings, installed tool count, and active instances
- \`clawpanel apps [--json]\` — Inspect all 32 detected tools, versions, live modes, and active providers
- \`clawpanel providers [--json]\` — List configured providers (with secret keys redacted)
- \`clawpanel switch <app> <provider> [--model M] [--mode direct|router|aggregate]\` — Bind & atomically apply config (with SHA-256 snapshot)
- \`clawpanel instances [list|launch <id>|stop <id>]\` — Manage isolated profile workspaces
- \`clawpanel usage [--days 14] [--source auto|sessions|router]\` — Query offline usage rollups & heatmap stats
- \`clawpanel accounts [--json]\` — List official account slots (read-only masked summary)
- \`clawpanel router [status|start|stop]\` — Query or start the local multi-protocol proxy
- \`clawpanel wsl [list|plan|apply] [--distro Ubuntu]\` — Inspect or sync Windows configs to WSL2
- \`clawpanel mcp\` — Start the stdio JSON-RPC 2.0 MCP server (Content-Length & NDJSON framing)

## MCP Tools (9 total)
Read-only tools (6):
- \`clawpanel_list_apps\`
- \`clawpanel_list_providers\`
- \`clawpanel_get_usage\`
- \`clawpanel_list_instances\`
- \`clawpanel_list_accounts\`
- \`clawpanel_router_status\`

Mutating tools (3 — requires \`cli_allow_writes = true\` in Settings -> Labs -> CLI & MCP):
- \`clawpanel_switch_app\`
- \`clawpanel_launch_instance\`
- \`clawpanel_wsl_sync\`
`
}

export const MCP_TOOLS = [
  {
    name: 'clawpanel_list_apps',
    description: '列出本机纳管的 AI CLI / IDE 工具状态、配置模式与多开能力',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'clawpanel_list_providers',
    description: '列出已配置的模型线路（密钥已强制脱敏）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'clawpanel_get_usage',
    description: '查询本机多工具离线用量汇总或本地路由网关消费报表',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '统计天数（默认 14）' },
        source: { type: 'string', enum: ['auto', 'sessions', 'router'] },
        appId: { type: 'string', description: '按应用 ID 过滤（可选）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clawpanel_list_instances',
    description: '列出声明式多开隔离工作区实例与当前运行态 PID',
    inputSchema: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: '按应用 ID 过滤（可选）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clawpanel_list_accounts',
    description: '列出官方多账号槽位及缓存额度（Token 已脱敏）',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务标识（claude / codex / gemini / qoder / zcode 等）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clawpanel_router_status',
    description: '读取本地四协议路由网关设置与默认端口状态',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'clawpanel_switch_app',
    description: '【写入操作】切换指定 AI 工具绑定的模型线路并生成 SHA-256 快照（需开启 cli_allow_writes）',
    inputSchema: {
      type: 'object',
      required: ['appId', 'providerId'],
      properties: {
        appId: { type: 'string' },
        providerId: { type: 'string' },
        modelId: { type: 'string' },
        routeMode: { type: 'string', enum: ['direct', 'router', 'aggregate'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clawpanel_launch_instance',
    description: '【写入操作】在隔离配置目录中启动指定多开实例（需开启 cli_allow_writes）',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'clawpanel_wsl_sync',
    description: '【写入操作】规划或执行 Windows 配置同步到指定 WSL2 发行版（需开启 cli_allow_writes）',
    inputSchema: {
      type: 'object',
      required: ['distro'],
      properties: {
        distro: { type: 'string' },
        appIds: { type: 'array', items: { type: 'string' } },
        apply: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
]

const MUTATING_MCP_TOOLS = new Set([
  'clawpanel_switch_app',
  'clawpanel_launch_instance',
  'clawpanel_wsl_sync',
])

function isWritesAllowed(store) {
  return store.getMetaJson('cli_allow_writes', false) === true
}

export function createMcpToolDispatcher(store) {
  return async function dispatchTool(name, args = {}) {
    if (MUTATING_MCP_TOOLS.has(name) && !isWritesAllowed(store)) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: 'Permission denied: MCP mutating tools are disabled by default. Enable `cli_allow_writes` in ClawPanel Settings -> Labs -> CLI & MCP first.',
        }],
      }
    }

    let payload
    switch (name) {
      case 'clawpanel_list_apps':
        payload = { apps: detectAllApps(store, { detectBinaries: false }) }
        break
      case 'clawpanel_list_providers':
        payload = { providers: store.listProvidersPrivate().map(sanitizeProviderForRead) }
        break
      case 'clawpanel_get_usage':
        payload = store.queryUsageRollup({
          days: Number(args?.days) || 14,
          source: String(args?.source || 'auto'),
          appId: String(args?.appId || ''),
        })
        break
      case 'clawpanel_list_instances':
        payload = listInstances(store, { appId: String(args?.appId || '') })
        break
      case 'clawpanel_list_accounts':
        payload = listAccounts(store, { service: String(args?.service || '') })
        break
      case 'clawpanel_router_status':
        payload = { settings: store.getRouterSettings(), cliAllowWrites: isWritesAllowed(store) }
        break
      case 'clawpanel_switch_app':
        payload = applyAppPlan(store, {
          appId: String(args?.appId || ''),
          providerId: String(args?.providerId || ''),
          modelId: String(args?.modelId || ''),
          routeMode: String(args?.routeMode || 'direct'),
        })
        break
      case 'clawpanel_launch_instance':
        payload = launchInstance(store, { id: String(args?.id || '') })
        break
      case 'clawpanel_wsl_sync':
        payload = args?.apply
          ? wslApplySync(store, { distro: String(args?.distro || ''), appIds: args?.appIds || [] })
          : wslPlanSync(store, { distro: String(args?.distro || ''), appIds: args?.appIds || [] })
        break
      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown MCP tool: ${name}` }],
        }
    }

    const safe = redactSecrets(payload)
    return {
      content: [{ type: 'text', text: JSON.stringify(safe, null, 2) }],
      structuredContent: safe,
    }
  }
}

export function createMcpJsonRpcHandler(store) {
  const dispatchTool = createMcpToolDispatcher(store)
  return async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const id = Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : undefined
    const method = String(msg.method || '')
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null
    }
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: String(params.protocolVersion || '2024-11-05'),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'clawpanel-mcp', version: '1.0.2' },
        },
      }
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
    }
    if (method === 'tools/call') {
      const toolName = String(params.name || '')
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      try {
        const res = await dispatchTool(toolName, toolArgs)
        return { jsonrpc: '2.0', id, result: res }
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: redactSecrets(String(err?.message || err)) }],
          },
        }
      }
    }
    if (id === undefined) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }
  }
}

function formatMcpFrame(payloadObj, framingMode) {
  const json = JSON.stringify(redactSecrets(payloadObj))
  if (framingMode === 'content-length') {
    const bodyBuf = Buffer.from(json, 'utf8')
    return Buffer.concat([
      Buffer.from(`Content-Length: ${bodyBuf.length}\r\n\r\n`, 'ascii'),
      bodyBuf,
    ])
  }
  return Buffer.from(`${json}\n`, 'utf8')
}

export async function runMcpStdioServer(store, { input = process.stdin, output = process.stdout } = {}) {
  const handleRpc = createMcpJsonRpcHandler(store)
  let buf = Buffer.alloc(0)
  let queue = Promise.resolve()

  const processMessage = (msgBuf, framing) => {
    queue = queue.then(async () => {
      let msg
      try {
        msg = JSON.parse(msgBuf.toString('utf8'))
      } catch {
        const errFrame = formatMcpFrame(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          framing
        )
        output.write(errFrame)
        return
      }
      const reply = await handleRpc(msg)
      if (reply) {
        output.write(formatMcpFrame(reply, framing))
      }
    })
  }

  return await new Promise(resolve => {
    const drainBuffer = () => {
      while (buf.length > 0) {
        // 自动探测 Content-Length 或 NDJSON 帧格式
        let pos = 0
        while (pos < buf.length && (buf[pos] === 0x0d || buf[pos] === 0x0a)) pos++
        if (pos > 0) buf = buf.subarray(pos)
        if (!buf.length) break

        const headSlice = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii')
        if (/^content-length\s*:/i.test(headSlice)) {
          const sepCRLF = buf.indexOf('\r\n\r\n')
          const sepLF = buf.indexOf('\n\n')
          const sepIdx = sepCRLF >= 0 ? sepCRLF : sepLF
          const sepLen = sepCRLF >= 0 ? 4 : 2
          if (sepIdx < 0) break
          const headerText = buf.subarray(0, sepIdx).toString('ascii')
          const match = headerText.match(/content-length\s*:\s*(\d+)/i)
          if (!match) {
            buf = buf.subarray(sepIdx + sepLen)
            continue
          }
          const bodyLen = Number(match[1])
          const bodyStart = sepIdx + sepLen
          if (buf.length < bodyStart + bodyLen) break
          const body = buf.subarray(bodyStart, bodyStart + bodyLen)
          buf = buf.subarray(bodyStart + bodyLen)
          processMessage(body, 'content-length')
        } else {
          const nlIdx = buf.indexOf(0x0a)
          if (nlIdx < 0) break
          const line = buf.subarray(0, nlIdx).toString('utf8').trim()
          buf = buf.subarray(nlIdx + 1)
          if (!line) continue
          processMessage(Buffer.from(line, 'utf8'), 'ndjson')
        }
      }
    }

    input.on('data', chunk => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      drainBuffer()
    })
    input.on('end', async () => {
      if (buf.toString('utf8').trim()) {
        processMessage(Buffer.from(buf.toString('utf8').trim(), 'utf8'), 'ndjson')
        buf = Buffer.alloc(0)
      }
      await queue
      resolve()
    })
  })
}

export function parseCliArgs(argv = []) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const tok = String(argv[i] || '')
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      if (eq >= 0) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1)
      } else {
        const key = tok.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !String(next).startsWith('--') && !['json', 'export', 'help', 'apply'].includes(key)) {
          flags[key] = String(next)
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positionals.push(tok)
    }
  }
  return { positionals, flags }
}

async function callRemoteApi(nodeUrl, token, cmd, body = {}) {
  const base = String(nodeUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('--node 地址必须以 http:// 或 https:// 开头')
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  const resp = await fetch(`${base}/__api/${cmd}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const text = await resp.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch {}
  if (!resp.ok) {
    throw new Error(parsed?.error || `HTTP ${resp.status}: ${text.slice(0, 160)}`)
  }
  return parsed?.data ?? parsed
}

export async function runCli(argv = [], { stdout = process.stdout, openclawDirOverride = '' } = {}) {
  const { positionals, flags } = parseCliArgs(argv)
  const cmd = (positionals[0] || 'status').toLowerCase()
  const sub = (positionals[1] || '').toLowerCase()
  const asJson = Boolean(flags.json)
  const nodeUrl = typeof flags.node === 'string' ? flags.node : ''
  const remoteToken = typeof flags.token === 'string' ? flags.token : ''
  const openclawDir = openclawDirOverride
    || (typeof flags['openclaw-dir'] === 'string' ? path.resolve(flags['openclaw-dir']) : '')
    || (process.env.OPENCLAW_DIR ? path.resolve(process.env.OPENCLAW_DIR) : '')
    || path.join(os.homedir(), '.openclaw')

  const printOut = (obj, humanLines) => {
    const safe = redactSecrets(obj)
    if (asJson) {
      stdout.write(`${JSON.stringify(safe, null, 2)}\n`)
    } else if (Array.isArray(humanLines)) {
      stdout.write(`${humanLines.join('\n')}\n`)
    } else {
      stdout.write(`${JSON.stringify(safe, null, 2)}\n`)
    }
    return safe
  }

  if (flags.help || cmd === 'help') {
    const md = buildSkillMarkdown()
    if (asJson) return printOut({ ok: true, help: md })
    stdout.write(`${md}\n`)
    return { ok: true }
  }

  if (cmd === 'skill') {
    const md = buildSkillMarkdown()
    if (asJson) return printOut({ ok: true, markdown: md })
    stdout.write(`${md}\n`)
    return { ok: true, markdown: md }
  }

  if (nodeUrl) {
    let data
    if (cmd === 'status') {
      const [apps, router, inst] = await Promise.all([
        callRemoteApi(nodeUrl, remoteToken, 'switch_apps_status', {}),
        callRemoteApi(nodeUrl, remoteToken, 'switch_router_status', {}),
        callRemoteApi(nodeUrl, remoteToken, 'switch_instances_list', {}),
      ])
      data = { router, installedCount: (apps?.apps || []).filter(a => a.installed).length, instanceCount: (inst?.instances || []).length }
    } else if (cmd === 'apps') {
      data = await callRemoteApi(nodeUrl, remoteToken, 'switch_apps_status', {})
    } else if (cmd === 'providers') {
      data = await callRemoteApi(nodeUrl, remoteToken, 'switch_providers_list', {})
    } else if (cmd === 'switch') {
      data = await callRemoteApi(nodeUrl, remoteToken, 'switch_app_apply', {
        appId: positionals[1] || '',
        providerId: positionals[2] || '',
        modelId: typeof flags.model === 'string' ? flags.model : '',
        routeMode: typeof flags.mode === 'string' ? flags.mode : 'direct',
      })
    } else if (cmd === 'instances') {
      if (sub === 'launch') data = await callRemoteApi(nodeUrl, remoteToken, 'switch_instance_launch', { id: positionals[2] || '' })
      else if (sub === 'stop') data = await callRemoteApi(nodeUrl, remoteToken, 'switch_instance_stop', { id: positionals[2] || '' })
      else data = await callRemoteApi(nodeUrl, remoteToken, 'switch_instances_list', {})
    } else if (cmd === 'usage') {
      data = await callRemoteApi(nodeUrl, remoteToken, 'switch_usage_rollup_query', {
        days: Number(flags.days) || 14,
        source: typeof flags.source === 'string' ? flags.source : 'auto',
      })
    } else if (cmd === 'accounts') {
      data = await callRemoteApi(nodeUrl, remoteToken, 'switch_accounts_list', {})
    } else if (cmd === 'router') {
      if (sub === 'start' || sub === 'stop') {
        data = await callRemoteApi(nodeUrl, remoteToken, 'switch_router_control', { action: sub })
      } else {
        data = await callRemoteApi(nodeUrl, remoteToken, 'switch_router_status', {})
      }
    } else if (cmd === 'wsl') {
      const appIds = typeof flags.apps === 'string' ? flags.apps.split(',').filter(Boolean) : []
      if (sub === 'apply' || flags.apply) {
        data = await callRemoteApi(nodeUrl, remoteToken, 'switch_wsl_apply_sync', { distro: String(flags.distro || positionals[2] || ''), appIds })
      } else if (sub === 'plan') {
        data = await callRemoteApi(nodeUrl, remoteToken, 'switch_wsl_plan_sync', { distro: String(flags.distro || positionals[2] || ''), appIds })
      } else {
        data = await callRemoteApi(nodeUrl, remoteToken, 'switch_wsl_list_distros', {})
      }
    } else {
      throw new Error(`未知远程 CLI 子命令: ${cmd}`)
    }
    return printOut(data)
  }

  const store = await openSwitchStore(openclawDir)
  try {
    if (cmd === 'mcp') {
      await runMcpStdioServer(store)
      return { ok: true }
    }
    if (cmd === 'status') {
      const router = store.getRouterSettings()
      const apps = detectAllApps(store, { detectBinaries: false })
      const providers = store.listProvidersPrivate().map(sanitizeProviderForRead)
      const instances = listInstances(store).instances
      const data = {
        openclawDir,
        router,
        totalApps: apps.length,
        providerCount: providers.length,
        instanceCount: instances.length,
        cliAllowWrites: isWritesAllowed(store),
      }
      return printOut(data, [
        `ClawPanel CLI (openclawDir=${openclawDir})`,
        `Router port: ${router.port} | Providers: ${providers.length} | Catalog Apps: ${apps.length} | Instances: ${instances.length} | MCP Writes: ${data.cliAllowWrites ? 'enabled' : 'disabled'}`,
      ])
    }
    if (cmd === 'apps') {
      const apps = detectAllApps(store, { detectBinaries: Boolean(flags['detect-bins']) })
      return printOut(
        { apps },
        apps.map(a => `${a.id.padEnd(18)} | ${a.kind.padEnd(7)} | ${a.liveMode.padEnd(9)} | ${a.configDir}`)
      )
    }
    if (cmd === 'providers') {
      const providers = store.listProvidersPrivate().map(sanitizeProviderForRead)
      return printOut(
        { providers },
        providers.map(p => `${p.id.padEnd(20)} | ${p.name} | ${p.protocol} | ${p.apiKeyMask || '-'}`)
      )
    }
    if (cmd === 'switch') {
      const appId = positionals[1] || ''
      const providerId = positionals[2] || ''
      if (!appId || !providerId) throw new Error('用法: clawpanel switch <app> <provider> [--model M] [--mode direct|router]')
      const res = applyAppPlan(store, {
        appId,
        providerId,
        modelId: typeof flags.model === 'string' ? flags.model : '',
        routeMode: typeof flags.mode === 'string' ? flags.mode : 'direct',
      })
      return printOut(res, [`已切换 ${appId} -> ${providerId}`])
    }
    if (cmd === 'instances') {
      if (sub === 'launch') {
        const res = launchInstance(store, { id: positionals[2] || '' })
        return printOut(res, [`已启动实例 ${positionals[2]} (PID ${res.pid})`])
      }
      if (sub === 'stop') {
        const res = stopInstance(store, { id: positionals[2] || '' })
        return printOut(res, [`已停止实例 ${positionals[2]}`])
      }
      const res = listInstances(store)
      return printOut(res, res.instances.map(i => `${i.id} | ${i.appId} | ${i.name} | running=${i.running}`))
    }
    if (cmd === 'usage') {
      const res = store.queryUsageRollup({
        days: Number(flags.days) || 14,
        source: typeof flags.source === 'string' ? flags.source : 'auto',
        appId: typeof flags.app === 'string' ? flags.app : '',
      })
      return printOut(res, [
        `Usage (${res.resolvedSource}, ${res.days}d): requests/turns=${res.summary?.requests || 0}, tokens=${res.summary?.totalTokens || 0}, cost=$${res.summary?.totalCostUsd || 0}`,
      ])
    }
    if (cmd === 'accounts') {
      const res = listAccounts(store)
      return printOut(res, res.accounts.map(a => `${a.id} | ${a.service} | ${a.label} | ${a.credentialMask}`))
    }
    if (cmd === 'router') {
      if (sub === 'start') {
        const r = new LocalRouter(store)
        const st = await r.start()
        printOut(st, [`LocalRouter listening at ${st.baseUrl}`])
        await new Promise(res => {
          process.once('SIGINT', () => r.stop().finally(res))
          process.once('SIGTERM', () => r.stop().finally(res))
        })
        return st
      }
      const settings = store.getRouterSettings()
      return printOut({ settings }, [`Router port: ${settings.port}, failoverThreshold: ${settings.failoverThreshold}`])
    }
    if (cmd === 'wsl') {
      const appIds = typeof flags.apps === 'string' ? flags.apps.split(',').filter(Boolean) : []
      if (sub === 'apply' || flags.apply) {
        const res = wslApplySync(store, { distro: String(flags.distro || positionals[2] || ''), appIds })
        return printOut(res)
      }
      if (sub === 'plan') {
        const res = wslPlanSync(store, { distro: String(flags.distro || positionals[2] || ''), appIds })
        return printOut(res)
      }
      return printOut(wslListDistros())
    }
    throw new Error(`未知子命令: ${cmd}（运行 clawpanel --help 查看可用命令）`)
  } finally {
    store.close()
  }
}

const isEntrypoint = (() => {
  try {
    if (!process.argv[1]) return false
    const scriptReal = path.resolve(fs.realpathSync(fileURLToPath(import.meta.url)))
    const argReal = path.resolve(fs.realpathSync(process.argv[1]))
    return scriptReal === argReal
  } catch {
    return false
  }
})()

if (isEntrypoint) {
  runCli(process.argv.slice(2)).catch(err => {
    process.stderr.write(`Error: ${redactSecrets(String(err?.message || err))}\n`)
    process.exit(1)
  })
}
