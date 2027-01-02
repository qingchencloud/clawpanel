/**
 * CLI & MCP 一键集成桥接（Node Web 端）
 * 与 Rust 端 `src-tauri/src/commands/switch/cli_bridge.rs` 保持命令与返回格式对齐。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { saveMcpServer } from './mcp.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const CLI_SCRIPT_PATH = path.resolve(HERE, '..', 'clawpanel-cli.mjs')
const DEFAULT_CLI_APPS = ['claude-code', 'codex', 'antigravity']

export function getCliIntegrationStatus(store) {
  const cliExists = fs.existsSync(CLI_SCRIPT_PATH)
  const nodePath = process.execPath || 'node'
  const cliAllowWrites = store.getMetaJson('cli_allow_writes', false) === true
  const existing = store.getMcpServer('clawpanel')
  const registeredApps = Array.isArray(existing?.enabledApps) ? existing.enabledApps : []

  return {
    cliPath: CLI_SCRIPT_PATH,
    cliExists,
    nodeAvailable: Boolean(nodePath),
    nodePath,
    cliAllowWrites,
    registeredMcpId: 'clawpanel',
    mcpRegistered: Boolean(existing),
    registeredApps,
    supportedApps: ['claude-code', 'codex', 'gemini-cli', 'antigravity', 'opencode', 'grok-build', 'zed'],
    cliCommandSnippet: `node "${CLI_SCRIPT_PATH}" status --json`,
    mcpConfigSnippet: JSON.stringify({
      mcpServers: {
        clawpanel: {
          command: 'node',
          args: [CLI_SCRIPT_PATH, 'mcp'],
        },
      },
    }, null, 2),
  }
}

export function installCliIntegration(store, { appIds = null, allowWrites = null, homeDir = os.homedir(), openclawDir = store.openclawDir } = {}) {
  if (typeof allowWrites === 'boolean') {
    store.setMetaJson('cli_allow_writes', allowWrites)
  }
  const existing = store.getMcpServer('clawpanel')
  const nextApps = Array.isArray(appIds) && appIds.length
    ? appIds.map(v => String(v || '').trim()).filter(Boolean)
    : (existing?.enabledApps?.length ? existing.enabledApps : DEFAULT_CLI_APPS)

  const syncRes = saveMcpServer(store, {
    server: {
      id: 'clawpanel',
      name: 'ClawPanel Control MCP',
      transport: 'stdio',
      command: 'node',
      args: [CLI_SCRIPT_PATH, 'mcp'],
      env: {},
      enabledApps: nextApps,
      description: 'ClawPanel 本地 CLI 与控制中心只读/授权写入 MCP 服务',
      tags: ['clawpanel', 'mcp'],
    },
    autoSync: true,
    homeDir,
    openclawDir,
  })

  return {
    ok: true,
    status: getCliIntegrationStatus(store),
    sync: syncRes?.sync || null,
    warnings: syncRes?.warnings || [],
  }
}
