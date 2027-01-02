/**
 * Switch 核心存储层（Web / Headless 端）
 *
 * 要求 Node.js >= 22.13（推荐 24.x），使用原生内置 `node:sqlite`（零 C++ 编译依赖），
 * 与 Rust 端 `rusqlite` 共享同一份 `openclaw_dir()/clawpanel/switch.db`（WAL 模式 + busy_timeout=5000）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { sealJsonIn, sealSecretIn, unsealJsonIn, unsealSecretIn } from './vault.js'

export const DEFAULT_ROUTER_PORT = 18799
const DB_FILE = 'switch.db'
const LEGACY_CHANNELS_FILE = 'model-channels.json'
const MAX_PROVIDERS = 100
const MAX_SNAPSHOTS_PER_APP = 30
const MAX_TRAFFIC_LOGS = 20000

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  preset_key TEXT NOT NULL DEFAULT '',
  protocol TEXT NOT NULL DEFAULT 'openai-completions',
  base_url TEXT NOT NULL DEFAULT '',
  auth_mode TEXT NOT NULL DEFAULT 'api_key',
  api_key TEXT NOT NULL DEFAULT '',
  api_key_ref_json TEXT NOT NULL DEFAULT '',
  provider_config_json TEXT NOT NULL DEFAULT '{}',
  models_json TEXT NOT NULL DEFAULT '[]',
  default_model TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  credential_version INTEGER NOT NULL DEFAULT 0,
  cost_multiplier REAL NOT NULL DEFAULT 1.0,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS app_bindings (
  app_id TEXT PRIMARY KEY,
  route_mode TEXT NOT NULL DEFAULT 'direct',
  active_provider_id TEXT NOT NULL DEFAULT '',
  active_model_id TEXT NOT NULL DEFAULT '',
  tier_models_json TEXT NOT NULL DEFAULT '{}',
  failover_chain_json TEXT NOT NULL DEFAULT '[]',
  failover_enabled INTEGER NOT NULL DEFAULT 1,
  official_fallback INTEGER NOT NULL DEFAULT 0,
  last_synced_hash TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS router_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  port INTEGER NOT NULL DEFAULT 18799,
  token TEXT NOT NULL DEFAULT '',
  auto_start INTEGER NOT NULL DEFAULT 1,
  failover_threshold INTEGER NOT NULL DEFAULT 3,
  cooldown_secs INTEGER NOT NULL DEFAULT 30,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS config_snapshots (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  sha256_before TEXT NOT NULL,
  backup_rel_path TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_snapshots_app_created ON config_snapshots(app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_snapshots_app_file_created ON config_snapshots(app_id, file_path, created_at DESC);

CREATE TABLE IF NOT EXISTS request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  app_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_name TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  inbound_proto TEXT NOT NULL DEFAULT '',
  upstream_proto TEXT NOT NULL DEFAULT '',
  status_code INTEGER NOT NULL DEFAULT 0,
  ttfb_ms INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
  is_failover INTEGER NOT NULL DEFAULT 0,
  is_official_fallback INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT '',
  error_summary TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_request_logs_created ON request_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_app ON request_logs(app_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sync_state (
  target TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  PRIMARY KEY (target, channel_id)
);

CREATE TABLE IF NOT EXISTS app_preferences (
  app_id TEXT PRIMARY KEY,
  visible INTEGER NOT NULL DEFAULT 1,
  pinned INTEGER NOT NULL DEFAULT 0,
  custom_config_dir TEXT NOT NULL DEFAULT '',
  edition TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 100,
  installed_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'stdio',
  command TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '[]',
  env_json TEXT NOT NULL DEFAULT '{}',
  url TEXT NOT NULL DEFAULT '',
  headers_json TEXT NOT NULL DEFAULT '{}',
  enabled_apps_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS prompt_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  target_apps_json TEXT NOT NULL DEFAULT '[]',
  active_apps_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS skill_registry (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'local',
  source_url TEXT NOT NULL DEFAULT '',
  store_rel_path TEXT NOT NULL DEFAULT '',
  enabled_apps_json TEXT NOT NULL DEFAULT '[]',
  install_mode TEXT NOT NULL DEFAULT 'symlink',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS model_pricing (
  model_pattern TEXT PRIMARY KEY,
  input_per_mtok REAL NOT NULL DEFAULT 1.0,
  output_per_mtok REAL NOT NULL DEFAULT 3.0,
  cache_read_per_mtok REAL NOT NULL DEFAULT 0.1,
  cache_write_per_mtok REAL NOT NULL DEFAULT 1.0,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS official_accounts (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  label TEXT NOT NULL,
  handle TEXT NOT NULL DEFAULT '',
  credential_path TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  is_active INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  plan_tier TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  quota_json TEXT NOT NULL DEFAULT '{}',
  quota_updated_at TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_official_accounts_service ON official_accounts(service, updated_at DESC);

CREATE TABLE IF NOT EXISTS recycle_bin (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  label TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recycle_bin_expires ON recycle_bin(expires_at ASC);

CREATE TABLE IF NOT EXISTS session_usage_files (
  file_path TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS session_usage_daily (
  file_path TEXT NOT NULL,
  day TEXT NOT NULL,
  app_id TEXT NOT NULL,
  model_id TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY (file_path, day, model_id)
);
CREATE INDEX IF NOT EXISTS idx_session_usage_daily_day ON session_usage_daily(day DESC, app_id);

CREATE TABLE IF NOT EXISTS app_instances (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  profile_dir TEXT NOT NULL,
  provider_id TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  route_mode TEXT NOT NULL DEFAULT 'direct',
  extra_args_json TEXT NOT NULL DEFAULT '[]',
  extra_env_json TEXT NOT NULL DEFAULT '{}',
  launch_mode TEXT NOT NULL DEFAULT 'terminal',
  pinned INTEGER NOT NULL DEFAULT 0,
  last_pid INTEGER NOT NULL DEFAULT 0,
  last_started_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_app_instances_app ON app_instances(app_id, pinned DESC, updated_at DESC);
`

let _sqliteModule = undefined
async function loadSqlite() {
  if (_sqliteModule !== undefined) return _sqliteModule
  try {
    _sqliteModule = await import('node:sqlite')
  } catch {
    _sqliteModule = null
  }
  return _sqliteModule
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback
  try {
    const parsed = JSON.parse(raw)
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

export function apiKeyMask(apiKey) {
  const trimmed = String(apiKey || '').trim()
  if (!trimmed) return ''
  const chars = Array.from(trimmed)
  if (chars.length <= 8) return '已保存'
  return `${chars.slice(0, 3).join('')}***${chars.slice(-4).join('')}`
}

export function isKeepSentinel(key) {
  const k = String(key || '').trim()
  return !k || k === '__KEEP__' || k === '••••••••' || k === '********'
}

export function normalizeProtocol(raw) {
  const value = String(raw || '').trim().toLowerCase()
  if (!value) return 'openai-completions'
  const aliases = {
    'openai-codex-responses': 'openai-chatgpt-responses',
    'google-gemini': 'google-generative-ai',
    gemini: 'google-generative-ai',
    google: 'google-generative-ai',
    anthropic: 'anthropic-messages',
    openai: 'openai-completions',
    'openai-chat': 'openai-completions',
  }
  return aliases[value] || value
}

function normalizeModelEntry(entry) {
  if (typeof entry === 'string') {
    const id = entry.trim()
    return id ? { id } : null
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const id = String(entry.id || '').trim()
  if (!id) return null
  const out = { ...entry, id }
  const name = String(entry.name || '').trim()
  if (name) out.name = name
  else delete out.name
  for (const key of ['contextWindow', 'contextTokens', 'maxTokens']) {
    const n = Number(entry[key])
    if (Number.isInteger(n) && n > 0) out[key] = n
    else delete out[key]
  }
  if (typeof entry.api === 'string') out.api = normalizeProtocol(entry.api)
  return out
}

function normalizeApiKeyRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
  if (!String(ref.source || '').trim() || !String(ref.id || '').trim()) return null
  return { ...ref }
}

export function normalizeProviderInput(entry, current = null, defaultPriority = 100) {
  const id = String(entry?.id || '').trim() || `ch-${crypto.randomBytes(6).toString('hex')}`
  const name = String(entry?.name || '').trim()
  if (!name) throw new Error('渠道名称不能为空')
  const baseUrl = String(entry?.baseUrl || '').trim().replace(/\/+$/, '')
  if (baseUrl && !baseUrl.startsWith('https://') && !baseUrl.startsWith('http://')) {
    throw new Error('接口地址必须以 http:// 或 https:// 开头')
  }
  const protocol = normalizeProtocol(entry?.protocol ?? entry?.apiType)
  const incomingKey = String(entry?.apiKey || '').trim()
  const keepKey = isKeepSentinel(incomingKey)
  const currentKey = current?.apiKey || ''
  const apiKey = keepKey ? currentKey : incomingKey
  const incomingRef = normalizeApiKeyRef(entry?.apiKeyRef)
  const currentRef = normalizeApiKeyRef(current?.apiKeyRef)
  const apiKeyRef = keepKey ? (incomingRef || currentRef) : null

  const currentVersion = Number.isInteger(current?.credentialVersion)
    ? current.credentialVersion
    : (currentKey ? 1 : 0)
  const storedVersion = Number.isInteger(entry?.credentialVersion) ? entry.credentialVersion : 0
  const refChanged = JSON.stringify(apiKeyRef) !== JSON.stringify(currentRef)
  const credentialVersion = current
    ? ((!keepKey && apiKey !== currentKey) || refChanged ? currentVersion + 1 : currentVersion)
    : Math.max(storedVersion, apiKey || apiKeyRef ? 1 : 0)

  const seen = new Set()
  const models = []
  for (const item of Array.isArray(entry?.models) ? entry.models : []) {
    const m = normalizeModelEntry(item)
    if (m && !seen.has(m.id)) {
      seen.add(m.id)
      models.push(m)
    }
  }
  const dm = String(entry?.defaultModel || '').trim()
  const defaultModel = dm && models.some(m => m.id === dm) ? dm : (models[0]?.id || '')

  const providerConfig = entry?.providerConfig && typeof entry.providerConfig === 'object' && !Array.isArray(entry.providerConfig)
    ? { ...entry.providerConfig }
    : {}
  for (const k of ['baseUrl', 'api', 'apiKey', 'models']) delete providerConfig[k]

  const authMode = apiKeyRef ? 'secret_ref' : (String(entry?.authMode || '').trim() || 'api_key')
  // 注意：不可将 priority: null / "" / boolean 误转为 0（Number(null) === 0）
  const rawPriority = entry?.priority
  const hasExplicitPriority = rawPriority !== null
    && rawPriority !== undefined
    && typeof rawPriority !== 'boolean'
    && String(rawPriority).trim() !== ''
  const parsedPriority = hasExplicitPriority ? Number(rawPriority) : NaN
  const priority = Number.isInteger(parsedPriority)
    ? parsedPriority
    : (current?.priority ?? defaultPriority)
  const rawMult = entry?.costMultiplier
  const hasExplicitMult = rawMult !== null
    && rawMult !== undefined
    && typeof rawMult !== 'boolean'
    && String(rawMult).trim() !== ''
  const parsedMult = hasExplicitMult ? Number(rawMult) : NaN
  const costMultiplier = (Number.isFinite(parsedMult) && parsedMult >= 0 && parsedMult <= 1000)
    ? parsedMult
    : (Number.isFinite(Number(current?.costMultiplier)) ? Number(current.costMultiplier) : 1.0)
  const enabled = typeof entry?.enabled === 'boolean' ? entry.enabled : (current?.enabled ?? true)
  const updatedAt = String(entry?.updatedAt || '').trim() || new Date().toISOString()

  return {
    id,
    name,
    presetKey: String(entry?.presetKey || '').trim(),
    protocol,
    baseUrl,
    authMode,
    apiKey,
    apiKeyRef,
    providerConfig,
    models,
    defaultModel,
    priority,
    enabled,
    credentialVersion,
    costMultiplier,
    updatedAt,
  }
}

export function sanitizeProviderForRead(p) {
  const hasRef = Boolean(p.apiKeyRef)
  const keySaved = Boolean((p.apiKey || '').trim()) || hasRef
  const out = {
    id: p.id,
    name: p.name,
    presetKey: p.presetKey,
    protocol: p.protocol,
    apiType: p.protocol,
    baseUrl: p.baseUrl,
    authMode: p.authMode,
    apiKey: '',
    apiKeySaved: keySaved,
    apiKeyMask: hasRef ? 'SecretRef' : apiKeyMask(p.apiKey),
    credentialVersion: p.credentialVersion,
    costMultiplier: Number.isFinite(Number(p.costMultiplier)) ? Number(p.costMultiplier) : 1.0,
    providerConfig: p.providerConfig || {},
    models: p.models || [],
    defaultModel: p.defaultModel || '',
    priority: p.priority ?? 100,
    enabled: p.enabled !== false,
    updatedAt: p.updatedAt || '',
  }
  if (hasRef) out.apiKeyRef = p.apiKeyRef
  return out
}

export class SwitchStore {
  constructor(openclawDir, sqliteMod) {
    this.openclawDir = openclawDir
    this.dir = path.join(openclawDir, 'clawpanel')
    fs.mkdirSync(this.dir, { recursive: true })
    this.dbPath = path.join(this.dir, DB_FILE)
    this.db = new sqliteMod.DatabaseSync(this.dbPath)
    if (process.platform !== 'win32') {
      try { fs.chmodSync(this.dbPath, 0o600) } catch {}
    }
    this.db.exec(SCHEMA_SQL)
    this._ensureSchemaMigrations()
    this._ensureRouterSettings()
    this._migrateLegacyIfNeeded()
  }

  _tableHasColumn(table, column) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all()
    return cols.some(c => c.name === column)
  }

  /** 幂等补齐新增列（兼容已存在的旧版 switch.db） */
  _ensureSchemaMigrations() {
    if (!this._tableHasColumn('providers', 'cost_multiplier')) {
      this.db.exec('ALTER TABLE providers ADD COLUMN cost_multiplier REAL NOT NULL DEFAULT 1.0')
    }
    if (!this._tableHasColumn('request_logs', 'cache_read_tokens')) {
      this.db.exec('ALTER TABLE request_logs ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0')
    }
    if (!this._tableHasColumn('request_logs', 'cache_write_tokens')) {
      this.db.exec('ALTER TABLE request_logs ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0')
    }
    if (!this._tableHasColumn('app_preferences', 'installed_at')) {
      this.db.exec("ALTER TABLE app_preferences ADD COLUMN installed_at TEXT NOT NULL DEFAULT ''")
    }
    if (!this._tableHasColumn('official_accounts', 'plan_tier')) {
      this.db.exec("ALTER TABLE official_accounts ADD COLUMN plan_tier TEXT NOT NULL DEFAULT ''")
    }
    if (!this._tableHasColumn('official_accounts', 'tags_json')) {
      this.db.exec("ALTER TABLE official_accounts ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'")
    }
    if (!this._tableHasColumn('official_accounts', 'quota_json')) {
      this.db.exec("ALTER TABLE official_accounts ADD COLUMN quota_json TEXT NOT NULL DEFAULT '{}'")
    }
    if (!this._tableHasColumn('official_accounts', 'quota_updated_at')) {
      this.db.exec("ALTER TABLE official_accounts ADD COLUMN quota_updated_at TEXT NOT NULL DEFAULT ''")
    }
    if (!this._tableHasColumn('official_accounts', 'pinned')) {
      this.db.exec('ALTER TABLE official_accounts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
    }
  }

  close() {
    try { this.db.close() } catch {}
  }

  _ensureRouterSettings() {
    const row = this.db.prepare('SELECT id FROM router_settings WHERE id = 1').get()
    if (!row) {
      const token = `cp-sw-${crypto.randomBytes(16).toString('hex')}`
      this.db.prepare(
        `INSERT INTO router_settings (id, port, token, auto_start, failover_threshold, cooldown_secs, updated_at)
         VALUES (1, ?, ?, 1, 3, 30, ?)`
      ).run(DEFAULT_ROUTER_PORT, token, new Date().toISOString())
    }
  }

  _migrateLegacyIfNeeded() {
    const flag = this.db.prepare("SELECT value FROM meta WHERE key = 'migrated_model_channels'").get()
    if (flag?.value === '1') return
    const legacyPath = path.join(this.dir, LEGACY_CHANNELS_FILE)
    if (fs.existsSync(legacyPath)) {
      try {
        const raw = fs.readFileSync(legacyPath, 'utf8').replace(/^\uFEFF/, '')
        const doc = JSON.parse(raw)
        const channels = Array.isArray(doc?.channels) ? doc.channels : []
        channels.slice(0, MAX_PROVIDERS).forEach((item, idx) => {
          try {
            const rec = normalizeProviderInput(item, null, (idx + 1) * 10)
            this.upsertProvider(rec)
          } catch {}
        })
        if (doc?.syncState && typeof doc.syncState === 'object') {
          for (const [target, entries] of Object.entries(doc.syncState)) {
            if (!entries || typeof entries !== 'object') continue
            for (const [channelId, state] of Object.entries(entries)) {
              this.db.prepare(
                'INSERT OR REPLACE INTO sync_state (target, channel_id, state_json) VALUES (?, ?, ?)'
              ).run(target, channelId, JSON.stringify(state))
            }
          }
        }
      } catch {}
    }
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_model_channels', '1')").run()
  }

  _rowToProvider(r) {
    const mult = Number(r.cost_multiplier)
    return {
      id: r.id,
      name: r.name,
      presetKey: r.preset_key,
      protocol: r.protocol,
      baseUrl: r.base_url,
      authMode: r.auth_mode,
      apiKey: unsealSecretIn(this.dir, r.api_key),
      apiKeyRef: r.api_key_ref_json ? JSON.parse(r.api_key_ref_json) : null,
      providerConfig: r.provider_config_json ? JSON.parse(r.provider_config_json) : {},
      models: r.models_json ? JSON.parse(r.models_json) : [],
      defaultModel: r.default_model,
      priority: r.priority,
      enabled: Boolean(r.enabled),
      credentialVersion: r.credential_version,
      costMultiplier: (Number.isFinite(mult) && mult >= 0) ? mult : 1.0,
      updatedAt: r.updated_at,
    }
  }

  listProvidersPrivate() {
    const rows = this.db.prepare(
      `SELECT id, name, preset_key, protocol, base_url, auth_mode, api_key,
              api_key_ref_json, provider_config_json, models_json, default_model,
              priority, enabled, credential_version, cost_multiplier, updated_at
       FROM providers ORDER BY priority ASC, updated_at DESC, id ASC`
    ).all()
    return rows.map(r => this._rowToProvider(r))
  }

  getProviderPrivate(id) {
    const row = this.db.prepare(
      `SELECT id, name, preset_key, protocol, base_url, auth_mode, api_key,
              api_key_ref_json, provider_config_json, models_json, default_model,
              priority, enabled, credential_version, cost_multiplier, updated_at
       FROM providers WHERE id = ?`
    ).get(String(id || '').trim())
    return row ? this._rowToProvider(row) : null
  }

  upsertProvider(p) {
    const mult = Number(p.costMultiplier)
    const costMultiplier = (Number.isFinite(mult) && mult >= 0) ? mult : 1.0
    const sealedKey = sealSecretIn(this.dir, p.apiKey || '')
    this.db.prepare(
      `INSERT INTO providers (
        id, name, preset_key, protocol, base_url, auth_mode, api_key,
        api_key_ref_json, provider_config_json, models_json, default_model,
        priority, enabled, credential_version, cost_multiplier, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        preset_key = excluded.preset_key,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        auth_mode = excluded.auth_mode,
        api_key = excluded.api_key,
        api_key_ref_json = excluded.api_key_ref_json,
        provider_config_json = excluded.provider_config_json,
        models_json = excluded.models_json,
        default_model = excluded.default_model,
        priority = excluded.priority,
        enabled = excluded.enabled,
        credential_version = excluded.credential_version,
        cost_multiplier = excluded.cost_multiplier,
        updated_at = excluded.updated_at`
    ).run(
      p.id,
      p.name,
      p.presetKey || '',
      p.protocol || 'openai-completions',
      p.baseUrl || '',
      p.authMode || 'api_key',
      sealedKey,
      p.apiKeyRef ? JSON.stringify(p.apiKeyRef) : '',
      JSON.stringify(p.providerConfig || {}),
      JSON.stringify(p.models || []),
      p.defaultModel || '',
      p.priority ?? 100,
      p.enabled ? 1 : 0,
      p.credentialVersion ?? 0,
      costMultiplier,
      p.updatedAt || new Date().toISOString()
    )
  }

  /** 原子仅更新渠道余额快照元数据（绝不覆盖并发编辑的名称/URL/模型等字段） */
  updateProviderBalanceOnly(id, balanceJson) {
    const trimmed = String(id || '').trim()
    if (!trimmed) return false
    const snapStr = JSON.stringify(balanceJson ?? {})
    const info = this.db.prepare(
      `UPDATE providers
       SET provider_config_json = json_set(
           CASE WHEN json_valid(provider_config_json) AND json_type(provider_config_json) = 'object'
                THEN provider_config_json ELSE '{}' END,
           '$.balanceSnapshot',
           json(?)
       )
       WHERE id = ?`
    ).run(snapStr, trimmed)
    return Number(info.changes || 0) > 0
  }

  runInTransaction(fn) {
    // 使用随机名称 SAVEPOINT，支持顶层与嵌套事务安全组合
    const sp = `sp_${crypto.randomBytes(4).toString('hex')}`
    this.db.exec(`SAVEPOINT ${sp}`)
    try {
      const out = fn()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      return out
    } catch (err) {
      try { this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`) } catch {}
      throw err
    }
  }

  deleteProvider(id) {
    const trimmed = String(id || '').trim()
    return this.runInTransaction(() => {
      const prev = this.getProviderPrivate(trimmed)
      if (prev) {
        this.archiveToRecycleBin('provider', prev.id, prev.name, prev)
      }
      const info = this.db.prepare('DELETE FROM providers WHERE id = ?').run(trimmed)
      this.db.prepare("UPDATE app_bindings SET active_provider_id = '' WHERE active_provider_id = ?").run(trimmed)
      this.db.prepare("UPDATE app_instances SET provider_id = '' WHERE provider_id = ?").run(trimmed)
      const bindings = this.db.prepare('SELECT app_id, failover_chain_json FROM app_bindings').all()
      for (const b of bindings) {
        try {
          const parsed = JSON.parse(b.failover_chain_json || '[]')
          if (!Array.isArray(parsed)) continue
          const filtered = parsed.filter(item => String(item || '').trim() !== trimmed)
          const nextJson = JSON.stringify(filtered)
          if (nextJson !== b.failover_chain_json) {
            this.db.prepare('UPDATE app_bindings SET failover_chain_json = ? WHERE app_id = ?').run(nextJson, b.app_id)
          }
        } catch {}
      }
      return info.changes > 0
    })
  }

  readSyncStateMap() {
    const rows = this.db.prepare('SELECT target, channel_id, state_json FROM sync_state').all()
    const root = {}
    for (const r of rows) {
      if (!root[r.target]) root[r.target] = {}
      try { root[r.target][r.channel_id] = JSON.parse(r.state_json) } catch { root[r.target][r.channel_id] = {} }
    }
    return root
  }

  syncLegacyChannelsDoc(doc, { removableIds = null } = {}) {
    return this.runInTransaction(() => {
      const existing = this.listProvidersPrivate()
      const incoming = Array.isArray(doc?.channels) ? doc.channels : []
      const keep = new Set()
      incoming.slice(0, MAX_PROVIDERS).forEach((item, idx) => {
        const prev = existing.find(p => p.id === String(item?.id || '').trim()) || null
        try {
          const rec = normalizeProviderInput(item, prev, prev?.priority ?? (idx + 1) * 10)
          // 旧版 model_channels 文档不携带 Switch 专属字段（costMultiplier / priority / balanceSnapshot），合并时保留原值
          if (prev) {
            if (item?.priority === undefined) rec.priority = prev.priority
            if (item?.costMultiplier === undefined) rec.costMultiplier = prev.costMultiplier
            if (item?.providerConfig === undefined && prev.providerConfig) {
              rec.providerConfig = { ...prev.providerConfig }
            } else if (prev.providerConfig?.balanceSnapshot !== undefined && rec.providerConfig?.balanceSnapshot === undefined) {
              rec.providerConfig = { ...rec.providerConfig, balanceSnapshot: prev.providerConfig.balanceSnapshot }
            }
          }
          keep.add(rec.id)
          this.upsertProvider(rec)
        } catch {}
      })
      for (const old of existing) {
        if (!keep.has(old.id) && (!removableIds || removableIds.has(old.id))) {
          this.deleteProvider(old.id)
        }
      }
      if (doc?.syncState && typeof doc.syncState === 'object') {
        this.db.prepare('DELETE FROM sync_state').run()
        for (const [target, entries] of Object.entries(doc.syncState)) {
          if (!entries || typeof entries !== 'object') continue
          for (const [channelId, state] of Object.entries(entries)) {
            this.db.prepare(
              'INSERT OR REPLACE INTO sync_state (target, channel_id, state_json) VALUES (?, ?, ?)'
            ).run(target, channelId, JSON.stringify(state))
          }
        }
      }
    })
  }

  getRouterSettings() {
    this._ensureRouterSettings()
    const r = this.db.prepare(
      'SELECT port, token, auto_start, failover_threshold, cooldown_secs, updated_at FROM router_settings WHERE id = 1'
    ).get()
    return {
      port: Math.min(65535, Math.max(1024, Number(r.port) || DEFAULT_ROUTER_PORT)),
      token: r.token,
      autoStart: Boolean(r.auto_start),
      failoverThreshold: Math.min(20, Math.max(1, Number(r.failover_threshold) || 3)),
      cooldownSecs: Math.min(600, Math.max(5, Number(r.cooldown_secs) || 30)),
      updatedAt: r.updated_at,
    }
  }

  saveRouterSettings(s) {
    this._ensureRouterSettings()
    this.db.prepare(
      `UPDATE router_settings
       SET port = ?, token = ?, auto_start = ?, failover_threshold = ?, cooldown_secs = ?, updated_at = ?
       WHERE id = 1`
    ).run(
      s.port,
      s.token,
      s.autoStart ? 1 : 0,
      s.failoverThreshold,
      s.cooldownSecs,
      new Date().toISOString()
    )
  }

  _rowToBinding(r) {
    return {
      appId: r.app_id,
      routeMode: r.route_mode,
      activeProviderId: r.active_provider_id,
      activeModelId: r.active_model_id,
      tierModels: r.tier_models_json ? JSON.parse(r.tier_models_json) : {},
      failoverChain: r.failover_chain_json ? JSON.parse(r.failover_chain_json) : [],
      failoverEnabled: Boolean(r.failover_enabled),
      officialFallback: Boolean(r.official_fallback),
      lastSyncedHash: r.last_synced_hash,
      updatedAt: r.updated_at,
    }
  }

  getAppBinding(appId) {
    const r = this.db.prepare(
      `SELECT app_id, route_mode, active_provider_id, active_model_id, tier_models_json,
              failover_chain_json, failover_enabled, official_fallback, last_synced_hash, updated_at
       FROM app_bindings WHERE app_id = ?`
    ).get(appId)
    return r ? this._rowToBinding(r) : null
  }

  listAppBindings() {
    return this.db.prepare(
      `SELECT app_id, route_mode, active_provider_id, active_model_id, tier_models_json,
              failover_chain_json, failover_enabled, official_fallback, last_synced_hash, updated_at
       FROM app_bindings ORDER BY app_id ASC`
    ).all().map(r => this._rowToBinding(r))
  }

  upsertAppBinding(b) {
    this.db.prepare(
      `INSERT INTO app_bindings (
        app_id, route_mode, active_provider_id, active_model_id, tier_models_json,
        failover_chain_json, failover_enabled, official_fallback, last_synced_hash, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(app_id) DO UPDATE SET
        route_mode = excluded.route_mode,
        active_provider_id = excluded.active_provider_id,
        active_model_id = excluded.active_model_id,
        tier_models_json = excluded.tier_models_json,
        failover_chain_json = excluded.failover_chain_json,
        failover_enabled = excluded.failover_enabled,
        official_fallback = excluded.official_fallback,
        last_synced_hash = excluded.last_synced_hash,
        updated_at = excluded.updated_at`
    ).run(
      b.appId,
      b.routeMode || 'direct',
      b.activeProviderId || '',
      b.activeModelId || '',
      JSON.stringify(b.tierModels || {}),
      JSON.stringify(Array.isArray(b.failoverChain) ? b.failoverChain : []),
      b.failoverEnabled !== false ? 1 : 0,
      b.officialFallback ? 1 : 0,
      b.lastSyncedHash || '',
      b.updatedAt || new Date().toISOString()
    )
  }

  insertSnapshot(snap) {
    this.db.prepare(
      `INSERT INTO config_snapshots (id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at)
       VALUES (?,?,?,?,?,?,?)`
    ).run(snap.id, snap.appId, snap.filePath, snap.sha256Before, snap.backupRelPath, snap.reason || '', snap.createdAt)
  }

  listSnapshots(appId = '', limit = 50) {
    const cap = Math.min(200, Math.max(1, Number(limit) || 50))
    const rows = appId
      ? this.db.prepare(
        `SELECT id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at
         FROM config_snapshots WHERE app_id = ? ORDER BY created_at DESC LIMIT ?`
      ).all(appId, cap)
      : this.db.prepare(
        `SELECT id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at
         FROM config_snapshots ORDER BY created_at DESC LIMIT ?`
      ).all(cap)
    return rows.map(r => ({
      id: r.id,
      appId: r.app_id,
      filePath: r.file_path,
      sha256Before: r.sha256_before,
      backupRelPath: r.backup_rel_path,
      reason: r.reason,
      createdAt: r.created_at,
    }))
  }

  getSnapshot(id) {
    const r = this.db.prepare(
      `SELECT id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at
       FROM config_snapshots WHERE id = ?`
    ).get(String(id || '').trim())
    if (!r) return null
    return {
      id: r.id,
      appId: r.app_id,
      filePath: r.file_path,
      sha256Before: r.sha256_before,
      backupRelPath: r.backup_rel_path,
      reason: r.reason,
      createdAt: r.created_at,
    }
  }

  /** 按 (app_id, 规范化 file_path) 分组裁剪旧快照：永久保留首份 ABSENT 及首份真实非 ABSENT 基线，隔离 before-restore 配额 */
  pruneOldSnapshots(appId) {
    const normalizeSnapPath = raw => {
      const s = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
      return process.platform === 'win32' ? s.toLowerCase() : s
    }
    const allRows = this.db.prepare(
      `SELECT id, file_path, sha256_before, backup_rel_path, reason FROM config_snapshots
       WHERE app_id = ?
       ORDER BY created_at ASC, rowid ASC`
    ).all(appId)

    const groups = new Map()
    for (const r of allRows) {
      const key = normalizeSnapPath(r.file_path)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(r)
    }

    const removed = []
    const maxRestorePerFile = 10

    for (const rows of groups.values()) {
      if (!rows.length) continue
      const protectedIds = new Set()
      // 永久保护首份真实非 ABSENT 快照作为配置基线，避免新建文件场景下首条 ABSENT 挤掉首个有效配置
      const realBaseline = rows.find(r => !String(r.reason || '').startsWith('before-restore:') && r.sha256_before !== 'ABSENT')
      if (realBaseline) protectedIds.add(realBaseline.id)
      const earliestBaseline = rows.find(r => !String(r.reason || '').startsWith('before-restore:')) || rows[0]
      if (earliestBaseline) protectedIds.add(earliestBaseline.id)

      const regularCap = Math.max(0, MAX_SNAPSHOTS_PER_APP - protectedIds.size)
      let regularKept = 0
      let restoreKept = 0
      for (const r of [...rows].reverse()) {
        if (protectedIds.has(r.id)) continue
        if (String(r.reason || '').startsWith('before-restore:')) {
          if (restoreKept < maxRestorePerFile) {
            restoreKept++
            continue
          }
        } else if (regularKept < regularCap) {
          regularKept++
          continue
        }
        this.db.prepare('DELETE FROM config_snapshots WHERE id = ?').run(r.id)
        removed.push(r.backup_rel_path)
      }
    }
    return removed
  }

  insertTrafficLog(entry) {
    const createdAt = entry.createdAt || new Date().toISOString()
    const info = this.db.prepare(
      `INSERT INTO request_logs (
        created_at, app_id, provider_id, provider_name, model_id,
        inbound_proto, upstream_proto, status_code, ttfb_ms, total_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        estimated_cost_usd, is_failover, is_official_fallback, error_code, error_summary
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      createdAt,
      String(entry.appId || '').trim(),
      entry.providerId || '',
      entry.providerName || '',
      entry.modelId || '',
      entry.inboundProto || '',
      entry.upstreamProto || '',
      Number(entry.statusCode) || 0,
      Math.round(Number(entry.ttfbMs) || 0),
      Math.round(Number(entry.totalMs) || 0),
      Math.round(Number(entry.inputTokens) || 0),
      Math.round(Number(entry.outputTokens) || 0),
      Math.round(Number(entry.cacheReadTokens) || 0),
      Math.round(Number(entry.cacheWriteTokens) || 0),
      Number(entry.estimatedCostUsd) || 0,
      entry.isFailover ? 1 : 0,
      entry.isOfficialFallback ? 1 : 0,
      entry.errorCode || '',
      entry.errorSummary || ''
    )
    const rowId = Number(info.lastInsertRowid || 0)
    if (rowId > 0 && rowId % 200 === 0) {
      this.db.prepare(
        'DELETE FROM request_logs WHERE id <= (SELECT COALESCE(MAX(id), 0) - ? FROM request_logs)'
      ).run(MAX_TRAFFIC_LOGS)
    }
    return rowId
  }

  queryTraffic({ appId = '', providerId = '', statusFilter = '', limit = 50, offset = 0 } = {}) {
    const clauses = []
    const binds = []
    if (appId) { clauses.push('app_id = ?'); binds.push(appId) }
    if (providerId) { clauses.push('provider_id = ?'); binds.push(providerId) }
    if (statusFilter === 'error') clauses.push('(status_code >= 400 OR status_code = 0)')
    else if (statusFilter === 'ok') clauses.push('(status_code >= 200 AND status_code < 400)')
    else if (statusFilter === 'failover') clauses.push('is_failover = 1')

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const cap = Math.min(200, Math.max(1, Number(limit) || 50))
    const off = Math.max(0, Number(offset) || 0)
    const rows = this.db.prepare(
      `SELECT id, created_at, app_id, provider_id, provider_name, model_id,
              inbound_proto, upstream_proto, status_code, ttfb_ms, total_ms,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              estimated_cost_usd, is_failover, is_official_fallback, error_code, error_summary
       FROM request_logs ${where}
       ORDER BY id DESC LIMIT ? OFFSET ?`
    ).all(...binds, cap, off)

    const items = rows.map(r => ({
      id: r.id,
      createdAt: r.created_at,
      appId: r.app_id,
      providerId: r.provider_id,
      providerName: r.provider_name,
      modelId: r.model_id,
      inboundProto: r.inbound_proto,
      upstreamProto: r.upstream_proto,
      statusCode: r.status_code,
      ttfbMs: r.ttfb_ms,
      totalMs: r.total_ms,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: Number(r.cache_read_tokens || 0),
      cacheWriteTokens: Number(r.cache_write_tokens || 0),
      estimatedCostUsd: r.estimated_cost_usd,
      isFailover: Boolean(r.is_failover),
      isOfficialFallback: Boolean(r.is_official_fallback),
      errorCode: r.error_code,
      errorSummary: r.error_summary,
    }))
    return { items, today: this.queryTodaySummary() }
  }

  queryTodaySummary(dayPrefix = null) {
    let whereSql
    let params
    if (dayPrefix) {
      whereSql = 'created_at LIKE ?'
      params = [`${dayPrefix}%`]
    } else {
      // 对齐本地时区零点区间 [startLocal, startLocal+1d)，避免 UTC 日期漂移
      const startLocal = new Date()
      startLocal.setHours(0, 0, 0, 0)
      const endLocal = new Date(startLocal.getTime() + 86400_000)
      whereSql = 'created_at >= ? AND created_at < ?'
      params = [startLocal.toISOString(), endLocal.toISOString()]
    }
    const r = this.db.prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0) AS ok_count,
        COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0) AS avg_ttfb,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd,
        COALESCE(SUM(is_failover), 0) AS failovers
       FROM request_logs WHERE ${whereSql}`
    ).get(...params)
    const total = Number(r?.total || 0)
    const okCount = Number(r?.ok_count || 0)
    return {
      requests: total,
      successCount: okCount,
      successRate: total > 0 ? Math.round((okCount / total) * 1000) / 10 : 100.0,
      avgTtfbMs: Math.round(Number(r?.avg_ttfb || 0)),
      inputTokens: Number(r?.input_tokens || 0),
      outputTokens: Number(r?.output_tokens || 0),
      cacheReadTokens: Number(r?.cache_read_tokens || 0),
      cacheWriteTokens: Number(r?.cache_write_tokens || 0),
      estimatedCostUsd: Math.round(Number(r?.cost_usd || 0) * 10000) / 10000,
      failoverCount: Number(r?.failovers || 0),
    }
  }

  listAppPreferences() {
    const rows = this.db.prepare(
      `SELECT app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
       FROM app_preferences ORDER BY sort_order ASC, app_id ASC`
    ).all()
    return rows.map(r => ({
      appId: r.app_id,
      visible: Boolean(r.visible),
      pinned: Boolean(r.pinned),
      customConfigDir: r.custom_config_dir || '',
      edition: r.edition || '',
      sortOrder: Number(r.sort_order ?? 100),
      installedAt: r.installed_at || '',
      updatedAt: r.updated_at || '',
    }))
  }

  getAppPreference(appId) {
    const r = this.db.prepare(
      `SELECT app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
       FROM app_preferences WHERE app_id = ?`
    ).get(String(appId || '').trim())
    if (!r) return null
    return {
      appId: r.app_id,
      visible: Boolean(r.visible),
      pinned: Boolean(r.pinned),
      customConfigDir: r.custom_config_dir || '',
      edition: r.edition || '',
      sortOrder: Number(r.sort_order ?? 100),
      installedAt: r.installed_at || '',
      updatedAt: r.updated_at || '',
    }
  }

  upsertAppPreference(pref) {
    const hasInstalledAt = Object.prototype.hasOwnProperty.call(pref || {}, 'installedAt') && pref.installedAt !== undefined
    const installedAtVal = hasInstalledAt ? String(pref.installedAt || '').trim() : ''
    const sql = hasInstalledAt
      ? `INSERT INTO app_preferences (
          app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(app_id) DO UPDATE SET
          visible = excluded.visible,
          pinned = excluded.pinned,
          custom_config_dir = excluded.custom_config_dir,
          edition = excluded.edition,
          sort_order = excluded.sort_order,
          installed_at = excluded.installed_at,
          updated_at = excluded.updated_at`
      : `INSERT INTO app_preferences (
          app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(app_id) DO UPDATE SET
          visible = excluded.visible,
          pinned = excluded.pinned,
          custom_config_dir = excluded.custom_config_dir,
          edition = excluded.edition,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at`
    this.db.prepare(sql).run(
      String(pref.appId || '').trim(),
      pref.visible !== false ? 1 : 0,
      pref.pinned ? 1 : 0,
      String(pref.customConfigDir || '').trim(),
      String(pref.edition || '').trim(),
      Number.isFinite(Number(pref.sortOrder)) ? Number(pref.sortOrder) : 100,
      installedAtVal,
      pref.updatedAt || new Date().toISOString()
    )
  }

  setAppInstalledAt(appId, installedAt, { defaultVisible = true, defaultSortOrder = 100 } = {}) {
    const id = String(appId || '').trim()
    if (!id) return
    const ts = new Date().toISOString()
    this.db.prepare(
      `INSERT INTO app_preferences (
        app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
       ) VALUES (?, ?, 0, '', '', ?, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET
        installed_at = excluded.installed_at,
        updated_at = excluded.updated_at`
    ).run(
      id,
      defaultVisible !== false ? 1 : 0,
      Number.isFinite(Number(defaultSortOrder)) ? Number(defaultSortOrder) : 100,
      String(installedAt || '').trim(),
      ts
    )
  }

  reorderAppPreferences(orderedAppIds = []) {
    if (!Array.isArray(orderedAppIds) || orderedAppIds.some(id => typeof id !== 'string')) {
      throw new Error('orderedAppIds 必须是字符串数组')
    }
    const seen = new Set()
    const cleanIds = []
    for (const raw of orderedAppIds) {
      const id = raw.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      cleanIds.push(id)
    }
    if (!cleanIds.length) return 0
    const ts = new Date().toISOString()
    const stmt = this.db.prepare(
      `INSERT INTO app_preferences (
        app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
       ) VALUES (?, 1, 0, '', '', ?, '', ?)
       ON CONFLICT(app_id) DO UPDATE SET
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at`
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (let idx = 0; idx < cleanIds.length; idx++) {
        stmt.run(cleanIds[idx], (idx + 1) * 10, ts)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
    return cleanIds.length
  }

  listMcpServers() {
    const rows = this.db.prepare(
      `SELECT id, name, transport, command, args_json, env_json, url, headers_json,
              enabled_apps_json, description, tags_json, updated_at
       FROM mcp_servers ORDER BY name ASC, id ASC`
    ).all()
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      transport: r.transport || 'stdio',
      command: r.command || '',
      args: safeJsonParse(r.args_json, []),
      env: safeJsonParse(r.env_json, {}),
      url: r.url || '',
      headers: safeJsonParse(r.headers_json, {}),
      enabledApps: safeJsonParse(r.enabled_apps_json, []),
      description: r.description || '',
      tags: safeJsonParse(r.tags_json, []),
      updatedAt: r.updated_at || '',
    }))
  }

  getMcpServer(id) {
    const r = this.db.prepare(
      `SELECT id, name, transport, command, args_json, env_json, url, headers_json,
              enabled_apps_json, description, tags_json, updated_at
       FROM mcp_servers WHERE id = ?`
    ).get(String(id || '').trim())
    if (!r) return null
    return {
      id: r.id,
      name: r.name,
      transport: r.transport || 'stdio',
      command: r.command || '',
      args: safeJsonParse(r.args_json, []),
      env: safeJsonParse(r.env_json, {}),
      url: r.url || '',
      headers: safeJsonParse(r.headers_json, {}),
      enabledApps: safeJsonParse(r.enabled_apps_json, []),
      description: r.description || '',
      tags: safeJsonParse(r.tags_json, []),
      updatedAt: r.updated_at || '',
    }
  }

  upsertMcpServer(rec) {
    this.db.prepare(
      `INSERT INTO mcp_servers (
        id, name, transport, command, args_json, env_json, url, headers_json,
        enabled_apps_json, description, tags_json, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        command = excluded.command,
        args_json = excluded.args_json,
        env_json = excluded.env_json,
        url = excluded.url,
        headers_json = excluded.headers_json,
        enabled_apps_json = excluded.enabled_apps_json,
        description = excluded.description,
        tags_json = excluded.tags_json,
        updated_at = excluded.updated_at`
    ).run(
      String(rec.id || '').trim(),
      String(rec.name || '').trim(),
      String(rec.transport || 'stdio').trim(),
      String(rec.command || '').trim(),
      JSON.stringify(Array.isArray(rec.args) ? rec.args.map(String) : []),
      JSON.stringify(rec.env && typeof rec.env === 'object' ? rec.env : {}),
      String(rec.url || '').trim(),
      JSON.stringify(rec.headers && typeof rec.headers === 'object' ? rec.headers : {}),
      JSON.stringify(Array.isArray(rec.enabledApps) ? rec.enabledApps.map(String) : []),
      String(rec.description || '').trim(),
      JSON.stringify(Array.isArray(rec.tags) ? rec.tags.map(String) : []),
      rec.updatedAt || new Date().toISOString()
    )
  }

  deleteMcpServer(id) {
    const info = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(String(id || '').trim())
    return Number(info.changes || 0) > 0
  }

  listPromptPresets() {
    const rows = this.db.prepare(
      `SELECT id, name, description, content, target_apps_json, active_apps_json, updated_at
       FROM prompt_presets ORDER BY updated_at DESC, name ASC`
    ).all()
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      content: r.content || '',
      targetApps: safeJsonParse(r.target_apps_json, []),
      activeApps: safeJsonParse(r.active_apps_json, []),
      updatedAt: r.updated_at || '',
    }))
  }

  getPromptPreset(id) {
    const r = this.db.prepare(
      `SELECT id, name, description, content, target_apps_json, active_apps_json, updated_at
       FROM prompt_presets WHERE id = ?`
    ).get(String(id || '').trim())
    if (!r) return null
    return {
      id: r.id,
      name: r.name,
      description: r.description || '',
      content: r.content || '',
      targetApps: safeJsonParse(r.target_apps_json, []),
      activeApps: safeJsonParse(r.active_apps_json, []),
      updatedAt: r.updated_at || '',
    }
  }

  upsertPromptPreset(rec) {
    this.db.prepare(
      `INSERT INTO prompt_presets (
        id, name, description, content, target_apps_json, active_apps_json, updated_at
       ) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        content = excluded.content,
        target_apps_json = excluded.target_apps_json,
        active_apps_json = excluded.active_apps_json,
        updated_at = excluded.updated_at`
    ).run(
      String(rec.id || '').trim(),
      String(rec.name || '').trim(),
      String(rec.description || '').trim(),
      String(rec.content ?? ''),
      JSON.stringify(Array.isArray(rec.targetApps) ? rec.targetApps.map(String) : []),
      JSON.stringify(Array.isArray(rec.activeApps) ? rec.activeApps.map(String) : []),
      rec.updatedAt || new Date().toISOString()
    )
  }

  deletePromptPreset(id) {
    const info = this.db.prepare('DELETE FROM prompt_presets WHERE id = ?').run(String(id || '').trim())
    return Number(info.changes || 0) > 0
  }

  listSkillRegistry() {
    const rows = this.db.prepare(
      `SELECT id, slug, name, description, source_type, source_url, store_rel_path,
              enabled_apps_json, install_mode, updated_at
       FROM skill_registry ORDER BY name ASC, slug ASC`
    ).all()
    return rows.map(r => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description || '',
      sourceType: r.source_type || 'local',
      sourceUrl: r.source_url || '',
      storeRelPath: r.store_rel_path || '',
      enabledApps: safeJsonParse(r.enabled_apps_json, []),
      installMode: r.install_mode || 'symlink',
      updatedAt: r.updated_at || '',
    }))
  }

  getSkillBySlug(slugOrId) {
    const key = String(slugOrId || '').trim()
    const r = this.db.prepare(
      `SELECT id, slug, name, description, source_type, source_url, store_rel_path,
              enabled_apps_json, install_mode, updated_at
       FROM skill_registry WHERE slug = ? OR id = ?`
    ).get(key, key)
    if (!r) return null
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description || '',
      sourceType: r.source_type || 'local',
      sourceUrl: r.source_url || '',
      storeRelPath: r.store_rel_path || '',
      enabledApps: safeJsonParse(r.enabled_apps_json, []),
      installMode: r.install_mode || 'symlink',
      updatedAt: r.updated_at || '',
    }
  }

  upsertSkillRegistry(rec) {
    const cleanId = String(rec.id || '').trim()
    const cleanSlug = String(rec.slug || '').trim()
    const name = String(rec.name || '').trim()
    const description = String(rec.description || '').trim()
    const sourceType = String(rec.sourceType || 'local').trim()
    const sourceUrl = String(rec.sourceUrl || '').trim()
    const storeRelPath = String(rec.storeRelPath || '').trim()
    const enabledAppsJson = JSON.stringify(Array.isArray(rec.enabledApps) ? rec.enabledApps.map(String) : [])
    const installMode = String(rec.installMode || 'symlink').trim()
    const updatedAt = rec.updatedAt || new Date().toISOString()

    // 事务内先按 id/slug 查找并消解交叉冲突，避免 id PRIMARY KEY 与 slug UNIQUE 双重约束冲突
    this.runInTransaction(() => {
      const byId = this.db.prepare('SELECT id FROM skill_registry WHERE id = ?').get(cleanId)
      const bySlug = this.db.prepare('SELECT id FROM skill_registry WHERE slug = ?').get(cleanSlug)
      if (bySlug && byId && bySlug.id !== cleanId) {
        this.db.prepare('DELETE FROM skill_registry WHERE id = ?').run(bySlug.id)
      }
      if (byId) {
        this.db.prepare(
          `UPDATE skill_registry SET
            slug = ?, name = ?, description = ?, source_type = ?, source_url = ?,
            store_rel_path = ?, enabled_apps_json = ?, install_mode = ?, updated_at = ?
           WHERE id = ?`
        ).run(cleanSlug, name, description, sourceType, sourceUrl, storeRelPath, enabledAppsJson, installMode, updatedAt, cleanId)
      } else if (bySlug) {
        this.db.prepare(
          `UPDATE skill_registry SET
            name = ?, description = ?, source_type = ?, source_url = ?,
            store_rel_path = ?, enabled_apps_json = ?, install_mode = ?, updated_at = ?
           WHERE slug = ?`
        ).run(name, description, sourceType, sourceUrl, storeRelPath, enabledAppsJson, installMode, updatedAt, cleanSlug)
      } else {
        this.db.prepare(
          `INSERT INTO skill_registry (
            id, slug, name, description, source_type, source_url, store_rel_path,
            enabled_apps_json, install_mode, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?)`
        ).run(cleanId, cleanSlug, name, description, sourceType, sourceUrl, storeRelPath, enabledAppsJson, installMode, updatedAt)
      }
    })
  }

  deleteSkillRegistry(slugOrId) {
    const key = String(slugOrId || '').trim()
    const info = this.db.prepare('DELETE FROM skill_registry WHERE slug = ? OR id = ?').run(key, key)
    return Number(info.changes || 0) > 0
  }

  getMetaJson(key) {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key || ''))
    return r ? safeJsonParse(r.value, null) : null
  }

  setMetaJson(key, value) {
    this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(String(key || ''), JSON.stringify(value))
  }

  listModelPricing() {
    return this.db.prepare(
      `SELECT model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, updated_at
       FROM model_pricing ORDER BY model_pattern ASC`
    ).all().map(r => ({
      modelPattern: r.model_pattern,
      inputPerMtok: Number(r.input_per_mtok || 0),
      outputPerMtok: Number(r.output_per_mtok || 0),
      cacheReadPerMtok: Number(r.cache_read_per_mtok || 0),
      cacheWritePerMtok: Number(r.cache_write_per_mtok || 0),
      updatedAt: r.updated_at || '',
    }))
  }

  upsertModelPricing({ modelPattern, inputPerMtok = 1, outputPerMtok = 3, cacheReadPerMtok = 0.1, cacheWritePerMtok = 1 } = {}) {
    const pat = String(modelPattern || '').trim().toLowerCase()
    if (!pat) throw new Error('模型匹配前缀不能为空')
    this.db.prepare(
      `INSERT INTO model_pricing (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, updated_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(model_pattern) DO UPDATE SET
         input_per_mtok = excluded.input_per_mtok,
         output_per_mtok = excluded.output_per_mtok,
         cache_read_per_mtok = excluded.cache_read_per_mtok,
         cache_write_per_mtok = excluded.cache_write_per_mtok,
         updated_at = excluded.updated_at`
    ).run(
      pat,
      Math.max(0, Number(inputPerMtok) || 0),
      Math.max(0, Number(outputPerMtok) || 0),
      Math.max(0, Number(cacheReadPerMtok) || 0),
      Math.max(0, Number(cacheWritePerMtok) || 0),
      new Date().toISOString()
    )
  }

  deleteModelPricing(pattern) {
    const info = this.db.prepare('DELETE FROM model_pricing WHERE model_pattern = ?').run(String(pattern || '').trim().toLowerCase())
    return Number(info.changes || 0) > 0
  }

  queryTrafficAnalytics(days = 14, appId = '') {
    const span = Math.min(3650, Math.max(1, Math.trunc(Number(days)) || 14))
    const cutoff = new Date(Date.now() - (span - 1) * 86400_000).toISOString().slice(0, 10)
    const filterApp = String(appId || '').trim()

    const sRow = this.db.prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0) AS ok_count,
        COALESCE(SUM(CASE WHEN status_code >= 400 OR status_code = 0 THEN 1 ELSE 0 END), 0) AS err_count,
        COALESCE(SUM(is_failover), 0) AS failovers,
        COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0) AS avg_ttfb,
        COALESCE(AVG(CASE WHEN total_ms > 0 THEN total_ms END), 0) AS avg_total,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM request_logs
       WHERE substr(created_at, 1, 10) >= ?
         AND (? = '' OR app_id = ?)`
    ).get(cutoff, filterApp, filterApp)
    const totalReqs = Number(sRow?.total || 0)
    const okCount = Number(sRow?.ok_count || 0)
    const errCount = Number(sRow?.err_count || 0)
    const sumInput = Number(sRow?.input_tokens || 0)
    const sumOutput = Number(sRow?.output_tokens || 0)
    const sumCacheRead = Number(sRow?.cache_read_tokens || 0)
    const sumCacheWrite = Number(sRow?.cache_write_tokens || 0)
    const cacheDenom = sumInput + sumCacheRead
    const cacheHitRate = cacheDenom > 0
      ? Math.round((sumCacheRead / cacheDenom) * 1000) / 10
      : 0
    const summary = {
      requests: totalReqs,
      successCount: okCount,
      errorCount: errCount,
      successRate: totalReqs > 0 ? Math.round((okCount / totalReqs) * 1000) / 10 : 100.0,
      failoverCount: Number(sRow?.failovers || 0),
      avgTtfbMs: Math.round(Number(sRow?.avg_ttfb || 0)),
      avgTotalMs: Math.round(Number(sRow?.avg_total || 0)),
      inputTokens: sumInput,
      outputTokens: sumOutput,
      cacheReadTokens: sumCacheRead,
      cacheWriteTokens: sumCacheWrite,
      cacheHitRate,
      estimatedCostUsd: Math.round(Number(sRow?.cost_usd || 0) * 10000) / 10000,
    }

    const daily = this.db.prepare(
      `SELECT substr(created_at, 1, 10) AS day,
              COUNT(*) AS reqs,
              COALESCE(SUM(CASE WHEN status_code >= 400 OR status_code = 0 THEN 1 ELSE 0 END), 0) AS errs,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM request_logs
       WHERE substr(created_at, 1, 10) >= ?
         AND (? = '' OR app_id = ?)
       GROUP BY day ORDER BY day ASC`
    ).all(cutoff, filterApp, filterApp).map(r => {
      const errCnt = Number(r.errs || 0)
      return {
        day: r.day,
        requests: Number(r.reqs || 0),
        errors: errCnt,
        errorCount: errCnt,
        inputTokens: Number(r.input_tokens || 0),
        outputTokens: Number(r.output_tokens || 0),
        cacheReadTokens: Number(r.cache_read_tokens || 0),
        cacheWriteTokens: Number(r.cache_write_tokens || 0),
        costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
      }
    })

    const byApp = this.db.prepare(
      `SELECT app_id, COUNT(*) AS reqs, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens, COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM request_logs WHERE substr(created_at, 1, 10) >= ?
         AND (? = '' OR app_id = ?)
       GROUP BY app_id ORDER BY cost_usd DESC, reqs DESC LIMIT 12`
    ).all(cutoff, filterApp, filterApp).map(r => ({
      appId: r.app_id,
      requests: Number(r.reqs || 0),
      tokens: Number(r.tokens || 0),
      costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
    }))

    const byProvider = this.db.prepare(
      `SELECT provider_id,
              MAX(provider_name) AS provider_name,
              COUNT(*) AS reqs,
              COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0) AS ok_count,
              COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0) AS avg_ttfb,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM request_logs WHERE substr(created_at, 1, 10) >= ?
         AND (? = '' OR app_id = ?)
       GROUP BY provider_id ORDER BY cost_usd DESC, reqs DESC LIMIT 12`
    ).all(cutoff, filterApp, filterApp).map(r => ({
      providerId: r.provider_id,
      providerName: r.provider_name || r.provider_id,
      requests: Number(r.reqs || 0),
      successCount: Number(r.ok_count || 0),
      avgTtfbMs: Math.round(Number(r.avg_ttfb || 0)),
      inputTokens: Number(r.input_tokens || 0),
      outputTokens: Number(r.output_tokens || 0),
      costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
    }))

    const byModel = this.db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(model_id), ''), 'unknown') AS model_key,
              COUNT(*) AS reqs,
              COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0) AS ok_count,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0) AS avg_ttfb,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM request_logs
       WHERE substr(created_at, 1, 10) >= ?
         AND (? = '' OR app_id = ?)
       GROUP BY model_key
       ORDER BY cost_usd DESC, reqs DESC
       LIMIT 20`
    ).all(cutoff, filterApp, filterApp).map(r => ({
      modelId: r.model_key,
      requests: Number(r.reqs || 0),
      successCount: Number(r.ok_count || 0),
      inputTokens: Number(r.input_tokens || 0),
      outputTokens: Number(r.output_tokens || 0),
      cacheReadTokens: Number(r.cache_read_tokens || 0),
      cacheWriteTokens: Number(r.cache_write_tokens || 0),
      avgTtfbMs: Math.round(Number(r.avg_ttfb || 0)),
      costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
    }))

    const prefs = this.getMetaJson('pricing_prefs') || { currency: 'USD', cnyRate: 7.25 }
    return {
      days: span,
      summary,
      daily,
      byApp,
      byProvider,
      byModel,
      currency: prefs.currency || 'USD',
      cnyRate: Number(prefs.cnyRate) || 7.25,
    }
  }

  _rowToOfficialAccount(r) {
    if (!r) return null
    const tagsParsed = safeJsonParse(r.tags_json, [])
    return {
      id: r.id,
      service: r.service,
      label: r.label,
      handle: r.handle || '',
      credentialPath: r.credential_path || '',
      snapshotJson: unsealJsonIn(this.dir, r.snapshot_json),
      isActive: Boolean(r.is_active),
      notes: r.notes || '',
      planTier: String(r.plan_tier || ''),
      tags: Array.isArray(tagsParsed) ? tagsParsed.map(v => String(v || '').trim()).filter(Boolean) : [],
      quota: safeJsonParse(r.quota_json, {}),
      quotaUpdatedAt: String(r.quota_updated_at || ''),
      pinned: Number(r.pinned || 0) !== 0,
      updatedAt: r.updated_at || '',
    }
  }

  listOfficialAccounts(service = '') {
    const filter = String(service || '').trim()
    const rows = this.db.prepare(
      `SELECT id, service, label, handle, credential_path, snapshot_json, is_active, notes,
              plan_tier, tags_json, quota_json, quota_updated_at, pinned, updated_at
       FROM official_accounts
       WHERE (? = '' OR service = ?)
       ORDER BY pinned DESC, is_active DESC, updated_at DESC`
    ).all(filter, filter)
    return rows.map(r => this._rowToOfficialAccount(r))
  }

  getOfficialAccount(id) {
    const r = this.db.prepare(
      `SELECT id, service, label, handle, credential_path, snapshot_json, is_active, notes,
              plan_tier, tags_json, quota_json, quota_updated_at, pinned, updated_at
       FROM official_accounts WHERE id = ?`
    ).get(String(id || '').trim())
    return this._rowToOfficialAccount(r)
  }

  upsertOfficialAccount(rec) {
    const tags = Array.isArray(rec.tags) ? rec.tags.map(v => String(v || '').trim()).filter(Boolean) : []
    const planTier = String(rec.planTier || '').trim()
    const quotaJson = JSON.stringify(rec.quota && typeof rec.quota === 'object' ? rec.quota : {})
    const quotaUpdatedAt = String(rec.quotaUpdatedAt || '').trim()
    const tagsJson = JSON.stringify(tags)
    const sealedSnapshot = sealJsonIn(this.dir, rec.snapshotJson || {})
    this.db.prepare(
      `INSERT INTO official_accounts (
         id, service, label, handle, credential_path, snapshot_json, is_active, notes,
         plan_tier, tags_json, quota_json, quota_updated_at, pinned, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         service = excluded.service,
         label = excluded.label,
         handle = excluded.handle,
         credential_path = excluded.credential_path,
         snapshot_json = excluded.snapshot_json,
         is_active = excluded.is_active,
         notes = excluded.notes,
         plan_tier = CASE WHEN excluded.plan_tier != '' THEN excluded.plan_tier ELSE official_accounts.plan_tier END,
         tags_json = CASE WHEN excluded.tags_json != '[]' THEN excluded.tags_json ELSE official_accounts.tags_json END,
         quota_json = CASE WHEN excluded.quota_updated_at != '' THEN excluded.quota_json ELSE official_accounts.quota_json END,
         quota_updated_at = CASE WHEN excluded.quota_updated_at != '' THEN excluded.quota_updated_at ELSE official_accounts.quota_updated_at END,
         pinned = excluded.pinned,
         updated_at = excluded.updated_at`
    ).run(
      rec.id,
      rec.service,
      rec.label,
      rec.handle || '',
      rec.credentialPath || '',
      sealedSnapshot,
      rec.isActive ? 1 : 0,
      rec.notes || '',
      planTier,
      tagsJson,
      quotaJson,
      quotaUpdatedAt,
      rec.pinned ? 1 : 0,
      rec.updatedAt || new Date().toISOString()
    )
  }

  updateOfficialAccountMeta(id, { label, planTier, tags, pinned, notes } = {}) {
    const key = String(id || '').trim()
    const rec = this.getOfficialAccount(key)
    if (!rec) return null
    if (typeof label === 'string' && label.trim()) rec.label = label.trim()
    if (typeof planTier === 'string') rec.planTier = planTier.trim()
    if (Array.isArray(tags)) rec.tags = tags.map(v => String(v || '').trim()).filter(Boolean)
    if (typeof pinned === 'boolean') rec.pinned = pinned
    if (typeof notes === 'string') rec.notes = notes.trim()
    rec.updatedAt = new Date().toISOString()
    this.upsertOfficialAccount(rec)
    return this.getOfficialAccount(key)
  }

  updateOfficialAccountQuota(id, quotaObj, quotaUpdatedAt = '') {
    const key = String(id || '').trim()
    const ts = String(quotaUpdatedAt || '').trim() || new Date().toISOString()
    const info = this.db.prepare(
      'UPDATE official_accounts SET quota_json = ?, quota_updated_at = ? WHERE id = ?'
    ).run(JSON.stringify(quotaObj || {}), ts, key)
    return Number(info.changes || 0) > 0
  }

  setActiveOfficialAccount(service, activeId) {
    this.db.prepare(
      `UPDATE official_accounts SET is_active = CASE WHEN id = ? THEN 1 ELSE 0 END, updated_at = ? WHERE service = ?`
    ).run(activeId, new Date().toISOString(), service)
  }

  deleteOfficialAccount(id) {
    const key = String(id || '').trim()
    const prev = this.getOfficialAccount(key)
    if (prev) {
      this.archiveToRecycleBin('official_account', prev.id, prev.label, prev)
    }
    const info = this.db.prepare('DELETE FROM official_accounts WHERE id = ?').run(key)
    return Number(info.changes || 0) > 0
  }

  listSessionUsageFilesMap() {
    const map = new Map()
    const rows = this.db.prepare('SELECT file_path, mtime_ms, file_size FROM session_usage_files').all()
    for (const r of rows) {
      map.set(r.file_path, { mtimeMs: Number(r.mtime_ms || 0), fileSize: Number(r.file_size || 0) })
    }
    return map
  }

  commitSessionUsageBatch(updates = [], removedPaths = []) {
    if (!updates.length && !removedPaths.length) return
    const delDaily = this.db.prepare('DELETE FROM session_usage_daily WHERE file_path = ?')
    const delFile = this.db.prepare('DELETE FROM session_usage_files WHERE file_path = ?')
    const upsertFile = this.db.prepare(
      `INSERT INTO session_usage_files (file_path, app_id, project, session_id, mtime_ms, file_size, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_path) DO UPDATE SET
         app_id = excluded.app_id,
         project = excluded.project,
         session_id = excluded.session_id,
         mtime_ms = excluded.mtime_ms,
         file_size = excluded.file_size,
         updated_at = excluded.updated_at`
    )
    const insertDaily = this.db.prepare(
      `INSERT INTO session_usage_daily (
        file_path, day, app_id, model_id, project, turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated_cost_usd
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const now = new Date().toISOString()
    this.runInTransaction(() => {
      for (const fp of removedPaths) {
        delDaily.run(fp)
        delFile.run(fp)
      }
      for (const item of updates) {
        const meta = item.meta
        const rows = item.rows || []
        delDaily.run(meta.filePath)
        upsertFile.run(
          meta.filePath,
          meta.appId,
          meta.project || '',
          meta.sessionId || '',
          Number(meta.mtimeMs || 0),
          Number(meta.fileSize || 0),
          meta.updatedAt || now
        )
        for (const row of rows) {
          insertDaily.run(
            meta.filePath,
            row.day,
            row.appId,
            row.modelId || '',
            row.project || '',
            Number(row.turns || 0),
            Number(row.inputTokens || 0),
            Number(row.outputTokens || 0),
            Number(row.cacheReadTokens || 0),
            Number(row.cacheWriteTokens || 0),
            Number(row.reasoningTokens || 0),
            Number(row.estimatedCostUsd || 0)
          )
        }
      }
    })
  }

  queryUsageRollup({ days = 14, source = 'auto', appId = '' } = {}) {
    const span = Math.min(3650, Math.max(1, Math.trunc(Number(days)) || 14))
    const cutoff = new Date(Date.now() - (span - 1) * 86400_000).toISOString().slice(0, 10)
    const heatmapCutoff = new Date(Date.now() - 364 * 86400_000).toISOString().slice(0, 10)
    const filterApp = String(appId || '').trim()

    const sessionFiles = Number(this.db.prepare('SELECT COUNT(*) AS c FROM session_usage_files').get()?.c || 0)
    const sessionTurns = Number(this.db.prepare('SELECT COALESCE(SUM(turns), 0) AS c FROM session_usage_daily').get()?.c || 0)
    const routerRequests = Number(this.db.prepare('SELECT COUNT(*) AS c FROM request_logs').get()?.c || 0)

    const src = String(source || 'auto').trim()
    const resolvedSource = (src === 'sessions' || src === 'router')
      ? src
      : (routerRequests > 0 ? 'router' : 'sessions')
    const rollupMeta = { sessionFiles, sessionTurns, routerRequests }

    if (resolvedSource === 'router') {
      const base = this.queryTrafficAnalytics(span, filterApp)
      const heatmap = this.db.prepare(
        `SELECT substr(created_at, 1, 10) AS day,
                COUNT(*) AS reqs,
                COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tot_tok,
                COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
         FROM request_logs
         WHERE substr(created_at, 1, 10) >= ?
           AND (? = '' OR app_id = ?)
         GROUP BY day ORDER BY day ASC`
      ).all(heatmapCutoff, filterApp, filterApp).map(r => ({
        day: r.day,
        turns: Number(r.reqs || 0),
        requests: Number(r.reqs || 0),
        totalTokens: Number(r.tot_tok || 0),
        costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
      }))
      return {
        ...base,
        resolvedSource: 'router',
        heatmap,
        byProject: [],
        rollupMeta,
      }
    }

    const sRow = this.db.prepare(
      `SELECT
        COALESCE(SUM(turns), 0) AS turns,
        COUNT(DISTINCT day) AS active_days,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM session_usage_daily
       WHERE day >= ? AND (? = '' OR app_id = ?)`
    ).get(cutoff, filterApp, filterApp)

    const turns = Number(sRow?.turns || 0)
    const inputTokens = Number(sRow?.input_tokens || 0)
    const outputTokens = Number(sRow?.output_tokens || 0)
    const cacheReadTokens = Number(sRow?.cache_read_tokens || 0)
    const cacheWriteTokens = Number(sRow?.cache_write_tokens || 0)
    const reasoningTokens = Number(sRow?.reasoning_tokens || 0)
    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens
    const cacheDenom = inputTokens + cacheReadTokens
    const summary = {
      requests: turns,
      turns,
      activeDays: Number(sRow?.active_days || 0),
      successCount: turns,
      errorCount: 0,
      successRate: 100.0,
      failoverCount: 0,
      avgTtfbMs: 0,
      avgTotalMs: 0,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      cacheHitRate: cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 1000) / 10 : 0,
      estimatedCostUsd: Math.round(Number(sRow?.cost_usd || 0) * 10000) / 10000,
    }

    const daily = this.db.prepare(
      `SELECT day,
              COALESCE(SUM(turns), 0) AS turns,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM session_usage_daily
       WHERE day >= ? AND (? = '' OR app_id = ?)
       GROUP BY day ORDER BY day ASC`
    ).all(cutoff, filterApp, filterApp).map(r => {
      const t = Number(r.turns || 0)
      return {
        day: r.day,
        requests: t,
        turns: t,
        errors: 0,
        errorCount: 0,
        inputTokens: Number(r.input_tokens || 0),
        outputTokens: Number(r.output_tokens || 0),
        cacheReadTokens: Number(r.cache_read_tokens || 0),
        cacheWriteTokens: Number(r.cache_write_tokens || 0),
        reasoningTokens: Number(r.reasoning_tokens || 0),
        costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
      }
    })

    const heatmap = this.db.prepare(
      `SELECT day,
              COALESCE(SUM(turns), 0) AS turns,
              COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens), 0) AS tot_tok,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM session_usage_daily
       WHERE day >= ? AND (? = '' OR app_id = ?)
       GROUP BY day ORDER BY day ASC`
    ).all(heatmapCutoff, filterApp, filterApp).map(r => ({
      day: r.day,
      turns: Number(r.turns || 0),
      requests: Number(r.turns || 0),
      totalTokens: Number(r.tot_tok || 0),
      costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
    }))

    const byApp = this.db.prepare(
      `SELECT app_id,
              COALESCE(SUM(turns), 0) AS turns,
              COALESCE(SUM(input_tokens + output_tokens + reasoning_tokens), 0) AS tokens,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM session_usage_daily
       WHERE day >= ? AND (? = '' OR app_id = ?)
       GROUP BY app_id
       ORDER BY cost_usd DESC, tokens DESC
       LIMIT 16`
    ).all(cutoff, filterApp, filterApp).map(r => ({
      appId: r.app_id,
      requests: Number(r.turns || 0),
      turns: Number(r.turns || 0),
      tokens: Number(r.tokens || 0),
      costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
    }))

    const byModel = this.db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(model_id), ''), 'unknown') AS model_key,
              COALESCE(SUM(turns), 0) AS turns,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM session_usage_daily
       WHERE day >= ? AND (? = '' OR app_id = ?)
       GROUP BY model_key
       ORDER BY cost_usd DESC, (input_tokens + output_tokens) DESC
       LIMIT 24`
    ).all(cutoff, filterApp, filterApp).map(r => {
      const t = Number(r.turns || 0)
      return {
        modelId: r.model_key,
        requests: t,
        turns: t,
        successCount: t,
        inputTokens: Number(r.input_tokens || 0),
        outputTokens: Number(r.output_tokens || 0),
        cacheReadTokens: Number(r.cache_read_tokens || 0),
        cacheWriteTokens: Number(r.cache_write_tokens || 0),
        reasoningTokens: Number(r.reasoning_tokens || 0),
        avgTtfbMs: 0,
        costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
      }
    })

    const byProject = this.db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(project), ''), 'unknown') AS proj_key,
              COALESCE(SUM(turns), 0) AS turns,
              COALESCE(SUM(input_tokens + output_tokens + reasoning_tokens), 0) AS tokens,
              COALESCE(SUM(estimated_cost_usd), 0.0) AS cost_usd
       FROM session_usage_daily
       WHERE day >= ? AND (? = '' OR app_id = ?)
       GROUP BY proj_key
       ORDER BY cost_usd DESC, tokens DESC
       LIMIT 12`
    ).all(cutoff, filterApp, filterApp).map(r => ({
      project: r.proj_key,
      turns: Number(r.turns || 0),
      requests: Number(r.turns || 0),
      tokens: Number(r.tokens || 0),
      costUsd: Math.round(Number(r.cost_usd || 0) * 10000) / 10000,
    }))

    const prefs = this.getMetaJson('pricing_prefs') || { currency: 'USD', cnyRate: 7.25 }
    return {
      days: span,
      resolvedSource: 'sessions',
      summary,
      daily,
      heatmap,
      byApp,
      byProvider: [],
      byModel,
      byProject,
      rollupMeta,
      currency: prefs.currency || 'USD',
      cnyRate: Number(prefs.cnyRate) || 7.25,
    }
  }

  _rowToAppInstance(row) {
    if (!row) return null
    const extraArgsRaw = safeJsonParse(row.extra_args_json, [])
    const extraEnvRaw = safeJsonParse(row.extra_env_json, {})
    return {
      id: String(row.id || ''),
      appId: String(row.app_id || ''),
      name: String(row.name || ''),
      profileDir: String(row.profile_dir || ''),
      providerId: String(row.provider_id || ''),
      modelId: String(row.model_id || ''),
      routeMode: String(row.route_mode || 'direct'),
      extraArgs: Array.isArray(extraArgsRaw) ? extraArgsRaw.map(v => String(v || '')).filter(Boolean) : [],
      extraEnv: extraEnvRaw && typeof extraEnvRaw === 'object' && !Array.isArray(extraEnvRaw) ? extraEnvRaw : {},
      launchMode: String(row.launch_mode || 'terminal'),
      pinned: Number(row.pinned || 0) !== 0,
      lastPid: Number(row.last_pid || 0) || 0,
      lastStartedAt: String(row.last_started_at || ''),
      updatedAt: String(row.updated_at || ''),
    }
  }

  listAppInstances(appId = '') {
    const aid = String(appId || '').trim()
    const rows = aid
      ? this.db.prepare(
        'SELECT * FROM app_instances WHERE app_id = ? ORDER BY pinned DESC, updated_at DESC, id ASC'
      ).all(aid)
      : this.db.prepare(
        'SELECT * FROM app_instances ORDER BY pinned DESC, updated_at DESC, id ASC'
      ).all()
    return rows.map(r => this._rowToAppInstance(r))
  }

  getAppInstance(id) {
    const key = String(id || '').trim()
    if (!key) return null
    const row = this.db.prepare('SELECT * FROM app_instances WHERE id = ?').get(key)
    return this._rowToAppInstance(row)
  }

  upsertAppInstance(entry) {
    const id = String(entry?.id || '').trim()
    const appId = String(entry?.appId || '').trim()
    const name = String(entry?.name || '').trim()
    const profileDir = String(entry?.profileDir || '').trim()
    if (!id || !appId || !name || !profileDir) {
      throw new Error('实例记录缺少必填字段（id / appId / name / profileDir）')
    }
    const now = new Date().toISOString()
    const rec = {
      id,
      appId,
      name,
      profileDir,
      providerId: String(entry?.providerId || '').trim(),
      modelId: String(entry?.modelId || '').trim(),
      routeMode: ['router', 'aggregate', 'direct'].includes(String(entry?.routeMode || '').trim())
        ? String(entry.routeMode).trim()
        : 'direct',
      extraArgs: Array.isArray(entry?.extraArgs) ? entry.extraArgs.map(v => String(v || '').trim()).filter(Boolean) : [],
      extraEnv: entry?.extraEnv && typeof entry.extraEnv === 'object' && !Array.isArray(entry.extraEnv)
        ? Object.fromEntries(Object.entries(entry.extraEnv).map(([k, v]) => [String(k).trim(), String(v ?? '')]))
        : {},
      launchMode: entry?.launchMode === 'gui' ? 'gui' : 'terminal',
      pinned: Boolean(entry?.pinned),
      lastPid: Number(entry?.lastPid || 0) || 0,
      lastStartedAt: String(entry?.lastStartedAt || ''),
      updatedAt: String(entry?.updatedAt || '').trim() || now,
    }
    this.db.prepare(
      `INSERT INTO app_instances (
         id, app_id, name, profile_dir, provider_id, model_id, route_mode,
         extra_args_json, extra_env_json, launch_mode, pinned, last_pid, last_started_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         app_id = excluded.app_id,
         name = excluded.name,
         profile_dir = excluded.profile_dir,
         provider_id = excluded.provider_id,
         model_id = excluded.model_id,
         route_mode = excluded.route_mode,
         extra_args_json = excluded.extra_args_json,
         extra_env_json = excluded.extra_env_json,
         launch_mode = excluded.launch_mode,
         pinned = excluded.pinned,
         last_pid = excluded.last_pid,
         last_started_at = excluded.last_started_at,
         updated_at = excluded.updated_at`
    ).run(
      rec.id,
      rec.appId,
      rec.name,
      rec.profileDir,
      rec.providerId,
      rec.modelId,
      rec.routeMode,
      JSON.stringify(rec.extraArgs),
      JSON.stringify(rec.extraEnv),
      rec.launchMode,
      rec.pinned ? 1 : 0,
      rec.lastPid,
      rec.lastStartedAt,
      rec.updatedAt,
    )
    return rec
  }

  deleteAppInstance(id) {
    const key = String(id || '').trim()
    if (!key) return false
    const prev = this.getAppInstance(key)
    if (prev) {
      this.archiveToRecycleBin('app_instance', prev.id, prev.name, prev)
    }
    const info = this.db.prepare('DELETE FROM app_instances WHERE id = ?').run(key)
    return info.changes > 0
  }

  archiveToRecycleBin(entityType, entityId, label, payloadObj) {
    const id = `rec-${String(entityType || '').trim()}-${crypto.randomBytes(6).toString('hex')}`
    const deletedMs = Date.now()
    const deletedAt = new Date(deletedMs).toISOString()
    const expiresAt = new Date(deletedMs + 30 * 86400 * 1000).toISOString()
    const sealedPayload = sealJsonIn(this.dir, payloadObj || {})
    const cleanLabel = String(label || '').trim() || String(entityId || '').trim()
    this.db.prepare(
      `INSERT INTO recycle_bin (id, entity_type, entity_id, label, payload_json, deleted_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, String(entityType || '').trim(), String(entityId || '').trim(), cleanLabel, sealedPayload, deletedAt, expiresAt)
    return id
  }

  listRecycleBin() {
    const rows = this.db.prepare(
      `SELECT id, entity_type, entity_id, label, deleted_at, expires_at
       FROM recycle_bin
       ORDER BY deleted_at DESC, id ASC`
    ).all()
    const nowMs = Date.now()
    return rows.map(r => {
      const expMs = Date.parse(r.expires_at)
      const secsLeft = Number.isFinite(expMs) ? Math.floor((expMs - nowMs) / 1000) : 0
      const daysRemaining = secsLeft <= 0 ? 0 : Math.ceil(secsLeft / 86400)
      return {
        id: r.id,
        entityType: r.entity_type,
        entityId: r.entity_id,
        label: r.label,
        deletedAt: r.deleted_at,
        expiresAt: r.expires_at,
        daysRemaining,
        expired: secsLeft <= 0,
        summary: `${r.entity_type} · ${r.entity_id}`,
      }
    })
  }

  restoreRecycleItem(id) {
    const key = String(id || '').trim()
    if (!key) throw new Error('回收站项目 ID 不能为空')
    const row = this.db.prepare(
      'SELECT entity_type, entity_id, label, payload_json FROM recycle_bin WHERE id = ?'
    ).get(key)
    if (!row) throw new Error(`回收站项目不存在: ${key}`)
    const payload = unsealJsonIn(this.dir, row.payload_json)
    if (row.entity_type === 'provider') {
      payload.updatedAt = new Date().toISOString()
      this.upsertProvider(payload)
    } else if (row.entity_type === 'official_account') {
      const others = this.listOfficialAccounts(payload.service || '').some(a => a.isActive && a.id !== payload.id)
      if (others) payload.isActive = false
      payload.updatedAt = new Date().toISOString()
      this.upsertOfficialAccount(payload)
    } else if (row.entity_type === 'app_instance') {
      payload.lastPid = 0
      payload.updatedAt = new Date().toISOString()
      this.upsertAppInstance(payload)
    } else {
      throw new Error(`暂不支持恢复的回收站类型: ${row.entity_type}`)
    }
    this.db.prepare('DELETE FROM recycle_bin WHERE id = ?').run(key)
    return {
      ok: true,
      id: key,
      entityType: row.entity_type,
      entityId: row.entity_id,
      label: row.label,
    }
  }

  purgeRecycleBin({ id = '', expiredOnly = false, all = false } = {}) {
    const key = String(id || '').trim()
    let purged = 0
    if (key) {
      purged = Number(this.db.prepare('DELETE FROM recycle_bin WHERE id = ?').run(key).changes || 0)
    } else if (expiredOnly) {
      purged = Number(this.db.prepare('DELETE FROM recycle_bin WHERE expires_at <= ?').run(new Date().toISOString()).changes || 0)
    } else if (all) {
      purged = Number(this.db.prepare('DELETE FROM recycle_bin').run().changes || 0)
    }
    return { ok: true, purged }
  }

  updateAppInstanceRuntime(id, lastPid, lastStartedAt = '') {
    const key = String(id || '').trim()
    if (!key) return false
    const pid = Math.max(0, Math.trunc(Number(lastPid || 0)))
    const started = String(lastStartedAt || '').trim()
    const info = started
      ? this.db.prepare('UPDATE app_instances SET last_pid = ?, last_started_at = ? WHERE id = ?').run(pid, started, key)
      : this.db.prepare('UPDATE app_instances SET last_pid = ? WHERE id = ?').run(pid, key)
    return info.changes > 0
  }
}

export async function openSwitchStore(openclawDir) {
  const sqlite = await loadSqlite()
  if (!sqlite?.DatabaseSync) {
    throw new Error('当前 Node.js 版本不支持内置 node:sqlite，请升级到 Node.js >= 22.13（推荐 24.x）')
  }
  return new SwitchStore(openclawDir, sqlite)
}
