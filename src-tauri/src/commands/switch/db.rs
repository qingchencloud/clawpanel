//! Switch 核心存储层（SQLite WAL 单一事实源）
//!
//! 存储路径：`openclaw_dir()/clawpanel/switch.db`（自动跟随 U 盘便携模式）。
//! 与 Web 端 `scripts/switch/db.js`（`node:sqlite`）共享同一份 DDL 与文件格式。
//!
//! 安全不变量：
//! - 对外列表/读取接口对 API Key 永远返回掩码（`apiKeySaved` + `apiKeyMask`）；
//! - 更新支持空串 / `__KEEP__` / 掩码哨兵保留旧 Key；
//! - 官网模型凭据只留在原生 `platform` vault（OS Keyring），永不落入 `switch.db`。

use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// 已完成建表与迁移的 `switch.db` 路径缓存，避免热路径每次打开连接都重跑 15 张表 DDL。
static INITIALIZED_DB_PATHS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

const DB_FILE: &str = "switch.db";
const LEGACY_CHANNELS_FILE: &str = "model-channels.json";
const MAX_PROVIDERS: usize = 100;
const MAX_SNAPSHOTS_PER_APP: usize = 30;
const MAX_TRAFFIC_LOGS: i64 = 20_000;

pub const DEFAULT_ROUTER_PORT: u16 = 18799;

const SCHEMA_SQL: &str = r#"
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
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderRecord {
    pub id: String,
    pub name: String,
    pub preset_key: String,
    pub protocol: String,
    pub base_url: String,
    pub auth_mode: String,
    pub api_key: String,
    pub api_key_ref: Option<Value>,
    pub provider_config: Value,
    pub models: Vec<Value>,
    pub default_model: String,
    pub priority: i64,
    pub enabled: bool,
    pub credential_version: u64,
    pub cost_multiplier: f64,
    pub updated_at: String,
}

impl Default for ProviderRecord {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            preset_key: String::new(),
            protocol: "openai-completions".into(),
            base_url: String::new(),
            auth_mode: "api_key".into(),
            api_key: String::new(),
            api_key_ref: None,
            provider_config: json!({}),
            models: Vec::new(),
            default_model: String::new(),
            priority: 100,
            enabled: true,
            credential_version: 0,
            cost_multiplier: 1.0,
            updated_at: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppBindingRecord {
    pub app_id: String,
    pub route_mode: String,
    pub active_provider_id: String,
    pub active_model_id: String,
    pub tier_models: Value,
    pub failover_chain: Vec<String>,
    pub failover_enabled: bool,
    pub official_fallback: bool,
    pub last_synced_hash: String,
    pub updated_at: String,
}

impl Default for AppBindingRecord {
    fn default() -> Self {
        Self {
            app_id: String::new(),
            route_mode: "direct".into(),
            active_provider_id: String::new(),
            active_model_id: String::new(),
            tier_models: json!({}),
            failover_chain: Vec::new(),
            failover_enabled: true,
            official_fallback: false,
            last_synced_hash: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouterSettings {
    pub port: u16,
    pub token: String,
    pub auto_start: bool,
    pub failover_threshold: u32,
    pub cooldown_secs: u64,
    pub updated_at: String,
}

impl Default for RouterSettings {
    fn default() -> Self {
        Self {
            port: DEFAULT_ROUTER_PORT,
            token: String::new(),
            auto_start: true,
            failover_threshold: 3,
            cooldown_secs: 30,
            updated_at: String::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SnapshotRecord {
    pub id: String,
    pub app_id: String,
    pub file_path: String,
    pub sha256_before: String,
    pub backup_rel_path: String,
    pub reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrafficLogEntry {
    pub id: i64,
    pub created_at: String,
    pub app_id: String,
    pub provider_id: String,
    pub provider_name: String,
    pub model_id: String,
    pub inbound_proto: String,
    pub upstream_proto: String,
    pub status_code: u16,
    pub ttfb_ms: i64,
    pub total_ms: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub estimated_cost_usd: f64,
    pub is_failover: bool,
    pub is_official_fallback: bool,
    pub error_code: String,
    pub error_summary: String,
}

impl Default for TrafficLogEntry {
    fn default() -> Self {
        Self {
            id: 0,
            created_at: String::new(),
            app_id: String::new(),
            provider_id: String::new(),
            provider_name: String::new(),
            model_id: String::new(),
            inbound_proto: String::new(),
            upstream_proto: String::new(),
            status_code: 0,
            ttfb_ms: 0,
            total_ms: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            estimated_cost_usd: 0.0,
            is_failover: false,
            is_official_fallback: false,
            error_code: String::new(),
            error_summary: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppPreferenceRecord {
    pub app_id: String,
    pub visible: bool,
    pub pinned: bool,
    pub custom_config_dir: String,
    pub edition: String,
    pub sort_order: i64,
    pub installed_at: String,
    pub updated_at: String,
}

impl Default for AppPreferenceRecord {
    fn default() -> Self {
        Self {
            app_id: String::new(),
            visible: true,
            pinned: false,
            custom_config_dir: String::new(),
            edition: String::new(),
            sort_order: 100,
            installed_at: String::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpServerRecord {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: std::collections::BTreeMap<String, String>,
    pub url: String,
    pub headers: std::collections::BTreeMap<String, String>,
    pub enabled_apps: Vec<String>,
    pub description: String,
    pub tags: Vec<String>,
    pub updated_at: String,
}

impl Default for McpServerRecord {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            transport: "stdio".into(),
            command: String::new(),
            args: Vec::new(),
            env: std::collections::BTreeMap::new(),
            url: String::new(),
            headers: std::collections::BTreeMap::new(),
            enabled_apps: Vec::new(),
            description: String::new(),
            tags: Vec::new(),
            updated_at: String::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PromptPresetRecord {
    pub id: String,
    pub name: String,
    pub description: String,
    pub content: String,
    pub target_apps: Vec<String>,
    pub active_apps: Vec<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SkillRegistryRecord {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub source_type: String,
    pub source_url: String,
    pub store_rel_path: String,
    pub enabled_apps: Vec<String>,
    pub install_mode: String,
    pub updated_at: String,
}

impl Default for SkillRegistryRecord {
    fn default() -> Self {
        Self {
            id: String::new(),
            slug: String::new(),
            name: String::new(),
            description: String::new(),
            source_type: "local".into(),
            source_url: String::new(),
            store_rel_path: String::new(),
            enabled_apps: Vec::new(),
            install_mode: "symlink".into(),
            updated_at: String::new(),
        }
    }
}

pub fn switch_dir_in(base_openclaw_dir: &Path) -> PathBuf {
    base_openclaw_dir.join("clawpanel")
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn random_hex_token(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn is_keep_sentinel(key: &str) -> bool {
    let k = key.trim();
    k.is_empty() || k == "__KEEP__" || k == "••••••••" || k == "********"
}

/// 生成 API Key 脱敏摘要，永不回传明文（与 Node 端 `apiKeyMask` 及 `media.rs` 统一格式）
pub fn api_key_mask(api_key: &str) -> String {
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "已保存".to_string();
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}***{tail}")
}

pub fn normalize_protocol(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" => "openai-completions".into(),
        "openai-codex-responses" => "openai-chatgpt-responses".into(),
        "google-gemini" | "gemini" | "google" => "google-generative-ai".into(),
        "anthropic" => "anthropic-messages".into(),
        "openai" | "openai-chat" => "openai-completions".into(),
        other => other.to_string(),
    }
}

fn str_of(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn normalize_model_entry(entry: &Value) -> Option<Value> {
    if let Some(id) = entry.as_str() {
        let id = id.trim();
        if id.is_empty() {
            return None;
        }
        return Some(json!({ "id": id }));
    }
    let id = str_of(entry, "id");
    if id.is_empty() {
        return None;
    }
    let mut out = entry.as_object()?.clone();
    out.insert("id".into(), Value::String(id));
    let name = str_of(entry, "name");
    if !name.is_empty() {
        out.insert("name".into(), Value::String(name));
    } else {
        out.remove("name");
    }
    for key in ["contextWindow", "contextTokens", "maxTokens"] {
        match entry.get(key).and_then(Value::as_u64).filter(|v| *v > 0) {
            Some(v) => {
                out.insert(key.into(), Value::Number(v.into()));
            }
            None => {
                out.remove(key);
            }
        }
    }
    if let Some(api) = entry.get("api").and_then(Value::as_str) {
        out.insert("api".into(), Value::String(normalize_protocol(api)));
    }
    Some(Value::Object(out))
}

fn normalize_api_key_ref(value: Option<&Value>) -> Option<Value> {
    let map = value?.as_object()?;
    let wrapped = Value::Object(map.clone());
    if str_of(&wrapped, "source").is_empty() || str_of(&wrapped, "id").is_empty() {
        return None;
    }
    Some(wrapped)
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, String> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("检查表 {table} 结构失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| format!("读取表 {table} 字段列表失败: {e}"))?;
    for col in rows {
        if col.map_err(|e| format!("解析表 {table} 字段失败: {e}"))? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 幂等补齐新增列（兼容已存在的旧版 switch.db）
fn ensure_schema_migrations(conn: &Connection) -> Result<(), String> {
    if !table_has_column(conn, "providers", "cost_multiplier")? {
        conn.execute(
            "ALTER TABLE providers ADD COLUMN cost_multiplier REAL NOT NULL DEFAULT 1.0",
            [],
        )
        .map_err(|e| format!("迁移 providers.cost_multiplier 失败: {e}"))?;
    }
    if !table_has_column(conn, "request_logs", "cache_read_tokens")? {
        conn.execute(
            "ALTER TABLE request_logs ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| format!("迁移 request_logs.cache_read_tokens 失败: {e}"))?;
    }
    if !table_has_column(conn, "request_logs", "cache_write_tokens")? {
        conn.execute(
            "ALTER TABLE request_logs ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| format!("迁移 request_logs.cache_write_tokens 失败: {e}"))?;
    }
    if !table_has_column(conn, "app_preferences", "installed_at")? {
        conn.execute(
            "ALTER TABLE app_preferences ADD COLUMN installed_at TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("迁移 app_preferences.installed_at 失败: {e}"))?;
    }
    for (col, ddl) in [
        (
            "plan_tier",
            "ALTER TABLE official_accounts ADD COLUMN plan_tier TEXT NOT NULL DEFAULT ''",
        ),
        (
            "tags_json",
            "ALTER TABLE official_accounts ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'",
        ),
        (
            "quota_json",
            "ALTER TABLE official_accounts ADD COLUMN quota_json TEXT NOT NULL DEFAULT '{}'",
        ),
        (
            "quota_updated_at",
            "ALTER TABLE official_accounts ADD COLUMN quota_updated_at TEXT NOT NULL DEFAULT ''",
        ),
        (
            "pinned",
            "ALTER TABLE official_accounts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
        ),
    ] {
        if !table_has_column(conn, "official_accounts", col)? {
            conn.execute(ddl, [])
                .map_err(|e| format!("迁移 official_accounts.{col} 失败: {e}"))?;
        }
    }
    Ok(())
}

/// 打开并初始化 SQLite（利用路径缓存避免高频请求重复执行建表 DDL 与迁移）
pub fn open_db_at(base_openclaw_dir: &Path) -> Result<Connection, String> {
    let dir = switch_dir_in(base_openclaw_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建 switch 数据目录失败: {e}"))?;
    let path = dir.join(DB_FILE);
    let existed_non_empty = path.is_file()
        && std::fs::metadata(&path)
            .map(|m| m.len() > 0)
            .unwrap_or(false);
    let cache_key = path.canonicalize().unwrap_or_else(|_| path.clone());

    let conn = Connection::open(&path).map_err(|e| format!("打开 switch.db 失败: {e}"))?;
    if existed_non_empty {
        let already_init = INITIALIZED_DB_PATHS
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .map(|set| set.contains(&cache_key))
            .unwrap_or(false);
        if already_init {
            let schema_ok = conn
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap_or(0)
                >= 6
                && conn
                    .query_row(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='recycle_bin'",
                        [],
                        |_| Ok(1i64),
                    )
                    .is_ok();
            if schema_ok {
                conn.execute_batch(
                    "PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;",
                )
                .map_err(|e| format!("设置 switch.db 连接参数失败: {e}"))?;
                return Ok(conn);
            }
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    conn.execute_batch(SCHEMA_SQL)
        .map_err(|e| format!("初始化 switch.db 表结构失败: {e}"))?;
    ensure_schema_migrations(&conn)?;
    let _ = conn.execute_batch("PRAGMA user_version = 6;");
    ensure_router_settings_row(&conn)?;
    migrate_legacy_model_channels_if_needed(&conn, &dir)?;

    let final_key = path.canonicalize().unwrap_or(cache_key);
    if let Ok(mut set) = INITIALIZED_DB_PATHS
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
    {
        set.insert(final_key);
    }
    Ok(conn)
}

pub fn open_default_db() -> Result<Connection, String> {
    open_db_at(&crate::commands::openclaw_dir())
}

pub fn init() {
    if let Err(err) = open_default_db() {
        eprintln!("[switch/db] 初始化失败: {err}");
    }
}

fn ensure_router_settings_row(conn: &Connection) -> Result<(), String> {
    let exists: Option<i64> = conn
        .query_row("SELECT id FROM router_settings WHERE id = 1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| format!("查询路由配置失败: {e}"))?;
    if exists.is_none() {
        let token = format!("cp-sw-{}", random_hex_token(16));
        conn.execute(
            "INSERT INTO router_settings (id, port, token, auto_start, failover_threshold, cooldown_secs, updated_at)
             VALUES (1, ?1, ?2, 1, 3, 30, ?3)",
            params![i64::from(DEFAULT_ROUTER_PORT), token, now_iso()],
        )
        .map_err(|e| format!("初始化路由默认配置失败: {e}"))?;
    }
    Ok(())
}

fn migrate_legacy_model_channels_if_needed(conn: &Connection, dir: &Path) -> Result<(), String> {
    let migrated: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'migrated_model_channels'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("读取迁移标记失败: {e}"))?;
    if migrated.as_deref() == Some("1") {
        return Ok(());
    }

    let legacy_path = dir.join(LEGACY_CHANNELS_FILE);
    if legacy_path.is_file() {
        if let Ok(raw) = std::fs::read(&legacy_path) {
            let bytes = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&raw);
            if let Ok(doc) = serde_json::from_slice::<Value>(bytes) {
                if let Some(channels) = doc.get("channels").and_then(Value::as_array) {
                    for (idx, item) in channels.iter().take(MAX_PROVIDERS).enumerate() {
                        if let Ok(record) =
                            normalize_provider_input(item, None, (idx as i64 + 1) * 10)
                        {
                            let _ = upsert_provider_conn(conn, &record);
                        }
                    }
                }
                if let Some(sync_state) = doc.get("syncState").and_then(Value::as_object) {
                    for (target, entries) in sync_state {
                        if let Some(map) = entries.as_object() {
                            for (channel_id, state) in map {
                                let _ = conn.execute(
                                    "INSERT OR REPLACE INTO sync_state (target, channel_id, state_json) VALUES (?1, ?2, ?3)",
                                    params![target, channel_id, state.to_string()],
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_model_channels', '1')",
        [],
    )
    .map_err(|e| format!("写入迁移标记失败: {e}"))?;
    Ok(())
}

pub fn normalize_provider_input(
    entry: &Value,
    current: Option<&ProviderRecord>,
    default_priority: i64,
) -> Result<ProviderRecord, String> {
    let raw_id = str_of(entry, "id");
    let id = if raw_id.is_empty() {
        format!("ch-{}", random_hex_token(6))
    } else {
        raw_id
    };
    let name = str_of(entry, "name");
    if name.is_empty() {
        return Err("渠道名称不能为空".into());
    }
    let base_url = str_of(entry, "baseUrl").trim_end_matches('/').to_string();
    if !(base_url.is_empty() || base_url.starts_with("https://") || base_url.starts_with("http://"))
    {
        return Err("接口地址必须以 http:// 或 https:// 开头".into());
    }

    let protocol_raw = if entry.get("protocol").is_some() {
        str_of(entry, "protocol")
    } else {
        str_of(entry, "apiType")
    };
    let protocol = normalize_protocol(&protocol_raw);

    let incoming_key = str_of(entry, "apiKey");
    let keep_key = is_keep_sentinel(&incoming_key);
    let current_key = current.map(|c| c.api_key.clone()).unwrap_or_default();
    let api_key = if keep_key {
        current_key.clone()
    } else {
        incoming_key
    };

    let incoming_ref = normalize_api_key_ref(entry.get("apiKeyRef"));
    let current_ref = current.and_then(|c| c.api_key_ref.clone());
    let api_key_ref = if keep_key {
        incoming_ref.or_else(|| current_ref.clone())
    } else {
        None
    };

    let current_version = current
        .map(|c| c.credential_version)
        .unwrap_or_else(|| u64::from(!current_key.is_empty()));
    let stored_version = entry
        .get("credentialVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let credential_version = if current.is_some() {
        if (!keep_key && api_key != current_key) || api_key_ref != current_ref {
            current_version.saturating_add(1)
        } else {
            current_version
        }
    } else {
        stored_version.max(u64::from(!api_key.is_empty() || api_key_ref.is_some()))
    };

    let mut models = Vec::new();
    let mut seen = HashSet::new();
    if let Some(arr) = entry.get("models").and_then(Value::as_array) {
        for item in arr {
            if let Some(model) = normalize_model_entry(item) {
                let model_id = str_of(&model, "id");
                if seen.insert(model_id) {
                    models.push(model);
                }
            }
        }
    }
    let default_model_in = str_of(entry, "defaultModel");
    let default_model = if !default_model_in.is_empty()
        && models.iter().any(|m| str_of(m, "id") == default_model_in)
    {
        default_model_in
    } else {
        models.first().map(|m| str_of(m, "id")).unwrap_or_default()
    };

    let mut provider_config = entry
        .get("providerConfig")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for managed in ["baseUrl", "api", "apiKey", "models"] {
        provider_config.remove(managed);
    }

    let auth_mode = if api_key_ref.is_some() {
        "secret_ref".to_string()
    } else {
        let m = str_of(entry, "authMode");
        if m.is_empty() {
            "api_key".to_string()
        } else {
            m
        }
    };

    let priority = entry
        .get("priority")
        .and_then(|v| {
            v.as_i64().or_else(|| {
                v.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|s| s.parse::<f64>().ok())
                    .filter(|f| f.is_finite())
                    .map(|f| f.trunc() as i64)
            })
        })
        .unwrap_or_else(|| current.map(|c| c.priority).unwrap_or(default_priority));
    let enabled = entry
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| current.map(|c| c.enabled).unwrap_or(true));
    let cost_multiplier = entry
        .get("costMultiplier")
        .and_then(|v| {
            v.as_f64().or_else(|| {
                v.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .and_then(|s| s.parse::<f64>().ok())
            })
        })
        .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 1000.0)
        .unwrap_or_else(|| current.map(|c| c.cost_multiplier).unwrap_or(1.0));
    let updated_at = {
        let u = str_of(entry, "updatedAt");
        if u.is_empty() {
            now_iso()
        } else {
            u
        }
    };

    Ok(ProviderRecord {
        id,
        name,
        preset_key: str_of(entry, "presetKey"),
        protocol,
        base_url,
        auth_mode,
        api_key,
        api_key_ref,
        provider_config: Value::Object(provider_config),
        models,
        default_model,
        priority,
        enabled,
        credential_version,
        cost_multiplier,
        updated_at,
    })
}

fn row_to_provider(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProviderRecord> {
    let api_key_ref_raw: String = row.get(7)?;
    let api_key_ref = if api_key_ref_raw.trim().is_empty() {
        None
    } else {
        serde_json::from_str(&api_key_ref_raw).ok()
    };
    let provider_config_raw: String = row.get(8)?;
    let provider_config = serde_json::from_str(&provider_config_raw).unwrap_or_else(|_| json!({}));
    let models_raw: String = row.get(9)?;
    let models: Vec<Value> = serde_json::from_str(&models_raw).unwrap_or_default();
    let mult_raw: f64 = row.get(15)?;
    let cost_multiplier = if mult_raw.is_finite() && mult_raw >= 0.0 {
        mult_raw
    } else {
        1.0
    };
    Ok(ProviderRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        preset_key: row.get(2)?,
        protocol: row.get(3)?,
        base_url: row.get(4)?,
        auth_mode: row.get(5)?,
        api_key: row.get(6)?,
        api_key_ref,
        provider_config,
        models,
        default_model: row.get(10)?,
        priority: row.get(11)?,
        enabled: row.get::<_, i64>(12)? != 0,
        credential_version: row.get::<_, i64>(13)?.max(0) as u64,
        updated_at: row.get(14)?,
        cost_multiplier,
    })
}

pub fn list_providers_private_conn(conn: &Connection) -> Result<Vec<ProviderRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, preset_key, protocol, base_url, auth_mode, api_key,
                    api_key_ref_json, provider_config_json, models_json, default_model,
                    priority, enabled, credential_version, updated_at, cost_multiplier
             FROM providers
             ORDER BY priority ASC, updated_at DESC, id ASC",
        )
        .map_err(|e| format!("查询渠道失败: {e}"))?;
    let rows = stmt
        .query_map([], row_to_provider)
        .map_err(|e| format!("读取渠道行失败: {e}"))?;
    let mut list = Vec::new();
    for item in rows {
        let mut rec = item.map_err(|e| format!("解析渠道行失败: {e}"))?;
        rec.api_key = super::vault::unseal_secret_for_conn(conn, &rec.api_key);
        list.push(rec);
    }
    Ok(list)
}

pub fn get_provider_private_conn(
    conn: &Connection,
    id: &str,
) -> Result<Option<ProviderRecord>, String> {
    let opt = conn
        .query_row(
            "SELECT id, name, preset_key, protocol, base_url, auth_mode, api_key,
                    api_key_ref_json, provider_config_json, models_json, default_model,
                    priority, enabled, credential_version, updated_at, cost_multiplier
             FROM providers WHERE id = ?1",
            params![id.trim()],
            row_to_provider,
        )
        .optional()
        .map_err(|e| format!("查询渠道失败: {e}"))?;
    Ok(opt.map(|mut rec| {
        rec.api_key = super::vault::unseal_secret_for_conn(conn, &rec.api_key);
        rec
    }))
}

pub fn upsert_provider_conn(conn: &Connection, p: &ProviderRecord) -> Result<(), String> {
    let sealed_api_key = super::vault::seal_secret_for_conn(conn, &p.api_key);
    let api_key_ref_json = p
        .api_key_ref
        .as_ref()
        .map(Value::to_string)
        .unwrap_or_default();
    let provider_config_json = p.provider_config.to_string();
    let models_json = serde_json::to_string(&p.models).unwrap_or_else(|_| "[]".into());
    let cost_multiplier = if p.cost_multiplier.is_finite() && p.cost_multiplier >= 0.0 {
        p.cost_multiplier
    } else {
        1.0
    };
    conn.execute(
        "INSERT INTO providers (
            id, name, preset_key, protocol, base_url, auth_mode, api_key,
            api_key_ref_json, provider_config_json, models_json, default_model,
            priority, enabled, credential_version, cost_multiplier, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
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
            updated_at = excluded.updated_at",
        params![
            p.id,
            p.name,
            p.preset_key,
            p.protocol,
            p.base_url,
            p.auth_mode,
            sealed_api_key,
            api_key_ref_json,
            provider_config_json,
            models_json,
            p.default_model,
            p.priority,
            i64::from(p.enabled),
            p.credential_version as i64,
            cost_multiplier,
            p.updated_at,
        ],
    )
    .map_err(|e| format!("保存渠道失败: {e}"))?;
    Ok(())
}

/// 原子仅更新渠道的余额快照元数据（`provider_config_json.balanceSnapshot`），绝不覆盖并发编辑的名称/URL/模型等字段
#[allow(dead_code)]
pub fn update_provider_balance_only_conn(
    conn: &Connection,
    id: &str,
    balance_json: &Value,
) -> Result<bool, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let snap_str = serde_json::to_string(balance_json).map_err(|e| e.to_string())?;
    let affected = conn
        .execute(
            "UPDATE providers
             SET provider_config_json = json_set(
                 CASE WHEN json_valid(provider_config_json) AND json_type(provider_config_json) = 'object'
                      THEN provider_config_json ELSE '{}' END,
                 '$.balanceSnapshot',
                 json(?2)
             )
             WHERE id = ?1",
            params![trimmed, snap_str],
        )
        .map_err(|e| format!("原子更新余额快照失败: {e}"))?;
    Ok(affected > 0)
}

#[allow(dead_code)]
pub fn update_provider_balance_only(id: &str, balance_json: &Value) -> Result<bool, String> {
    let conn = open_default_db()?;
    update_provider_balance_only_conn(&conn, id, balance_json)
}

pub fn delete_provider_conn(conn: &Connection, id: &str) -> Result<bool, String> {
    let trimmed = id.trim();
    // 使用 SAVEPOINT 保证外层无论是否已处于事务，删除渠道与清理绑定链均可原子提交/回滚
    conn.execute_batch("SAVEPOINT sp_delete_provider;")
        .map_err(|e| format!("开启删除渠道事务失败: {e}"))?;
    let res = (|| -> Result<bool, String> {
        if let Some(prev) = get_provider_private_conn(conn, trimmed)? {
            archive_to_recycle_bin_conn(
                conn,
                "provider",
                &prev.id,
                &prev.name,
                &serde_json::to_value(&prev).unwrap_or_else(|_| json!({})),
            )?;
        }
        let affected = conn
            .execute("DELETE FROM providers WHERE id = ?1", params![trimmed])
            .map_err(|e| format!("删除渠道失败: {e}"))?;
        conn.execute(
            "UPDATE app_bindings SET active_provider_id = '' WHERE active_provider_id = ?1",
            params![trimmed],
        )
        .map_err(|e| format!("清理激活绑定失败: {e}"))?;
        conn.execute(
            "UPDATE app_instances SET provider_id = '' WHERE provider_id = ?1",
            params![trimmed],
        )
        .map_err(|e| format!("清理多开实例悬空渠道失败: {e}"))?;
        let mut stmt = conn
            .prepare("SELECT app_id, failover_chain_json FROM app_bindings")
            .map_err(|e| format!("查询故障转移链失败: {e}"))?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("读取故障转移链失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("解析故障转移链失败: {e}"))?;
        drop(stmt);
        for (app_id, raw_chain) in rows {
            if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw_chain) {
                let filtered: Vec<Value> = arr
                    .into_iter()
                    .filter(|v| v.as_str().map(str::trim) != Some(trimmed))
                    .collect();
                let next_json = serde_json::to_string(&filtered).unwrap_or_else(|_| "[]".into());
                if next_json != raw_chain {
                    conn.execute(
                        "UPDATE app_bindings SET failover_chain_json = ?1 WHERE app_id = ?2",
                        params![next_json, app_id],
                    )
                    .map_err(|e| format!("清理故障转移链悬空 ID 失败: {e}"))?;
                }
            }
        }
        Ok(affected > 0)
    })();
    match res {
        Ok(ok) => {
            conn.execute_batch("RELEASE SAVEPOINT sp_delete_provider;")
                .map_err(|e| format!("提交删除渠道事务失败: {e}"))?;
            Ok(ok)
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT sp_delete_provider; RELEASE SAVEPOINT sp_delete_provider;",
            );
            Err(err)
        }
    }
}

/// 对外脱敏视图（同时兼容 modelChannels 与 switch 前端字段）
pub fn sanitize_provider_for_read(p: &ProviderRecord) -> Value {
    let has_ref = p.api_key_ref.is_some();
    let key_saved = !p.api_key.trim().is_empty() || has_ref;
    let key_mask = if has_ref {
        "SecretRef".to_string()
    } else {
        api_key_mask(&p.api_key)
    };
    let mut out = json!({
        "id": p.id,
        "name": p.name,
        "presetKey": p.preset_key,
        "protocol": p.protocol,
        "apiType": p.protocol,
        "baseUrl": p.base_url,
        "authMode": p.auth_mode,
        "apiKey": "",
        "apiKeySaved": key_saved,
        "apiKeyMask": key_mask,
        "credentialVersion": p.credential_version,
        "costMultiplier": p.cost_multiplier,
        "providerConfig": p.provider_config,
        "models": p.models,
        "defaultModel": p.default_model,
        "priority": p.priority,
        "enabled": p.enabled,
        "updatedAt": p.updated_at,
    });
    if let Some(ref_val) = &p.api_key_ref {
        out["apiKeyRef"] = ref_val.clone();
    }
    out
}

pub fn read_sync_state_map(conn: &Connection) -> Result<Value, String> {
    let mut stmt = conn
        .prepare("SELECT target, channel_id, state_json FROM sync_state")
        .map_err(|e| format!("查询同步状态失败: {e}"))?;
    let mut root = serde_json::Map::new();
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("读取同步状态失败: {e}"))?;
    for row in rows {
        let (target, channel_id, state_raw) = row.map_err(|e| format!("解析同步状态失败: {e}"))?;
        let state = serde_json::from_str::<Value>(&state_raw).unwrap_or_else(|_| json!({}));
        let entry = root
            .entry(target)
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if let Some(map) = entry.as_object_mut() {
            map.insert(channel_id, state);
        }
    }
    Ok(Value::Object(root))
}

pub fn replace_sync_state_map(conn: &Connection, sync_state: &Value) -> Result<(), String> {
    conn.execute("DELETE FROM sync_state", [])
        .map_err(|e| format!("清理同步状态失败: {e}"))?;
    if let Some(targets) = sync_state.as_object() {
        for (target, entries) in targets {
            if let Some(map) = entries.as_object() {
                for (channel_id, val) in map {
                    conn.execute(
                        "INSERT OR REPLACE INTO sync_state (target, channel_id, state_json) VALUES (?1, ?2, ?3)",
                        params![target, channel_id, val.to_string()],
                    )
                    .map_err(|e| format!("写入同步状态失败: {e}"))?;
                }
            }
        }
    }
    Ok(())
}

/// 替换/合并旧版 `model-channels.json` 至 SQLite（支持 `removable_ids` 保护与 `balanceSnapshot` 合并，全量包裹在单事务中）
pub fn sync_legacy_channels_doc_to_db_with_options(
    conn: &Connection,
    doc: &Value,
    removable_ids: Option<&HashSet<String>>,
) -> Result<(), String> {
    conn.execute_batch("SAVEPOINT sp_sync_legacy_channels;")
        .map_err(|e| format!("开启模型渠道同步事务失败: {e}"))?;
    let res = (|| -> Result<(), String> {
        let existing = list_providers_private_conn(conn)?;
        let incoming_channels = doc
            .get("channels")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut keep_ids = HashSet::new();
        for (idx, item) in incoming_channels.iter().take(MAX_PROVIDERS).enumerate() {
            let id = str_of(item, "id");
            let prev = existing.iter().find(|p| p.id == id);
            let default_prio = prev.map(|p| p.priority).unwrap_or((idx as i64 + 1) * 10);
            if let Ok(mut rec) = normalize_provider_input(item, prev, default_prio) {
                // 旧版 model_channels 文档不携带 Switch 专属字段（costMultiplier / priority / balanceSnapshot），合并时保留原值
                if let Some(p) = prev {
                    if item.get("priority").is_none() {
                        rec.priority = p.priority;
                    }
                    if item.get("costMultiplier").is_none() {
                        rec.cost_multiplier = p.cost_multiplier;
                    }
                    if item.get("providerConfig").is_none() {
                        rec.provider_config = p.provider_config.clone();
                    } else if let Some(bal) = p.provider_config.get("balanceSnapshot").cloned() {
                        if rec.provider_config.get("balanceSnapshot").is_none() {
                            if let Some(obj) = rec.provider_config.as_object_mut() {
                                obj.insert("balanceSnapshot".into(), bal);
                            }
                        }
                    }
                }
                keep_ids.insert(rec.id.clone());
                upsert_provider_conn(conn, &rec)?;
            }
        }
        for old in existing {
            if !keep_ids.contains(&old.id) && removable_ids.is_none_or(|set| set.contains(&old.id))
            {
                delete_provider_conn(conn, &old.id)?;
            }
        }
        if let Some(sync_state) = doc.get("syncState") {
            replace_sync_state_map(conn, sync_state)?;
        }
        Ok(())
    })();
    match res {
        Ok(()) => {
            conn.execute_batch("RELEASE SAVEPOINT sp_sync_legacy_channels;")
                .map_err(|e| format!("提交模型渠道同步事务失败: {e}"))?;
            Ok(())
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT sp_sync_legacy_channels; RELEASE SAVEPOINT sp_sync_legacy_channels;",
            );
            Err(err)
        }
    }
}

/// 替换全量渠道文档（供兼容旧 `write_model_channels` 原子同步至 SQLite）
#[allow(dead_code)]
pub fn sync_legacy_channels_doc_to_db(conn: &Connection, doc: &Value) -> Result<(), String> {
    sync_legacy_channels_doc_to_db_with_options(conn, doc, None)
}

pub fn get_router_settings_conn(conn: &Connection) -> Result<RouterSettings, String> {
    ensure_router_settings_row(conn)?;
    conn.query_row(
        "SELECT port, token, auto_start, failover_threshold, cooldown_secs, updated_at
         FROM router_settings WHERE id = 1",
        [],
        |r| {
            Ok(RouterSettings {
                port: r.get::<_, i64>(0)?.clamp(1024, 65535) as u16,
                token: r.get(1)?,
                auto_start: r.get::<_, i64>(2)? != 0,
                failover_threshold: r.get::<_, i64>(3)?.clamp(1, 20) as u32,
                cooldown_secs: r.get::<_, i64>(4)?.clamp(5, 600) as u64,
                updated_at: r.get(5)?,
            })
        },
    )
    .map_err(|e| format!("读取路由配置失败: {e}"))
}

pub fn save_router_settings_conn(
    conn: &Connection,
    settings: &RouterSettings,
) -> Result<(), String> {
    ensure_router_settings_row(conn)?;
    conn.execute(
        "UPDATE router_settings
         SET port = ?1, token = ?2, auto_start = ?3, failover_threshold = ?4, cooldown_secs = ?5, updated_at = ?6
         WHERE id = 1",
        params![
            i64::from(settings.port),
            settings.token,
            i64::from(settings.auto_start),
            i64::from(settings.failover_threshold),
            settings.cooldown_secs as i64,
            now_iso(),
        ],
    )
    .map_err(|e| format!("保存路由配置失败: {e}"))?;
    Ok(())
}

pub fn get_app_binding_conn(
    conn: &Connection,
    app_id: &str,
) -> Result<Option<AppBindingRecord>, String> {
    conn.query_row(
        "SELECT app_id, route_mode, active_provider_id, active_model_id, tier_models_json,
                failover_chain_json, failover_enabled, official_fallback, last_synced_hash, updated_at
         FROM app_bindings WHERE app_id = ?1",
        params![app_id],
        |r| {
            let tier_raw: String = r.get(4)?;
            let chain_raw: String = r.get(5)?;
            Ok(AppBindingRecord {
                app_id: r.get(0)?,
                route_mode: r.get(1)?,
                active_provider_id: r.get(2)?,
                active_model_id: r.get(3)?,
                tier_models: serde_json::from_str(&tier_raw).unwrap_or_else(|_| json!({})),
                failover_chain: serde_json::from_str(&chain_raw).unwrap_or_default(),
                failover_enabled: r.get::<_, i64>(6)? != 0,
                official_fallback: r.get::<_, i64>(7)? != 0,
                last_synced_hash: r.get(8)?,
                updated_at: r.get(9)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询工具绑定失败: {e}"))
}

pub fn list_app_bindings_conn(conn: &Connection) -> Result<Vec<AppBindingRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT app_id, route_mode, active_provider_id, active_model_id, tier_models_json,
                    failover_chain_json, failover_enabled, official_fallback, last_synced_hash, updated_at
             FROM app_bindings ORDER BY app_id ASC",
        )
        .map_err(|e| format!("查询所有工具绑定失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            let tier_raw: String = r.get(4)?;
            let chain_raw: String = r.get(5)?;
            Ok(AppBindingRecord {
                app_id: r.get(0)?,
                route_mode: r.get(1)?,
                active_provider_id: r.get(2)?,
                active_model_id: r.get(3)?,
                tier_models: serde_json::from_str(&tier_raw).unwrap_or_else(|_| json!({})),
                failover_chain: serde_json::from_str(&chain_raw).unwrap_or_default(),
                failover_enabled: r.get::<_, i64>(6)? != 0,
                official_fallback: r.get::<_, i64>(7)? != 0,
                last_synced_hash: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })
        .map_err(|e| format!("读取工具绑定失败: {e}"))?;
    let mut list = Vec::new();
    for item in rows {
        list.push(item.map_err(|e| format!("解析工具绑定失败: {e}"))?);
    }
    Ok(list)
}

pub fn upsert_app_binding_conn(conn: &Connection, b: &AppBindingRecord) -> Result<(), String> {
    let tier_json = b.tier_models.to_string();
    let chain_json = serde_json::to_string(&b.failover_chain).unwrap_or_else(|_| "[]".into());
    let updated = if b.updated_at.is_empty() {
        now_iso()
    } else {
        b.updated_at.clone()
    };
    conn.execute(
        "INSERT INTO app_bindings (
            app_id, route_mode, active_provider_id, active_model_id, tier_models_json,
            failover_chain_json, failover_enabled, official_fallback, last_synced_hash, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT(app_id) DO UPDATE SET
            route_mode = excluded.route_mode,
            active_provider_id = excluded.active_provider_id,
            active_model_id = excluded.active_model_id,
            tier_models_json = excluded.tier_models_json,
            failover_chain_json = excluded.failover_chain_json,
            failover_enabled = excluded.failover_enabled,
            official_fallback = excluded.official_fallback,
            last_synced_hash = excluded.last_synced_hash,
            updated_at = excluded.updated_at",
        params![
            b.app_id,
            b.route_mode,
            b.active_provider_id,
            b.active_model_id,
            tier_json,
            chain_json,
            i64::from(b.failover_enabled),
            i64::from(b.official_fallback),
            b.last_synced_hash,
            updated,
        ],
    )
    .map_err(|e| format!("保存工具绑定失败: {e}"))?;
    Ok(())
}

pub fn insert_snapshot_conn(conn: &Connection, snap: &SnapshotRecord) -> Result<(), String> {
    conn.execute(
        "INSERT INTO config_snapshots (id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            snap.id,
            snap.app_id,
            snap.file_path,
            snap.sha256_before,
            snap.backup_rel_path,
            snap.reason,
            snap.created_at,
        ],
    )
    .map_err(|e| format!("记录配置快照失败: {e}"))?;
    Ok(())
}

pub fn list_snapshots_conn(
    conn: &Connection,
    app_id: Option<&str>,
    limit: usize,
) -> Result<Vec<SnapshotRecord>, String> {
    let limit_i64 = limit.clamp(1, 200) as i64;
    let mut out = Vec::new();
    if let Some(aid) = app_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn
            .prepare(
                "SELECT id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at
                 FROM config_snapshots WHERE app_id = ?1
                 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(|e| format!("查询快照失败: {e}"))?;
        let rows = stmt
            .query_map(params![aid, limit_i64], |r| {
                Ok(SnapshotRecord {
                    id: r.get(0)?,
                    app_id: r.get(1)?,
                    file_path: r.get(2)?,
                    sha256_before: r.get(3)?,
                    backup_rel_path: r.get(4)?,
                    reason: r.get(5)?,
                    created_at: r.get(6)?,
                })
            })
            .map_err(|e| format!("读取快照失败: {e}"))?;
        for row in rows {
            out.push(row.map_err(|e| format!("解析快照失败: {e}"))?);
        }
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at
                 FROM config_snapshots ORDER BY created_at DESC LIMIT ?1",
            )
            .map_err(|e| format!("查询快照失败: {e}"))?;
        let rows = stmt
            .query_map(params![limit_i64], |r| {
                Ok(SnapshotRecord {
                    id: r.get(0)?,
                    app_id: r.get(1)?,
                    file_path: r.get(2)?,
                    sha256_before: r.get(3)?,
                    backup_rel_path: r.get(4)?,
                    reason: r.get(5)?,
                    created_at: r.get(6)?,
                })
            })
            .map_err(|e| format!("读取快照失败: {e}"))?;
        for row in rows {
            out.push(row.map_err(|e| format!("解析快照失败: {e}"))?);
        }
    }
    Ok(out)
}

pub fn get_snapshot_conn(conn: &Connection, id: &str) -> Result<Option<SnapshotRecord>, String> {
    conn.query_row(
        "SELECT id, app_id, file_path, sha256_before, backup_rel_path, reason, created_at
         FROM config_snapshots WHERE id = ?1",
        params![id.trim()],
        |r| {
            Ok(SnapshotRecord {
                id: r.get(0)?,
                app_id: r.get(1)?,
                file_path: r.get(2)?,
                sha256_before: r.get(3)?,
                backup_rel_path: r.get(4)?,
                reason: r.get(5)?,
                created_at: r.get(6)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询快照失败: {e}"))
}

fn normalize_snapshot_path_key(raw: &str) -> String {
    let unified = raw.trim().replace('\\', "/");
    let collapsed = unified.trim_end_matches('/').to_string();
    #[cfg(windows)]
    {
        collapsed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        collapsed
    }
}

/// 按 `(app_id, 规范化 file_path)` 分组裁剪旧快照：
/// - 永久保留每个文件最早一次 `ABSENT` 快照与首份真实非 `ABSENT` 原始基线快照（绝不淘汰）；
/// - `before-restore:` 快照与常规快照配额隔离（各文件最多保留最新 10 条 `before-restore:`）；
/// - 常规快照每个文件最多保留 `MAX_SNAPSHOTS_PER_APP` 条（含基线）。
pub fn prune_old_snapshots_conn(conn: &Connection, app_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, file_path, sha256_before, backup_rel_path, reason FROM config_snapshots
             WHERE app_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )
        .map_err(|e| format!("清理旧快照查询失败: {e}"))?;
    let all_rows: Vec<(String, String, String, String, String)> = stmt
        .query_map(params![app_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })
        .map_err(|e| format!("读取旧快照失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析旧快照失败: {e}"))?;

    let mut groups: std::collections::BTreeMap<String, Vec<(String, String, String, String)>> =
        std::collections::BTreeMap::new();
    for (id, file_path, sha, rel, reason) in all_rows {
        groups
            .entry(normalize_snapshot_path_key(&file_path))
            .or_default()
            .push((id, sha, rel, reason));
    }

    let mut removed_paths = Vec::new();
    const MAX_RESTORE_SNAPSHOTS_PER_FILE: usize = 10;

    for (_norm_path, rows) in groups {
        if rows.is_empty() {
            continue;
        }
        let mut protected_ids = HashSet::new();
        // 保护首份真实非 ABSENT 快照作为永久配置基线
        if let Some((id, _, _, _)) = rows
            .iter()
            .find(|(_, sha, _, reason)| !reason.starts_with("before-restore:") && sha != "ABSENT")
        {
            protected_ids.insert(id.clone());
        }
        // 同时保留首条非 before-restore 记录（如首次即为 ABSENT 建档记录）
        if let Some((id, _, _, _)) = rows
            .iter()
            .find(|(_, _, _, reason)| !reason.starts_with("before-restore:"))
            .or_else(|| rows.first())
        {
            protected_ids.insert(id.clone());
        }

        let regular_non_baseline_cap = MAX_SNAPSHOTS_PER_APP.saturating_sub(protected_ids.len());
        let mut regular_kept = 0usize;
        let mut restore_kept = 0usize;
        for (id, _sha, rel, reason) in rows.into_iter().rev() {
            if protected_ids.contains(&id) {
                continue;
            }
            if reason.starts_with("before-restore:") {
                if restore_kept < MAX_RESTORE_SNAPSHOTS_PER_FILE {
                    restore_kept += 1;
                    continue;
                }
            } else if regular_kept < regular_non_baseline_cap {
                regular_kept += 1;
                continue;
            }
            let _ = conn.execute("DELETE FROM config_snapshots WHERE id = ?1", params![id]);
            removed_paths.push(rel);
        }
    }
    Ok(removed_paths)
}

pub fn insert_traffic_log_conn(conn: &Connection, entry: &TrafficLogEntry) -> Result<i64, String> {
    let created = if entry.created_at.is_empty() {
        now_iso()
    } else {
        entry.created_at.clone()
    };
    conn.execute(
        "INSERT INTO request_logs (
            created_at, app_id, provider_id, provider_name, model_id,
            inbound_proto, upstream_proto, status_code, ttfb_ms, total_ms,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            estimated_cost_usd, is_failover, is_official_fallback, error_code, error_summary
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
        params![
            created,
            entry.app_id,
            entry.provider_id,
            entry.provider_name,
            entry.model_id,
            entry.inbound_proto,
            entry.upstream_proto,
            i64::from(entry.status_code),
            entry.ttfb_ms,
            entry.total_ms,
            entry.input_tokens,
            entry.output_tokens,
            entry.cache_read_tokens,
            entry.cache_write_tokens,
            entry.estimated_cost_usd,
            i64::from(entry.is_failover),
            i64::from(entry.is_official_fallback),
            entry.error_code,
            entry.error_summary,
        ],
    )
    .map_err(|e| format!("写入流量日志失败: {e}"))?;
    let id = conn.last_insert_rowid();
    // 轻量裁剪超出上限的旧日志
    if id % 200 == 0 {
        let _ = conn.execute(
            "DELETE FROM request_logs WHERE id <= (SELECT COALESCE(MAX(id), 0) - ?1 FROM request_logs)",
            params![MAX_TRAFFIC_LOGS],
        );
    }
    Ok(id)
}

pub fn query_traffic_conn(
    conn: &Connection,
    app_id: Option<&str>,
    provider_id: Option<&str>,
    status_filter: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<Value, String> {
    let mut clauses = Vec::new();
    let mut bind_vals: Vec<String> = Vec::new();
    if let Some(a) = app_id.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push(format!("app_id = ?{}", bind_vals.len() + 1));
        bind_vals.push(a.to_string());
    }
    if let Some(p) = provider_id.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push(format!("provider_id = ?{}", bind_vals.len() + 1));
        bind_vals.push(p.to_string());
    }
    match status_filter.map(str::trim) {
        Some("error") => clauses.push("(status_code >= 400 OR status_code = 0)".into()),
        Some("ok") => clauses.push("(status_code >= 200 AND status_code < 400)".into()),
        Some("failover") => clauses.push("is_failover = 1".into()),
        _ => {}
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let sql = format!(
        "SELECT id, created_at, app_id, provider_id, provider_name, model_id,
                inbound_proto, upstream_proto, status_code, ttfb_ms, total_ms,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                estimated_cost_usd, is_failover, is_official_fallback, error_code, error_summary
         FROM request_logs {where_sql}
         ORDER BY id DESC LIMIT {} OFFSET {}",
        limit.clamp(1, 200),
        offset
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("查询流量日志失败: {e}"))?;
    let params_ref: Vec<&dyn rusqlite::ToSql> = bind_vals
        .iter()
        .map(|s| s as &dyn rusqlite::ToSql)
        .collect();
    let rows = stmt
        .query_map(params_ref.as_slice(), |r| {
            Ok(TrafficLogEntry {
                id: r.get(0)?,
                created_at: r.get(1)?,
                app_id: r.get(2)?,
                provider_id: r.get(3)?,
                provider_name: r.get(4)?,
                model_id: r.get(5)?,
                inbound_proto: r.get(6)?,
                upstream_proto: r.get(7)?,
                status_code: r.get::<_, i64>(8)?.clamp(0, 999) as u16,
                ttfb_ms: r.get(9)?,
                total_ms: r.get(10)?,
                input_tokens: r.get(11)?,
                output_tokens: r.get(12)?,
                cache_read_tokens: r.get(13)?,
                cache_write_tokens: r.get(14)?,
                estimated_cost_usd: r.get(15)?,
                is_failover: r.get::<_, i64>(16)? != 0,
                is_official_fallback: r.get::<_, i64>(17)? != 0,
                error_code: r.get(18)?,
                error_summary: r.get(19)?,
            })
        })
        .map_err(|e| format!("读取流量日志失败: {e}"))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| format!("解析流量日志失败: {e}"))?);
    }

    let summary = query_local_today_summary_conn(conn)?;
    Ok(json!({
        "items": items,
        "today": summary,
    }))
}

fn summarize_today_rows<P: rusqlite::Params>(
    conn: &Connection,
    where_clause: &str,
    params: P,
) -> Result<Value, String> {
    let sql = format!(
        "SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0),
            COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0),
            COALESCE(SUM(input_tokens), 0),
            COALESCE(SUM(output_tokens), 0),
            COALESCE(SUM(cache_read_tokens), 0),
            COALESCE(SUM(cache_write_tokens), 0),
            COALESCE(SUM(estimated_cost_usd), 0.0),
            COALESCE(SUM(is_failover), 0)
         FROM request_logs WHERE {where_clause}"
    );
    conn.query_row(&sql, params, |r| {
        let total: i64 = r.get(0)?;
        let ok: i64 = r.get(1)?;
        let avg_ttfb: f64 = r.get(2)?;
        let input_tokens: i64 = r.get(3)?;
        let output_tokens: i64 = r.get(4)?;
        let cache_read_tokens: i64 = r.get(5)?;
        let cache_write_tokens: i64 = r.get(6)?;
        let cost_usd: f64 = r.get(7)?;
        let failovers: i64 = r.get(8)?;
        let success_rate = if total > 0 {
            ((ok as f64 / total as f64) * 1000.0).round() / 10.0
        } else {
            100.0
        };
        Ok(json!({
            "requests": total,
            "successCount": ok,
            "successRate": success_rate,
            "avgTtfbMs": avg_ttfb.round() as i64,
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            "cacheReadTokens": cache_read_tokens,
            "cacheWriteTokens": cache_write_tokens,
            "estimatedCostUsd": (cost_usd * 10000.0).round() / 10000.0,
            "failoverCount": failovers,
        }))
    })
    .map_err(|e| format!("汇总今日流量失败: {e}"))
}

pub fn query_local_today_summary_conn(conn: &Connection) -> Result<Value, String> {
    let today_local = chrono::Local::now().date_naive();
    if let Some(naive_start) = today_local.and_hms_opt(0, 0, 0) {
        if let Some(local_start) = naive_start.and_local_timezone(chrono::Local).earliest() {
            let start_utc = local_start
                .with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let end_utc = (local_start + chrono::Duration::days(1))
                .with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            return summarize_today_rows(
                conn,
                "created_at >= ?1 AND created_at < ?2",
                params![start_utc, end_utc],
            );
        }
    }
    let fallback_prefix = chrono::Local::now().format("%Y-%m-%d").to_string();
    query_today_summary_conn(conn, &fallback_prefix)
}

pub fn query_today_summary_conn(conn: &Connection, day_prefix: &str) -> Result<Value, String> {
    let like = format!("{day_prefix}%");
    summarize_today_rows(conn, "created_at LIKE ?1", params![like])
}

pub fn list_app_preferences_conn(conn: &Connection) -> Result<Vec<AppPreferenceRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
             FROM app_preferences ORDER BY sort_order ASC, app_id ASC",
        )
        .map_err(|e| format!("查询应用偏好失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(AppPreferenceRecord {
                app_id: r.get(0)?,
                visible: r.get::<_, i64>(1)? != 0,
                pinned: r.get::<_, i64>(2)? != 0,
                custom_config_dir: r.get(3)?,
                edition: r.get(4)?,
                sort_order: r.get(5)?,
                installed_at: r.get(6)?,
                updated_at: r.get(7)?,
            })
        })
        .map_err(|e| format!("读取应用偏好失败: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析应用偏好失败: {e}"))?);
    }
    Ok(out)
}

pub fn get_app_preference_conn(
    conn: &Connection,
    app_id: &str,
) -> Result<Option<AppPreferenceRecord>, String> {
    conn.query_row(
        "SELECT app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
         FROM app_preferences WHERE app_id = ?1",
        params![app_id.trim()],
        |r| {
            Ok(AppPreferenceRecord {
                app_id: r.get(0)?,
                visible: r.get::<_, i64>(1)? != 0,
                pinned: r.get::<_, i64>(2)? != 0,
                custom_config_dir: r.get(3)?,
                edition: r.get(4)?,
                sort_order: r.get(5)?,
                installed_at: r.get(6)?,
                updated_at: r.get(7)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取单个应用偏好失败: {e}"))
}

pub fn upsert_app_preference_conn(
    conn: &Connection,
    pref: &AppPreferenceRecord,
) -> Result<(), String> {
    let updated = if pref.updated_at.is_empty() {
        now_iso()
    } else {
        pref.updated_at.clone()
    };
    let installed_at = pref.installed_at.trim();
    let sql = if installed_at.is_empty() {
        "INSERT INTO app_preferences (
            app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(app_id) DO UPDATE SET
            visible = excluded.visible,
            pinned = excluded.pinned,
            custom_config_dir = excluded.custom_config_dir,
            edition = excluded.edition,
            sort_order = excluded.sort_order,
            updated_at = excluded.updated_at"
    } else {
        "INSERT INTO app_preferences (
            app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(app_id) DO UPDATE SET
            visible = excluded.visible,
            pinned = excluded.pinned,
            custom_config_dir = excluded.custom_config_dir,
            edition = excluded.edition,
            sort_order = excluded.sort_order,
            installed_at = excluded.installed_at,
            updated_at = excluded.updated_at"
    };
    conn.execute(
        sql,
        params![
            pref.app_id.trim(),
            if pref.visible { 1 } else { 0 },
            if pref.pinned { 1 } else { 0 },
            pref.custom_config_dir.trim(),
            pref.edition.trim(),
            pref.sort_order,
            installed_at,
            updated,
        ],
    )
    .map_err(|e| format!("保存应用偏好失败: {e}"))?;
    Ok(())
}

/// 精准更新单个应用的 `installed_at`（支持写入 ISO 时间或清空为空串），不覆盖其他偏好字段
pub fn set_app_installed_at_conn(
    conn: &Connection,
    app_id: &str,
    installed_at: &str,
    default_visible: bool,
    default_sort_order: i64,
) -> Result<(), String> {
    let id = app_id.trim();
    if id.is_empty() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO app_preferences (
            app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
         ) VALUES (?1, ?2, 0, '', '', ?3, ?4, ?5)
         ON CONFLICT(app_id) DO UPDATE SET
            installed_at = excluded.installed_at,
            updated_at = excluded.updated_at",
        params![
            id,
            if default_visible { 1 } else { 0 },
            default_sort_order,
            installed_at.trim(),
            now_iso(),
        ],
    )
    .map_err(|e| format!("更新应用安装时间失败: {e}"))?;
    Ok(())
}

/// 单个事务批量重排应用顺序（仅更新 `sort_order` 与 `updated_at`，保留 `visible`/`pinned`/`custom_config_dir`/`edition`/`installed_at`）
pub fn reorder_app_preferences_conn(
    conn: &Connection,
    ordered_app_ids: &[String],
) -> Result<usize, String> {
    let mut seen = HashSet::new();
    let mut clean_ids: Vec<&str> = Vec::with_capacity(ordered_app_ids.len());
    for raw in ordered_app_ids {
        let id = raw.trim();
        if !id.is_empty() && seen.insert(id) {
            clean_ids.push(id);
        }
    }
    if clean_ids.is_empty() {
        return Ok(0);
    }
    let ts = now_iso();
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启批量排序事务失败: {e}"))?;
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO app_preferences (
                    app_id, visible, pinned, custom_config_dir, edition, sort_order, installed_at, updated_at
                 ) VALUES (?1, 1, 0, '', '', ?2, '', ?3)
                 ON CONFLICT(app_id) DO UPDATE SET
                    sort_order = excluded.sort_order,
                    updated_at = excluded.updated_at",
            )
            .map_err(|e| format!("准备批量排序语句失败: {e}"))?;
        for (idx, id) in clean_ids.iter().enumerate() {
            let sort_order = (idx as i64 + 1) * 10;
            stmt.execute(params![*id, sort_order, &ts])
                .map_err(|e| format!("更新应用 {id} 排序失败: {e}"))?;
        }
    }
    tx.commit()
        .map_err(|e| format!("提交批量排序事务失败: {e}"))?;
    Ok(clean_ids.len())
}

fn parse_str_vec_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn parse_str_map_json(raw: &str) -> std::collections::BTreeMap<String, String> {
    serde_json::from_str::<std::collections::BTreeMap<String, String>>(raw).unwrap_or_default()
}

pub fn list_mcp_servers_conn(conn: &Connection) -> Result<Vec<McpServerRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, transport, command, args_json, env_json, url, headers_json,
                    enabled_apps_json, description, tags_json, updated_at
             FROM mcp_servers ORDER BY name ASC, id ASC",
        )
        .map_err(|e| format!("查询 MCP 列表失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            let args_raw: String = r.get(4)?;
            let env_raw: String = r.get(5)?;
            let headers_raw: String = r.get(7)?;
            let enabled_raw: String = r.get(8)?;
            let tags_raw: String = r.get(10)?;
            Ok(McpServerRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                transport: r.get(2)?,
                command: r.get(3)?,
                args: parse_str_vec_json(&args_raw),
                env: parse_str_map_json(&env_raw),
                url: r.get(6)?,
                headers: parse_str_map_json(&headers_raw),
                enabled_apps: parse_str_vec_json(&enabled_raw),
                description: r.get(9)?,
                tags: parse_str_vec_json(&tags_raw),
                updated_at: r.get(11)?,
            })
        })
        .map_err(|e| format!("读取 MCP 列表失败: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析 MCP 列表失败: {e}"))?);
    }
    Ok(out)
}

pub fn get_mcp_server_conn(conn: &Connection, id: &str) -> Result<Option<McpServerRecord>, String> {
    conn.query_row(
        "SELECT id, name, transport, command, args_json, env_json, url, headers_json,
                enabled_apps_json, description, tags_json, updated_at
         FROM mcp_servers WHERE id = ?1",
        params![id.trim()],
        |r| {
            let args_raw: String = r.get(4)?;
            let env_raw: String = r.get(5)?;
            let headers_raw: String = r.get(7)?;
            let enabled_raw: String = r.get(8)?;
            let tags_raw: String = r.get(10)?;
            Ok(McpServerRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                transport: r.get(2)?,
                command: r.get(3)?,
                args: parse_str_vec_json(&args_raw),
                env: parse_str_map_json(&env_raw),
                url: r.get(6)?,
                headers: parse_str_map_json(&headers_raw),
                enabled_apps: parse_str_vec_json(&enabled_raw),
                description: r.get(9)?,
                tags: parse_str_vec_json(&tags_raw),
                updated_at: r.get(11)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取 MCP 配置失败: {e}"))
}

pub fn upsert_mcp_server_conn(conn: &Connection, rec: &McpServerRecord) -> Result<(), String> {
    let updated = if rec.updated_at.is_empty() {
        now_iso()
    } else {
        rec.updated_at.clone()
    };
    conn.execute(
        "INSERT INTO mcp_servers (
            id, name, transport, command, args_json, env_json, url, headers_json,
            enabled_apps_json, description, tags_json, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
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
            updated_at = excluded.updated_at",
        params![
            rec.id.trim(),
            rec.name.trim(),
            rec.transport.trim(),
            rec.command.trim(),
            serde_json::to_string(&rec.args).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&rec.env).unwrap_or_else(|_| "{}".into()),
            rec.url.trim(),
            serde_json::to_string(&rec.headers).unwrap_or_else(|_| "{}".into()),
            serde_json::to_string(&rec.enabled_apps).unwrap_or_else(|_| "[]".into()),
            rec.description.trim(),
            serde_json::to_string(&rec.tags).unwrap_or_else(|_| "[]".into()),
            updated,
        ],
    )
    .map_err(|e| format!("保存 MCP 服务器失败: {e}"))?;
    Ok(())
}

pub fn delete_mcp_server_conn(conn: &Connection, id: &str) -> Result<bool, String> {
    let n = conn
        .execute("DELETE FROM mcp_servers WHERE id = ?1", params![id.trim()])
        .map_err(|e| format!("删除 MCP 服务器失败: {e}"))?;
    Ok(n > 0)
}

pub fn list_prompt_presets_conn(conn: &Connection) -> Result<Vec<PromptPresetRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, description, content, target_apps_json, active_apps_json, updated_at
             FROM prompt_presets ORDER BY updated_at DESC, name ASC",
        )
        .map_err(|e| format!("查询 Prompt 预设失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            let target_raw: String = r.get(4)?;
            let active_raw: String = r.get(5)?;
            Ok(PromptPresetRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                content: r.get(3)?,
                target_apps: parse_str_vec_json(&target_raw),
                active_apps: parse_str_vec_json(&active_raw),
                updated_at: r.get(6)?,
            })
        })
        .map_err(|e| format!("读取 Prompt 预设失败: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析 Prompt 预设失败: {e}"))?);
    }
    Ok(out)
}

pub fn get_prompt_preset_conn(
    conn: &Connection,
    id: &str,
) -> Result<Option<PromptPresetRecord>, String> {
    conn.query_row(
        "SELECT id, name, description, content, target_apps_json, active_apps_json, updated_at
         FROM prompt_presets WHERE id = ?1",
        params![id.trim()],
        |r| {
            let target_raw: String = r.get(4)?;
            let active_raw: String = r.get(5)?;
            Ok(PromptPresetRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                content: r.get(3)?,
                target_apps: parse_str_vec_json(&target_raw),
                active_apps: parse_str_vec_json(&active_raw),
                updated_at: r.get(6)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取单个 Prompt 预设失败: {e}"))
}

pub fn upsert_prompt_preset_conn(
    conn: &Connection,
    rec: &PromptPresetRecord,
) -> Result<(), String> {
    let updated = if rec.updated_at.is_empty() {
        now_iso()
    } else {
        rec.updated_at.clone()
    };
    conn.execute(
        "INSERT INTO prompt_presets (
            id, name, description, content, target_apps_json, active_apps_json, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            content = excluded.content,
            target_apps_json = excluded.target_apps_json,
            active_apps_json = excluded.active_apps_json,
            updated_at = excluded.updated_at",
        params![
            rec.id.trim(),
            rec.name.trim(),
            rec.description.trim(),
            rec.content,
            serde_json::to_string(&rec.target_apps).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&rec.active_apps).unwrap_or_else(|_| "[]".into()),
            updated,
        ],
    )
    .map_err(|e| format!("保存 Prompt 预设失败: {e}"))?;
    Ok(())
}

pub fn delete_prompt_preset_conn(conn: &Connection, id: &str) -> Result<bool, String> {
    let n = conn
        .execute(
            "DELETE FROM prompt_presets WHERE id = ?1",
            params![id.trim()],
        )
        .map_err(|e| format!("删除 Prompt 预设失败: {e}"))?;
    Ok(n > 0)
}

pub fn list_skill_registry_conn(conn: &Connection) -> Result<Vec<SkillRegistryRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, slug, name, description, source_type, source_url, store_rel_path,
                    enabled_apps_json, install_mode, updated_at
             FROM skill_registry ORDER BY name ASC, slug ASC",
        )
        .map_err(|e| format!("查询 Skills 注册表失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            let enabled_raw: String = r.get(7)?;
            Ok(SkillRegistryRecord {
                id: r.get(0)?,
                slug: r.get(1)?,
                name: r.get(2)?,
                description: r.get(3)?,
                source_type: r.get(4)?,
                source_url: r.get(5)?,
                store_rel_path: r.get(6)?,
                enabled_apps: parse_str_vec_json(&enabled_raw),
                install_mode: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })
        .map_err(|e| format!("读取 Skills 注册表失败: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析 Skills 注册表失败: {e}"))?);
    }
    Ok(out)
}

pub fn get_skill_by_slug_conn(
    conn: &Connection,
    slug: &str,
) -> Result<Option<SkillRegistryRecord>, String> {
    conn.query_row(
        "SELECT id, slug, name, description, source_type, source_url, store_rel_path,
                enabled_apps_json, install_mode, updated_at
         FROM skill_registry WHERE slug = ?1 OR id = ?1",
        params![slug.trim()],
        |r| {
            let enabled_raw: String = r.get(7)?;
            Ok(SkillRegistryRecord {
                id: r.get(0)?,
                slug: r.get(1)?,
                name: r.get(2)?,
                description: r.get(3)?,
                source_type: r.get(4)?,
                source_url: r.get(5)?,
                store_rel_path: r.get(6)?,
                enabled_apps: parse_str_vec_json(&enabled_raw),
                install_mode: r.get(8)?,
                updated_at: r.get(9)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取单个 Skill 记录失败: {e}"))
}

pub fn upsert_skill_registry_conn(
    conn: &Connection,
    rec: &SkillRegistryRecord,
) -> Result<(), String> {
    let updated = if rec.updated_at.is_empty() {
        now_iso()
    } else {
        rec.updated_at.clone()
    };
    let clean_id = rec.id.trim();
    let clean_slug = rec.slug.trim();
    let enabled_json = serde_json::to_string(&rec.enabled_apps).unwrap_or_else(|_| "[]".into());

    // 先按 id/slug 原子查找与合并，消除 (id PRIMARY KEY, slug UNIQUE) 双唯一键交叉冲突
    conn.execute_batch("SAVEPOINT sp_upsert_skill_registry;")
        .map_err(|e| format!("开启 Skill 事务失败: {e}"))?;
    let res = (|| -> Result<(), String> {
        let by_id: Option<String> = conn
            .query_row(
                "SELECT id FROM skill_registry WHERE id = ?1",
                params![clean_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查询 Skill 主键失败: {e}"))?;
        let by_slug: Option<String> = conn
            .query_row(
                "SELECT id FROM skill_registry WHERE slug = ?1",
                params![clean_slug],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查询 Skill slug 失败: {e}"))?;

        if let Some(ref slug_owner_id) = by_slug {
            if by_id.as_deref() == Some(clean_id) && slug_owner_id != clean_id {
                // 两行分别占用了 id 与 slug：先移走旧 slug 占位行再更新同 id 行
                conn.execute(
                    "DELETE FROM skill_registry WHERE id = ?1",
                    params![slug_owner_id],
                )
                .map_err(|e| format!("合并冲突 Skill 记录失败: {e}"))?;
            }
        }

        if by_id.is_some() {
            conn.execute(
                "UPDATE skill_registry SET
                    slug = ?1, name = ?2, description = ?3, source_type = ?4, source_url = ?5,
                    store_rel_path = ?6, enabled_apps_json = ?7, install_mode = ?8, updated_at = ?9
                 WHERE id = ?10",
                params![
                    clean_slug,
                    rec.name.trim(),
                    rec.description.trim(),
                    rec.source_type.trim(),
                    rec.source_url.trim(),
                    rec.store_rel_path.trim(),
                    enabled_json,
                    rec.install_mode.trim(),
                    updated,
                    clean_id,
                ],
            )
            .map_err(|e| format!("更新 Skill 注册记录失败: {e}"))?;
        } else if by_slug.is_some() {
            conn.execute(
                "UPDATE skill_registry SET
                    name = ?1, description = ?2, source_type = ?3, source_url = ?4,
                    store_rel_path = ?5, enabled_apps_json = ?6, install_mode = ?7, updated_at = ?8
                 WHERE slug = ?9",
                params![
                    rec.name.trim(),
                    rec.description.trim(),
                    rec.source_type.trim(),
                    rec.source_url.trim(),
                    rec.store_rel_path.trim(),
                    enabled_json,
                    rec.install_mode.trim(),
                    updated,
                    clean_slug,
                ],
            )
            .map_err(|e| format!("更新 Skill 注册记录失败: {e}"))?;
        } else {
            conn.execute(
                "INSERT INTO skill_registry (
                    id, slug, name, description, source_type, source_url, store_rel_path,
                    enabled_apps_json, install_mode, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    clean_id,
                    clean_slug,
                    rec.name.trim(),
                    rec.description.trim(),
                    rec.source_type.trim(),
                    rec.source_url.trim(),
                    rec.store_rel_path.trim(),
                    enabled_json,
                    rec.install_mode.trim(),
                    updated,
                ],
            )
            .map_err(|e| format!("保存 Skill 注册记录失败: {e}"))?;
        }
        Ok(())
    })();
    match res {
        Ok(()) => {
            conn.execute_batch("RELEASE SAVEPOINT sp_upsert_skill_registry;")
                .map_err(|e| format!("提交 Skill 事务失败: {e}"))?;
            Ok(())
        }
        Err(err) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO SAVEPOINT sp_upsert_skill_registry; RELEASE SAVEPOINT sp_upsert_skill_registry;",
            );
            Err(err)
        }
    }
}

pub fn delete_skill_registry_conn(conn: &Connection, slug_or_id: &str) -> Result<bool, String> {
    let n = conn
        .execute(
            "DELETE FROM skill_registry WHERE slug = ?1 OR id = ?1",
            params![slug_or_id.trim()],
        )
        .map_err(|e| format!("删除 Skill 注册记录失败: {e}"))?;
    Ok(n > 0)
}

pub fn get_meta_json_conn(conn: &Connection, key: &str) -> Result<Option<Value>, String> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| format!("读取 meta({key}) 失败: {e}"))?;
    Ok(raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()))
}

pub fn set_meta_json_conn(conn: &Connection, key: &str, value: &Value) -> Result<(), String> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value.to_string()],
    )
    .map_err(|e| format!("写入 meta({key}) 失败: {e}"))?;
    Ok(())
}

pub fn list_model_pricing_conn(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, updated_at
             FROM model_pricing ORDER BY model_pattern ASC",
        )
        .map_err(|e| format!("查询模型定价失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "modelPattern": r.get::<_, String>(0)?,
                "inputPerMtok": r.get::<_, f64>(1)?,
                "outputPerMtok": r.get::<_, f64>(2)?,
                "cacheReadPerMtok": r.get::<_, f64>(3)?,
                "cacheWritePerMtok": r.get::<_, f64>(4)?,
                "updatedAt": r.get::<_, String>(5)?,
            }))
        })
        .map_err(|e| format!("读取模型定价失败: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析模型定价失败: {e}"))?);
    }
    Ok(out)
}

pub fn upsert_model_pricing_conn(
    conn: &Connection,
    pattern: &str,
    input_per_mtok: f64,
    output_per_mtok: f64,
    cache_read_per_mtok: f64,
    cache_write_per_mtok: f64,
) -> Result<(), String> {
    let pat = pattern.trim().to_ascii_lowercase();
    if pat.is_empty() {
        return Err("模型匹配前缀不能为空".into());
    }
    conn.execute(
        "INSERT INTO model_pricing (model_pattern, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(model_pattern) DO UPDATE SET
           input_per_mtok = excluded.input_per_mtok,
           output_per_mtok = excluded.output_per_mtok,
           cache_read_per_mtok = excluded.cache_read_per_mtok,
           cache_write_per_mtok = excluded.cache_write_per_mtok,
           updated_at = excluded.updated_at",
        params![
            pat,
            input_per_mtok.max(0.0),
            output_per_mtok.max(0.0),
            cache_read_per_mtok.max(0.0),
            cache_write_per_mtok.max(0.0),
            now_iso(),
        ],
    )
    .map_err(|e| format!("保存模型定价失败: {e}"))?;
    Ok(())
}

pub fn delete_model_pricing_conn(conn: &Connection, pattern: &str) -> Result<bool, String> {
    let n = conn
        .execute(
            "DELETE FROM model_pricing WHERE model_pattern = ?1",
            params![pattern.trim().to_ascii_lowercase()],
        )
        .map_err(|e| format!("删除模型定价失败: {e}"))?;
    Ok(n > 0)
}

pub fn query_traffic_analytics_conn(conn: &Connection, days: i64) -> Result<Value, String> {
    query_traffic_analytics_for_app_conn(conn, days, None)
}

pub fn query_traffic_analytics_for_app_conn(
    conn: &Connection,
    days: i64,
    app_id: Option<&str>,
) -> Result<Value, String> {
    let span = days.clamp(1, 3650);
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(span - 1))
        .format("%Y-%m-%d")
        .to_string();
    let filter_app = app_id.unwrap_or("").trim();

    let summary = conn
        .query_row(
            "SELECT
                COUNT(*),
                COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN status_code >= 400 OR status_code = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(is_failover), 0),
                COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0.0),
                COALESCE(AVG(CASE WHEN total_ms > 0 THEN total_ms END), 0.0),
                COALESCE(SUM(input_tokens), 0),
                COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(cache_read_tokens), 0),
                COALESCE(SUM(cache_write_tokens), 0),
                COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM request_logs
             WHERE substr(created_at, 1, 10) >= ?1
               AND (?2 = '' OR app_id = ?2)",
            params![cutoff, filter_app],
            |r| {
                let total: i64 = r.get(0)?;
                let ok_count: i64 = r.get(1)?;
                let err_count: i64 = r.get(2)?;
                let failovers: i64 = r.get(3)?;
                let avg_ttfb: f64 = r.get(4)?;
                let avg_total: f64 = r.get(5)?;
                let input_tokens: i64 = r.get(6)?;
                let output_tokens: i64 = r.get(7)?;
                let cache_read_tokens: i64 = r.get(8)?;
                let cache_write_tokens: i64 = r.get(9)?;
                let cost_usd: f64 = r.get(10)?;
                let success_rate = if total > 0 {
                    ((ok_count as f64 / total as f64) * 1000.0).round() / 10.0
                } else {
                    100.0
                };
                let cache_denom = input_tokens + cache_read_tokens;
                let cache_hit_rate = if cache_denom > 0 {
                    ((cache_read_tokens as f64 / cache_denom as f64) * 1000.0).round() / 10.0
                } else {
                    0.0
                };
                Ok(json!({
                    "requests": total,
                    "successCount": ok_count,
                    "errorCount": err_count,
                    "successRate": success_rate,
                    "failoverCount": failovers,
                    "avgTtfbMs": avg_ttfb.round() as i64,
                    "avgTotalMs": avg_total.round() as i64,
                    "inputTokens": input_tokens,
                    "outputTokens": output_tokens,
                    "cacheReadTokens": cache_read_tokens,
                    "cacheWriteTokens": cache_write_tokens,
                    "cacheHitRate": cache_hit_rate,
                    "estimatedCostUsd": (cost_usd * 10000.0).round() / 10000.0,
                }))
            },
        )
        .map_err(|e| format!("查询流量汇总失败: {e}"))?;

    let mut daily_stmt = conn
        .prepare(
            "SELECT substr(created_at, 1, 10) AS day,
                    COUNT(*) AS reqs,
                    COALESCE(SUM(CASE WHEN status_code >= 400 OR status_code = 0 THEN 1 ELSE 0 END), 0) AS errs,
                    COALESCE(SUM(input_tokens), 0),
                    COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(cache_read_tokens), 0),
                    COALESCE(SUM(cache_write_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM request_logs
             WHERE substr(created_at, 1, 10) >= ?1
               AND (?2 = '' OR app_id = ?2)
             GROUP BY day ORDER BY day ASC",
        )
        .map_err(|e| format!("查询每日统计失败: {e}"))?;
    let daily: Vec<Value> = daily_stmt
        .query_map(params![cutoff, filter_app], |r| {
            let err_cnt: i64 = r.get(2)?;
            Ok(json!({
                "day": r.get::<_, String>(0)?,
                "requests": r.get::<_, i64>(1)?,
                "errors": err_cnt,
                "errorCount": err_cnt,
                "inputTokens": r.get::<_, i64>(3)?,
                "outputTokens": r.get::<_, i64>(4)?,
                "cacheReadTokens": r.get::<_, i64>(5)?,
                "cacheWriteTokens": r.get::<_, i64>(6)?,
                "costUsd": (r.get::<_, f64>(7)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut app_stmt = conn
        .prepare(
            "SELECT app_id, COUNT(*), COALESCE(SUM(input_tokens + output_tokens), 0), COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM request_logs WHERE substr(created_at, 1, 10) >= ?1
               AND (?2 = '' OR app_id = ?2)
             GROUP BY app_id ORDER BY SUM(estimated_cost_usd) DESC, COUNT(*) DESC LIMIT 12",
        )
        .map_err(|e| format!("按工具统计失败: {e}"))?;
    let by_app: Vec<Value> = app_stmt
        .query_map(params![cutoff, filter_app], |r| {
            Ok(json!({
                "appId": r.get::<_, String>(0)?,
                "requests": r.get::<_, i64>(1)?,
                "tokens": r.get::<_, i64>(2)?,
                "costUsd": (r.get::<_, f64>(3)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut prov_stmt = conn
        .prepare(
            "SELECT provider_id,
                    MAX(provider_name),
                    COUNT(*),
                    COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0),
                    COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0.0),
                    COALESCE(SUM(input_tokens), 0),
                    COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM request_logs WHERE substr(created_at, 1, 10) >= ?1
               AND (?2 = '' OR app_id = ?2)
             GROUP BY provider_id ORDER BY SUM(estimated_cost_usd) DESC, COUNT(*) DESC LIMIT 12",
        )
        .map_err(|e| format!("按线路统计失败: {e}"))?;
    let by_provider: Vec<Value> = prov_stmt
        .query_map(params![cutoff, filter_app], |r| {
            let prov_id: String = r.get(0)?;
            let prov_name_raw: String = r.get(1)?;
            let prov_name = if prov_name_raw.is_empty() {
                prov_id.clone()
            } else {
                prov_name_raw
            };
            Ok(json!({
                "providerId": prov_id,
                "providerName": prov_name,
                "requests": r.get::<_, i64>(2)?,
                "successCount": r.get::<_, i64>(3)?,
                "avgTtfbMs": r.get::<_, f64>(4)?.round() as i64,
                "inputTokens": r.get::<_, i64>(5)?,
                "outputTokens": r.get::<_, i64>(6)?,
                "costUsd": (r.get::<_, f64>(7)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut model_stmt = conn
        .prepare(
            "SELECT COALESCE(NULLIF(TRIM(model_id), ''), 'unknown') AS model_key,
                    COUNT(*),
                    COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(input_tokens), 0),
                    COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(cache_read_tokens), 0),
                    COALESCE(SUM(cache_write_tokens), 0),
                    COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0.0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM request_logs
             WHERE substr(created_at, 1, 10) >= ?1
               AND (?2 = '' OR app_id = ?2)
             GROUP BY model_key
             ORDER BY SUM(estimated_cost_usd) DESC, COUNT(*) DESC
             LIMIT 20",
        )
        .map_err(|e| format!("按模型统计失败: {e}"))?;
    let by_model: Vec<Value> = model_stmt
        .query_map(params![cutoff, filter_app], |r| {
            Ok(json!({
                "modelId": r.get::<_, String>(0)?,
                "requests": r.get::<_, i64>(1)?,
                "successCount": r.get::<_, i64>(2)?,
                "inputTokens": r.get::<_, i64>(3)?,
                "outputTokens": r.get::<_, i64>(4)?,
                "cacheReadTokens": r.get::<_, i64>(5)?,
                "cacheWriteTokens": r.get::<_, i64>(6)?,
                "avgTtfbMs": r.get::<_, f64>(7)?.round() as i64,
                "costUsd": (r.get::<_, f64>(8)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let prefs = get_meta_json_conn(conn, "pricing_prefs")?
        .unwrap_or_else(|| json!({ "currency": "USD", "cnyRate": 7.25 }));

    Ok(json!({
        "days": span,
        "summary": summary,
        "daily": daily,
        "byApp": by_app,
        "byProvider": by_provider,
        "byModel": by_model,
        "currency": prefs.get("currency").and_then(Value::as_str).unwrap_or("USD"),
        "cnyRate": prefs.get("cnyRate").and_then(Value::as_f64).unwrap_or(7.25),
    }))
}

#[derive(Debug, Clone, Default)]
pub struct SessionUsageFileMeta {
    pub file_path: String,
    pub app_id: String,
    pub project: String,
    pub session_id: String,
    pub mtime_ms: i64,
    pub file_size: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct SessionUsageDailyRow {
    pub file_path: String,
    pub day: String,
    pub app_id: String,
    pub model_id: String,
    pub project: String,
    pub turns: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub estimated_cost_usd: f64,
}

/// 读取已缓存的会话文件 `(mtime_ms, file_size)` 指纹表，实现增量跳过
pub fn list_session_usage_files_map_conn(
    conn: &Connection,
) -> Result<std::collections::HashMap<String, (i64, i64)>, String> {
    let mut stmt = conn
        .prepare("SELECT file_path, mtime_ms, file_size FROM session_usage_files")
        .map_err(|e| format!("读取会话用量索引失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, i64>(1)?, r.get::<_, i64>(2)?),
            ))
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(Result::ok).collect())
}

/// 单事务批量替换变更文件的会话日汇总并清理磁盘已删除文件
pub fn commit_session_usage_batch_conn(
    conn: &Connection,
    updates: &[(SessionUsageFileMeta, Vec<SessionUsageDailyRow>)],
    removed_paths: &[String],
) -> Result<(), String> {
    if updates.is_empty() && removed_paths.is_empty() {
        return Ok(());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启会话用量事务失败: {e}"))?;
    {
        let mut del_daily = tx
            .prepare("DELETE FROM session_usage_daily WHERE file_path = ?1")
            .map_err(|e| e.to_string())?;
        let mut del_file = tx
            .prepare("DELETE FROM session_usage_files WHERE file_path = ?1")
            .map_err(|e| e.to_string())?;
        let mut upsert_file = tx
            .prepare(
                "INSERT INTO session_usage_files (file_path, app_id, project, session_id, mtime_ms, file_size, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(file_path) DO UPDATE SET
                   app_id=excluded.app_id,
                   project=excluded.project,
                   session_id=excluded.session_id,
                   mtime_ms=excluded.mtime_ms,
                   file_size=excluded.file_size,
                   updated_at=excluded.updated_at",
            )
            .map_err(|e| e.to_string())?;
        let mut insert_daily = tx
            .prepare(
                "INSERT INTO session_usage_daily (
                    file_path, day, app_id, model_id, project, turns,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated_cost_usd
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            )
            .map_err(|e| e.to_string())?;

        for path in removed_paths {
            del_daily
                .execute(params![path])
                .map_err(|e| e.to_string())?;
            del_file.execute(params![path]).map_err(|e| e.to_string())?;
        }
        let ts = now_iso();
        for (meta, rows) in updates {
            del_daily
                .execute(params![meta.file_path])
                .map_err(|e| e.to_string())?;
            upsert_file
                .execute(params![
                    meta.file_path,
                    meta.app_id,
                    meta.project,
                    meta.session_id,
                    meta.mtime_ms,
                    meta.file_size,
                    if meta.updated_at.is_empty() {
                        &ts
                    } else {
                        &meta.updated_at
                    },
                ])
                .map_err(|e| e.to_string())?;
            for row in rows {
                let row_fp = if row.file_path.is_empty() {
                    &meta.file_path
                } else {
                    &row.file_path
                };
                insert_daily
                    .execute(params![
                        row_fp,
                        row.day,
                        row.app_id,
                        row.model_id,
                        row.project,
                        row.turns,
                        row.input_tokens,
                        row.output_tokens,
                        row.cache_read_tokens,
                        row.cache_write_tokens,
                        row.reasoning_tokens,
                        row.estimated_cost_usd,
                    ])
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    tx.commit()
        .map_err(|e| format!("提交会话用量事务失败: {e}"))?;
    Ok(())
}

/// 统一用量聚合查询：支持 `"sessions"`（离线全工具会话）、`"router"`（本地路由日志）或 `"auto"`（有路由日志时优先路由否则回落会话）
pub fn query_usage_rollup_conn(
    conn: &Connection,
    days: i64,
    source: &str,
    app_id: Option<&str>,
) -> Result<Value, String> {
    let span = days.clamp(1, 3650);
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(span - 1))
        .format("%Y-%m-%d")
        .to_string();
    let heatmap_cutoff = (chrono::Utc::now() - chrono::Duration::days(364))
        .format("%Y-%m-%d")
        .to_string();
    let filter_app = app_id.unwrap_or("").trim();

    let session_files: i64 = conn
        .query_row("SELECT COUNT(*) FROM session_usage_files", [], |r| r.get(0))
        .unwrap_or(0);
    let session_turns: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(turns), 0) FROM session_usage_daily",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let router_requests: i64 = conn
        .query_row("SELECT COUNT(*) FROM request_logs", [], |r| r.get(0))
        .unwrap_or(0);

    let resolved_source = match source.trim() {
        "sessions" => "sessions",
        "router" => "router",
        _ => {
            if router_requests > 0 {
                "router"
            } else {
                "sessions"
            }
        }
    };

    let rollup_meta = json!({
        "sessionFiles": session_files,
        "sessionTurns": session_turns,
        "routerRequests": router_requests,
    });

    if resolved_source == "router" {
        let mut base = query_traffic_analytics_for_app_conn(conn, span, app_id)?;
        let mut hm_stmt = conn
            .prepare(
                "SELECT substr(created_at, 1, 10) AS day,
                        COUNT(*) AS reqs,
                        COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0),
                        COALESCE(SUM(estimated_cost_usd), 0.0)
                 FROM request_logs
                 WHERE substr(created_at, 1, 10) >= ?1
                   AND (?2 = '' OR app_id = ?2)
                 GROUP BY day ORDER BY day ASC",
            )
            .map_err(|e| format!("查询路由热力图失败: {e}"))?;
        let heatmap: Vec<Value> = hm_stmt
            .query_map(params![heatmap_cutoff, filter_app], |r| {
                let reqs: i64 = r.get(1)?;
                Ok(json!({
                    "day": r.get::<_, String>(0)?,
                    "turns": reqs,
                    "requests": reqs,
                    "totalTokens": r.get::<_, i64>(2)?,
                    "costUsd": (r.get::<_, f64>(3)? * 10000.0).round() / 10000.0,
                }))
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        base["resolvedSource"] = json!("router");
        base["heatmap"] = json!(heatmap);
        base["byProject"] = json!([]);
        base["rollupMeta"] = rollup_meta;
        return Ok(base);
    }

    let summary = conn
        .query_row(
            "SELECT
                COALESCE(SUM(turns), 0),
                COUNT(DISTINCT day),
                COALESCE(SUM(input_tokens), 0),
                COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(cache_read_tokens), 0),
                COALESCE(SUM(cache_write_tokens), 0),
                COALESCE(SUM(reasoning_tokens), 0),
                COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM session_usage_daily
             WHERE day >= ?1 AND (?2 = '' OR app_id = ?2)",
            params![cutoff, filter_app],
            |r| {
                let turns: i64 = r.get(0)?;
                let active_days: i64 = r.get(1)?;
                let input_tokens: i64 = r.get(2)?;
                let output_tokens: i64 = r.get(3)?;
                let cache_read_tokens: i64 = r.get(4)?;
                let cache_write_tokens: i64 = r.get(5)?;
                let reasoning_tokens: i64 = r.get(6)?;
                let cost_usd: f64 = r.get(7)?;
                let total_tokens = input_tokens
                    + output_tokens
                    + cache_read_tokens
                    + cache_write_tokens
                    + reasoning_tokens;
                let cache_denom = input_tokens + cache_read_tokens;
                let cache_hit_rate = if cache_denom > 0 {
                    ((cache_read_tokens as f64 / cache_denom as f64) * 1000.0).round() / 10.0
                } else {
                    0.0
                };
                Ok(json!({
                    "requests": turns,
                    "turns": turns,
                    "activeDays": active_days,
                    "successCount": turns,
                    "errorCount": 0,
                    "successRate": 100.0,
                    "failoverCount": 0,
                    "avgTtfbMs": 0,
                    "avgTotalMs": 0,
                    "inputTokens": input_tokens,
                    "outputTokens": output_tokens,
                    "cacheReadTokens": cache_read_tokens,
                    "cacheWriteTokens": cache_write_tokens,
                    "reasoningTokens": reasoning_tokens,
                    "totalTokens": total_tokens,
                    "cacheHitRate": cache_hit_rate,
                    "estimatedCostUsd": (cost_usd * 10000.0).round() / 10000.0,
                }))
            },
        )
        .map_err(|e| format!("汇总离线会话用量失败: {e}"))?;

    let mut daily_stmt = conn
        .prepare(
            "SELECT day,
                    COALESCE(SUM(turns), 0),
                    COALESCE(SUM(input_tokens), 0),
                    COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(cache_read_tokens), 0),
                    COALESCE(SUM(cache_write_tokens), 0),
                    COALESCE(SUM(reasoning_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM session_usage_daily
             WHERE day >= ?1 AND (?2 = '' OR app_id = ?2)
             GROUP BY day ORDER BY day ASC",
        )
        .map_err(|e| format!("查询会话每日统计失败: {e}"))?;
    let daily: Vec<Value> = daily_stmt
        .query_map(params![cutoff, filter_app], |r| {
            let turns: i64 = r.get(1)?;
            Ok(json!({
                "day": r.get::<_, String>(0)?,
                "requests": turns,
                "turns": turns,
                "errors": 0,
                "errorCount": 0,
                "inputTokens": r.get::<_, i64>(2)?,
                "outputTokens": r.get::<_, i64>(3)?,
                "cacheReadTokens": r.get::<_, i64>(4)?,
                "cacheWriteTokens": r.get::<_, i64>(5)?,
                "reasoningTokens": r.get::<_, i64>(6)?,
                "costUsd": (r.get::<_, f64>(7)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut hm_stmt = conn
        .prepare(
            "SELECT day,
                    COALESCE(SUM(turns), 0),
                    COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM session_usage_daily
             WHERE day >= ?1 AND (?2 = '' OR app_id = ?2)
             GROUP BY day ORDER BY day ASC",
        )
        .map_err(|e| format!("查询 365 天热力图失败: {e}"))?;
    let heatmap: Vec<Value> = hm_stmt
        .query_map(params![heatmap_cutoff, filter_app], |r| {
            let turns: i64 = r.get(1)?;
            Ok(json!({
                "day": r.get::<_, String>(0)?,
                "turns": turns,
                "requests": turns,
                "totalTokens": r.get::<_, i64>(2)?,
                "costUsd": (r.get::<_, f64>(3)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut app_stmt = conn
        .prepare(
            "SELECT app_id,
                    COALESCE(SUM(turns), 0),
                    COALESCE(SUM(input_tokens + output_tokens + reasoning_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM session_usage_daily
             WHERE day >= ?1 AND (?2 = '' OR app_id = ?2)
             GROUP BY app_id
             ORDER BY SUM(estimated_cost_usd) DESC, SUM(input_tokens + output_tokens) DESC
             LIMIT 16",
        )
        .map_err(|e| format!("按工具统计会话用量失败: {e}"))?;
    let by_app: Vec<Value> = app_stmt
        .query_map(params![cutoff, filter_app], |r| {
            let turns: i64 = r.get(1)?;
            Ok(json!({
                "appId": r.get::<_, String>(0)?,
                "requests": turns,
                "turns": turns,
                "tokens": r.get::<_, i64>(2)?,
                "costUsd": (r.get::<_, f64>(3)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut model_stmt = conn
        .prepare(
            "SELECT COALESCE(NULLIF(TRIM(model_id), ''), 'unknown') AS model_key,
                    COALESCE(SUM(turns), 0),
                    COALESCE(SUM(input_tokens), 0),
                    COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(cache_read_tokens), 0),
                    COALESCE(SUM(cache_write_tokens), 0),
                    COALESCE(SUM(reasoning_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM session_usage_daily
             WHERE day >= ?1 AND (?2 = '' OR app_id = ?2)
             GROUP BY model_key
             ORDER BY SUM(estimated_cost_usd) DESC, SUM(input_tokens + output_tokens) DESC
             LIMIT 24",
        )
        .map_err(|e| format!("按模型统计会话用量失败: {e}"))?;
    let by_model: Vec<Value> = model_stmt
        .query_map(params![cutoff, filter_app], |r| {
            let turns: i64 = r.get(1)?;
            Ok(json!({
                "modelId": r.get::<_, String>(0)?,
                "requests": turns,
                "turns": turns,
                "successCount": turns,
                "inputTokens": r.get::<_, i64>(2)?,
                "outputTokens": r.get::<_, i64>(3)?,
                "cacheReadTokens": r.get::<_, i64>(4)?,
                "cacheWriteTokens": r.get::<_, i64>(5)?,
                "reasoningTokens": r.get::<_, i64>(6)?,
                "avgTtfbMs": 0,
                "costUsd": (r.get::<_, f64>(7)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut proj_stmt = conn
        .prepare(
            "SELECT COALESCE(NULLIF(TRIM(project), ''), 'unknown') AS proj_key,
                    COALESCE(SUM(turns), 0),
                    COALESCE(SUM(input_tokens + output_tokens + reasoning_tokens), 0),
                    COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM session_usage_daily
             WHERE day >= ?1 AND (?2 = '' OR app_id = ?2)
             GROUP BY proj_key
             ORDER BY SUM(estimated_cost_usd) DESC, SUM(input_tokens + output_tokens) DESC
             LIMIT 12",
        )
        .map_err(|e| format!("按项目统计会话用量失败: {e}"))?;
    let by_project: Vec<Value> = proj_stmt
        .query_map(params![cutoff, filter_app], |r| {
            let turns: i64 = r.get(1)?;
            Ok(json!({
                "project": r.get::<_, String>(0)?,
                "turns": turns,
                "requests": turns,
                "tokens": r.get::<_, i64>(2)?,
                "costUsd": (r.get::<_, f64>(3)? * 10000.0).round() / 10000.0,
            }))
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    let prefs = get_meta_json_conn(conn, "pricing_prefs")?
        .unwrap_or_else(|| json!({ "currency": "USD", "cnyRate": 7.25 }));

    Ok(json!({
        "days": span,
        "resolvedSource": "sessions",
        "summary": summary,
        "daily": daily,
        "heatmap": heatmap,
        "byApp": by_app,
        "byProvider": [],
        "byModel": by_model,
        "byProject": by_project,
        "rollupMeta": rollup_meta,
        "currency": prefs.get("currency").and_then(Value::as_str).unwrap_or("USD"),
        "cnyRate": prefs.get("cnyRate").and_then(Value::as_f64).unwrap_or(7.25),
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OfficialAccountRecord {
    pub id: String,
    pub service: String,
    pub label: String,
    pub handle: String,
    pub credential_path: String,
    pub snapshot_json: Value,
    pub is_active: bool,
    pub notes: String,
    pub plan_tier: String,
    pub tags: Vec<String>,
    pub quota: Value,
    pub quota_updated_at: String,
    pub pinned: bool,
    pub updated_at: String,
}

impl Default for OfficialAccountRecord {
    fn default() -> Self {
        Self {
            id: String::new(),
            service: String::new(),
            label: String::new(),
            handle: String::new(),
            credential_path: String::new(),
            snapshot_json: json!({}),
            is_active: false,
            notes: String::new(),
            plan_tier: String::new(),
            tags: Vec::new(),
            quota: json!({}),
            quota_updated_at: String::new(),
            pinned: false,
            updated_at: String::new(),
        }
    }
}

fn decode_official_account_row(
    conn: &Connection,
    r: &rusqlite::Row<'_>,
) -> Result<OfficialAccountRecord, rusqlite::Error> {
    let snap_raw: String = r.get(5)?;
    let tags_raw: String = r.get(9)?;
    let quota_raw: String = r.get(10)?;
    Ok(OfficialAccountRecord {
        id: r.get(0)?,
        service: r.get(1)?,
        label: r.get(2)?,
        handle: r.get(3)?,
        credential_path: r.get(4)?,
        snapshot_json: super::vault::unseal_json_for_conn(conn, &snap_raw),
        is_active: r.get::<_, i64>(6)? != 0,
        notes: r.get(7)?,
        plan_tier: r.get(8)?,
        tags: serde_json::from_str::<Vec<String>>(&tags_raw).unwrap_or_default(),
        quota: serde_json::from_str::<Value>(&quota_raw).unwrap_or_else(|_| json!({})),
        quota_updated_at: r.get(11)?,
        pinned: r.get::<_, i64>(12)? != 0,
        updated_at: r.get(13)?,
    })
}

pub fn list_official_accounts_conn(
    conn: &Connection,
    service: Option<&str>,
) -> Result<Vec<OfficialAccountRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, service, label, handle, credential_path, snapshot_json, is_active, notes,
                    plan_tier, tags_json, quota_json, quota_updated_at, pinned, updated_at
             FROM official_accounts
             WHERE (?1 = '' OR service = ?1)
             ORDER BY pinned DESC, is_active DESC, updated_at DESC",
        )
        .map_err(|e| format!("查询官方账号列表失败: {e}"))?;
    let filter = service.unwrap_or("").trim();
    let rows = stmt
        .query_map(params![filter], |r| decode_official_account_row(conn, r))
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub fn get_official_account_conn(
    conn: &Connection,
    id: &str,
) -> Result<Option<OfficialAccountRecord>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, service, label, handle, credential_path, snapshot_json, is_active, notes,
                    plan_tier, tags_json, quota_json, quota_updated_at, pinned, updated_at
             FROM official_accounts WHERE id = ?1",
        )
        .map_err(|e| format!("读取官方账号失败: {e}"))?;
    stmt.query_row(params![id], |r| decode_official_account_row(conn, r))
        .optional()
        .map_err(|e| e.to_string())
}

pub fn upsert_official_account_conn(
    conn: &Connection,
    rec: &OfficialAccountRecord,
) -> Result<(), String> {
    let ts = if rec.updated_at.is_empty() {
        now_iso()
    } else {
        rec.updated_at.clone()
    };
    let snap_str = super::vault::seal_json_for_conn(conn, &rec.snapshot_json);
    let tags_str = serde_json::to_string(&rec.tags).unwrap_or_else(|_| "[]".into());
    let quota_str = serde_json::to_string(&rec.quota).unwrap_or_else(|_| "{}".into());
    conn.execute(
        "INSERT INTO official_accounts (
            id, service, label, handle, credential_path, snapshot_json, is_active, notes,
            plan_tier, tags_json, quota_json, quota_updated_at, pinned, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(id) DO UPDATE SET
           service=excluded.service,
           label=excluded.label,
           handle=excluded.handle,
           credential_path=excluded.credential_path,
           snapshot_json=excluded.snapshot_json,
           is_active=excluded.is_active,
           notes=excluded.notes,
           plan_tier=CASE WHEN excluded.plan_tier != '' THEN excluded.plan_tier ELSE official_accounts.plan_tier END,
           tags_json=CASE WHEN excluded.tags_json != '[]' THEN excluded.tags_json ELSE official_accounts.tags_json END,
           quota_json=CASE WHEN excluded.quota_updated_at != '' THEN excluded.quota_json ELSE official_accounts.quota_json END,
           quota_updated_at=CASE WHEN excluded.quota_updated_at != '' THEN excluded.quota_updated_at ELSE official_accounts.quota_updated_at END,
           pinned=excluded.pinned,
           updated_at=excluded.updated_at",
        params![
            rec.id,
            rec.service,
            rec.label,
            rec.handle,
            rec.credential_path,
            snap_str,
            if rec.is_active { 1 } else { 0 },
            rec.notes,
            rec.plan_tier.trim(),
            tags_str,
            quota_str,
            rec.quota_updated_at.trim(),
            if rec.pinned { 1 } else { 0 },
            ts
        ],
    )
    .map_err(|e| format!("保存官方账号失败: {e}"))?;
    Ok(())
}

pub fn update_official_account_meta_conn(
    conn: &Connection,
    id: &str,
    label: Option<&str>,
    plan_tier: Option<&str>,
    tags: Option<&[String]>,
    pinned: Option<bool>,
    notes: Option<&str>,
) -> Result<Option<OfficialAccountRecord>, String> {
    let Some(mut rec) = get_official_account_conn(conn, id.trim())? else {
        return Ok(None);
    };
    if let Some(l) = label.map(str::trim).filter(|s| !s.is_empty()) {
        rec.label = l.to_string();
    }
    if let Some(pt) = plan_tier {
        rec.plan_tier = pt.trim().to_string();
    }
    if let Some(ts) = tags {
        rec.tags = ts
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
    }
    if let Some(p) = pinned {
        rec.pinned = p;
    }
    if let Some(n) = notes {
        rec.notes = n.trim().to_string();
    }
    rec.updated_at = now_iso();
    upsert_official_account_conn(conn, &rec)?;
    get_official_account_conn(conn, &rec.id)
}

pub fn update_official_account_quota_conn(
    conn: &Connection,
    id: &str,
    quota_json: &Value,
    quota_updated_at: &str,
) -> Result<bool, String> {
    let quota_str = serde_json::to_string(quota_json).unwrap_or_else(|_| "{}".into());
    let n = conn
        .execute(
            "UPDATE official_accounts SET quota_json = ?1, quota_updated_at = ?2 WHERE id = ?3",
            params![quota_str, quota_updated_at.trim(), id.trim()],
        )
        .map_err(|e| format!("更新官方账号额度缓存失败: {e}"))?;
    Ok(n > 0)
}

pub fn set_active_official_account_conn(
    conn: &Connection,
    service: &str,
    active_id: &str,
) -> Result<(), String> {
    let ts = now_iso();
    conn.execute(
        "UPDATE official_accounts SET is_active = CASE WHEN id = ?2 THEN 1 ELSE 0 END, updated_at = ?3 WHERE service = ?1",
        params![service, active_id, ts],
    )
    .map_err(|e| format!("更新官方账号激活态失败: {e}"))?;
    Ok(())
}

pub fn delete_official_account_conn(conn: &Connection, id: &str) -> Result<bool, String> {
    let trimmed = id.trim();
    if let Some(prev) = get_official_account_conn(conn, trimmed)? {
        archive_to_recycle_bin_conn(
            conn,
            "official_account",
            &prev.id,
            &prev.label,
            &serde_json::to_value(&prev).unwrap_or_else(|_| json!({})),
        )?;
    }
    let n = conn
        .execute(
            "DELETE FROM official_accounts WHERE id = ?1",
            params![trimmed],
        )
        .map_err(|e| format!("删除官方账号失败: {e}"))?;
    Ok(n > 0)
}

/// 读取全局出站代理配置，并构建遵循代理策略的 reqwest 客户端
pub fn get_outbound_proxy_conn(conn: &Connection) -> Result<Value, String> {
    Ok(
        get_meta_json_conn(conn, "outbound_proxy")?.unwrap_or_else(|| {
            json!({
                "enabled": false,
                "url": "",
                "noProxy": "localhost,127.0.0.1,::1",
            })
        }),
    )
}

pub fn build_http_client_with_proxy(
    conn: &Connection,
    timeout_secs: u64,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(12))
        .timeout(std::time::Duration::from_secs(timeout_secs.max(5)));
    if let Ok(cfg) = get_outbound_proxy_conn(conn) {
        let enabled = cfg.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        let url = cfg
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if enabled && !url.is_empty() {
            if url.starts_with("socks5://") || url.starts_with("socks5h://") {
                return Err(
                    "桌面端 Rust 传输层当前原生支持 http:// 与 https:// 出站代理；若使用 Clash/V2Ray 请填写其 HTTP 代理端口（如 http://127.0.0.1:7890）"
                        .into(),
                );
            }
            let mut proxy =
                reqwest::Proxy::all(&url).map_err(|e| format!("出站代理地址无效: {e}"))?;
            if let Some(no_proxy) = cfg
                .get("noProxy")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                proxy = proxy.no_proxy(reqwest::NoProxy::from_string(no_proxy));
            }
            builder = builder.proxy(proxy);
        }
    }
    builder
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppInstanceRecord {
    pub id: String,
    pub app_id: String,
    pub name: String,
    pub profile_dir: String,
    pub provider_id: String,
    pub model_id: String,
    pub route_mode: String,
    pub extra_args: Vec<String>,
    pub extra_env: BTreeMap<String, String>,
    pub launch_mode: String,
    pub pinned: bool,
    pub last_pid: i64,
    pub last_started_at: String,
    pub updated_at: String,
}

impl Default for AppInstanceRecord {
    fn default() -> Self {
        Self {
            id: String::new(),
            app_id: String::new(),
            name: String::new(),
            profile_dir: String::new(),
            provider_id: String::new(),
            model_id: String::new(),
            route_mode: "direct".into(),
            extra_args: Vec::new(),
            extra_env: BTreeMap::new(),
            launch_mode: "terminal".into(),
            pinned: false,
            last_pid: 0,
            last_started_at: String::new(),
            updated_at: String::new(),
        }
    }
}

fn row_to_app_instance(row: &rusqlite::Row<'_>) -> Result<AppInstanceRecord, rusqlite::Error> {
    let extra_args_raw: String = row.get(7)?;
    let extra_env_raw: String = row.get(8)?;
    let extra_args: Vec<String> = serde_json::from_str::<Vec<String>>(&extra_args_raw)
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let extra_env: BTreeMap<String, String> =
        serde_json::from_str::<BTreeMap<String, String>>(&extra_env_raw).unwrap_or_default();
    Ok(AppInstanceRecord {
        id: row.get(0)?,
        app_id: row.get(1)?,
        name: row.get(2)?,
        profile_dir: row.get(3)?,
        provider_id: row.get(4)?,
        model_id: row.get(5)?,
        route_mode: row.get(6)?,
        extra_args,
        extra_env,
        launch_mode: row.get(9)?,
        pinned: row.get::<_, i64>(10)? != 0,
        last_pid: row.get(11)?,
        last_started_at: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

pub fn list_app_instances_conn(
    conn: &Connection,
    app_id: Option<&str>,
) -> Result<Vec<AppInstanceRecord>, String> {
    let aid = app_id.unwrap_or("").trim().to_string();
    let mut out = Vec::new();
    if aid.is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT id, app_id, name, profile_dir, provider_id, model_id, route_mode, \
                 extra_args_json, extra_env_json, launch_mode, pinned, last_pid, last_started_at, updated_at \
                 FROM app_instances ORDER BY pinned DESC, updated_at DESC, id ASC",
            )
            .map_err(|e| format!("查询多开实例失败: {e}"))?;
        let rows = stmt
            .query_map([], row_to_app_instance)
            .map_err(|e| format!("读取多开实例失败: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("解析多开实例失败: {e}"))?);
        }
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, app_id, name, profile_dir, provider_id, model_id, route_mode, \
                 extra_args_json, extra_env_json, launch_mode, pinned, last_pid, last_started_at, updated_at \
                 FROM app_instances WHERE app_id = ?1 ORDER BY pinned DESC, updated_at DESC, id ASC",
            )
            .map_err(|e| format!("查询多开实例失败: {e}"))?;
        let rows = stmt
            .query_map(params![aid], row_to_app_instance)
            .map_err(|e| format!("读取多开实例失败: {e}"))?;
        for r in rows {
            out.push(r.map_err(|e| format!("解析多开实例失败: {e}"))?);
        }
    }
    Ok(out)
}

pub fn get_app_instance_conn(
    conn: &Connection,
    id: &str,
) -> Result<Option<AppInstanceRecord>, String> {
    let key = id.trim();
    if key.is_empty() {
        return Ok(None);
    }
    conn.query_row(
        "SELECT id, app_id, name, profile_dir, provider_id, model_id, route_mode, \
         extra_args_json, extra_env_json, launch_mode, pinned, last_pid, last_started_at, updated_at \
         FROM app_instances WHERE id = ?1",
        params![key],
        row_to_app_instance,
    )
    .optional()
    .map_err(|e| format!("读取多开实例失败: {e}"))
}

pub fn upsert_app_instance_conn(
    conn: &Connection,
    input: &AppInstanceRecord,
) -> Result<AppInstanceRecord, String> {
    let id = input.id.trim().to_string();
    let app_id = input.app_id.trim().to_string();
    let name = input.name.trim().to_string();
    let profile_dir = input.profile_dir.trim().to_string();
    if id.is_empty() || app_id.is_empty() || name.is_empty() || profile_dir.is_empty() {
        return Err("实例记录缺少必填字段（id / appId / name / profileDir）".into());
    }
    let route_mode = match input.route_mode.trim() {
        "router" => "router",
        "aggregate" => "aggregate",
        _ => "direct",
    }
    .to_string();
    let launch_mode = if input.launch_mode.trim() == "gui" {
        "gui".to_string()
    } else {
        "terminal".to_string()
    };
    let updated_at = if input.updated_at.trim().is_empty() {
        now_iso()
    } else {
        input.updated_at.trim().to_string()
    };
    let extra_args: Vec<String> = input
        .extra_args
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let extra_env: BTreeMap<String, String> = input
        .extra_env
        .iter()
        .map(|(k, v)| (k.trim().to_string(), v.clone()))
        .filter(|(k, _)| !k.is_empty())
        .collect();
    let rec = AppInstanceRecord {
        id,
        app_id,
        name,
        profile_dir,
        provider_id: input.provider_id.trim().to_string(),
        model_id: input.model_id.trim().to_string(),
        route_mode,
        extra_args,
        extra_env,
        launch_mode,
        pinned: input.pinned,
        last_pid: input.last_pid.max(0),
        last_started_at: input.last_started_at.clone(),
        updated_at,
    };
    conn.execute(
        "INSERT INTO app_instances (
            id, app_id, name, profile_dir, provider_id, model_id, route_mode,
            extra_args_json, extra_env_json, launch_mode, pinned, last_pid, last_started_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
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
            updated_at = excluded.updated_at",
        params![
            rec.id,
            rec.app_id,
            rec.name,
            rec.profile_dir,
            rec.provider_id,
            rec.model_id,
            rec.route_mode,
            serde_json::to_string(&rec.extra_args).unwrap_or_else(|_| "[]".into()),
            serde_json::to_string(&rec.extra_env).unwrap_or_else(|_| "{}".into()),
            rec.launch_mode,
            if rec.pinned { 1_i64 } else { 0_i64 },
            rec.last_pid,
            rec.last_started_at,
            rec.updated_at,
        ],
    )
    .map_err(|e| format!("保存多开实例失败: {e}"))?;
    Ok(rec)
}

pub fn delete_app_instance_conn(conn: &Connection, id: &str) -> Result<bool, String> {
    let key = id.trim();
    if key.is_empty() {
        return Ok(false);
    }
    if let Some(prev) = get_app_instance_conn(conn, key)? {
        archive_to_recycle_bin_conn(
            conn,
            "app_instance",
            &prev.id,
            &prev.name,
            &serde_json::to_value(&prev).unwrap_or_else(|_| json!({})),
        )?;
    }
    let n = conn
        .execute("DELETE FROM app_instances WHERE id = ?1", params![key])
        .map_err(|e| format!("删除多开实例失败: {e}"))?;
    Ok(n > 0)
}

pub fn archive_to_recycle_bin_conn(
    conn: &Connection,
    entity_type: &str,
    entity_id: &str,
    label: &str,
    payload: &Value,
) -> Result<String, String> {
    let recycle_id = format!("rec-{}-{}", entity_type.trim(), random_hex_token(6));
    let deleted_dt = chrono::Utc::now();
    let expires_dt = deleted_dt + chrono::Duration::days(30);
    let deleted_at = deleted_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let expires_at = expires_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let sealed_payload = super::vault::seal_json_for_conn(conn, payload);
    let clean_label = if label.trim().is_empty() {
        entity_id.trim().to_string()
    } else {
        label.trim().to_string()
    };
    conn.execute(
        "INSERT INTO recycle_bin (id, entity_type, entity_id, label, payload_json, deleted_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            recycle_id,
            entity_type.trim(),
            entity_id.trim(),
            clean_label,
            sealed_payload,
            deleted_at,
            expires_at,
        ],
    )
    .map_err(|e| format!("归档回收站失败: {e}"))?;
    Ok(recycle_id)
}

pub fn list_recycle_bin_conn(conn: &Connection) -> Result<Vec<Value>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, entity_type, entity_id, label, deleted_at, expires_at
             FROM recycle_bin
             ORDER BY deleted_at DESC, id ASC",
        )
        .map_err(|e| format!("查询回收站失败: {e}"))?;
    let now = chrono::Utc::now();
    let rows = stmt
        .query_map([], |r| {
            let id: String = r.get(0)?;
            let entity_type: String = r.get(1)?;
            let entity_id: String = r.get(2)?;
            let label: String = r.get(3)?;
            let deleted_at: String = r.get(4)?;
            let expires_at: String = r.get(5)?;
            Ok((id, entity_type, entity_id, label, deleted_at, expires_at))
        })
        .map_err(|e| format!("读取回收站失败: {e}"))?;
    let mut items = Vec::new();
    for item in rows {
        let (id, entity_type, entity_id, label, deleted_at, expires_at) =
            item.map_err(|e| format!("解析回收站记录失败: {e}"))?;
        let exp_dt = chrono::DateTime::parse_from_rfc3339(&expires_at)
            .map(|d| d.with_timezone(&chrono::Utc))
            .unwrap_or(now);
        let secs_left = (exp_dt - now).num_seconds();
        let days_remaining = if secs_left <= 0 {
            0
        } else {
            (secs_left + 86399) / 86400
        };
        items.push(json!({
            "id": id,
            "entityType": entity_type,
            "entityId": entity_id,
            "label": label,
            "deletedAt": deleted_at,
            "expiresAt": expires_at,
            "daysRemaining": days_remaining,
            "expired": secs_left <= 0,
            "summary": format!("{entity_type} · {entity_id}"),
        }));
    }
    Ok(items)
}

pub fn restore_recycle_item_conn(conn: &Connection, id: &str) -> Result<Value, String> {
    let key = id.trim();
    if key.is_empty() {
        return Err("回收站项目 ID 不能为空".into());
    }
    let row: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT entity_type, entity_id, label, payload_json FROM recycle_bin WHERE id = ?1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("读取回收站项目失败: {e}"))?;
    let (entity_type, entity_id, label, payload_raw) =
        row.ok_or_else(|| format!("回收站项目不存在: {key}"))?;
    let payload = super::vault::unseal_json_for_conn(conn, &payload_raw);

    match entity_type.as_str() {
        "provider" => {
            let mut rec: ProviderRecord = serde_json::from_value(payload)
                .map_err(|e| format!("解析渠道备份数据失败: {e}"))?;
            rec.updated_at = now_iso();
            upsert_provider_conn(conn, &rec)?;
        }
        "official_account" => {
            let mut rec: OfficialAccountRecord = serde_json::from_value(payload)
                .map_err(|e| format!("解析官方账号备份数据失败: {e}"))?;
            let has_active_other = list_official_accounts_conn(conn, Some(&rec.service))?
                .into_iter()
                .any(|a| a.is_active && a.id != rec.id);
            if has_active_other {
                rec.is_active = false;
            }
            rec.updated_at = now_iso();
            upsert_official_account_conn(conn, &rec)?;
        }
        "app_instance" => {
            let mut rec: AppInstanceRecord = serde_json::from_value(payload)
                .map_err(|e| format!("解析多开实例备份数据失败: {e}"))?;
            rec.last_pid = 0;
            rec.updated_at = now_iso();
            upsert_app_instance_conn(conn, &rec)?;
        }
        other => return Err(format!("暂不支持恢复的回收站类型: {other}")),
    }
    conn.execute("DELETE FROM recycle_bin WHERE id = ?1", params![key])
        .map_err(|e| format!("清理已恢复的回收站记录失败: {e}"))?;
    Ok(json!({
        "ok": true,
        "id": key,
        "entityType": entity_type,
        "entityId": entity_id,
        "label": label,
    }))
}

pub fn purge_recycle_bin_conn(
    conn: &Connection,
    id: Option<&str>,
    expired_only: bool,
    all: bool,
) -> Result<Value, String> {
    let key = id.unwrap_or("").trim();
    let purged = if !key.is_empty() {
        conn.execute("DELETE FROM recycle_bin WHERE id = ?1", params![key])
            .map_err(|e| format!("清理指定回收站项目失败: {e}"))?
    } else if expired_only {
        let now = now_iso();
        conn.execute(
            "DELETE FROM recycle_bin WHERE expires_at <= ?1",
            params![now],
        )
        .map_err(|e| format!("清理过期回收站项目失败: {e}"))?
    } else if all {
        conn.execute("DELETE FROM recycle_bin", [])
            .map_err(|e| format!("清空回收站失败: {e}"))?
    } else {
        0
    };
    Ok(json!({
        "ok": true,
        "purged": purged,
    }))
}

pub fn update_app_instance_runtime_conn(
    conn: &Connection,
    id: &str,
    last_pid: i64,
    last_started_at: &str,
) -> Result<bool, String> {
    let key = id.trim();
    if key.is_empty() {
        return Ok(false);
    }
    let pid = last_pid.max(0);
    let started = last_started_at.trim();
    let n = if started.is_empty() {
        conn.execute(
            "UPDATE app_instances SET last_pid = ?1 WHERE id = ?2",
            params![pid, key],
        )
    } else {
        conn.execute(
            "UPDATE app_instances SET last_pid = ?1, last_started_at = ?2 WHERE id = ?3",
            params![pid, started, key],
        )
    }
    .map_err(|e| format!("更新多开实例运行态失败: {e}"))?;
    Ok(n > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_openclaw_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-switch-db-test-{}-{}-{}",
            tag,
            std::process::id(),
            random_hex_token(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn migrates_legacy_model_channels_idempotently_and_preserves_keys() {
        let dir = temp_openclaw_dir("migrate");
        let cp_dir = dir.join("clawpanel");
        std::fs::create_dir_all(&cp_dir).unwrap();
        let legacy = json!({
            "version": 2,
            "channels": [{
                "id": "ch-openai",
                "name": "OpenAI 主站",
                "presetKey": "openai",
                "baseUrl": "https://api.openai.com/v1/",
                "apiType": "openai-completions",
                "apiKey": "sk-secret-123456789",
                "models": [{ "id": "gpt-4o", "name": "GPT-4o" }],
                "defaultModel": "gpt-4o"
            }],
            "syncState": {
                "openclaw": { "ch-openai": { "verified": true, "hash": "abc" } }
            }
        });
        std::fs::write(
            cp_dir.join(LEGACY_CHANNELS_FILE),
            serde_json::to_string_pretty(&legacy).unwrap(),
        )
        .unwrap();

        let conn = open_db_at(&dir).unwrap();
        let list = list_providers_private_conn(&conn).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "ch-openai");
        assert_eq!(list[0].base_url, "https://api.openai.com/v1");
        assert_eq!(list[0].api_key, "sk-secret-123456789");

        // 脱敏读取绝不返回明文
        let pub_view = sanitize_provider_for_read(&list[0]);
        assert_eq!(pub_view["apiKey"], "");
        assert_eq!(pub_view["apiKeySaved"], true);
        assert_eq!(pub_view["apiKeyMask"], "sk-***6789");

        // 再次打开幂等且保留原文件作为备份
        drop(conn);
        assert!(cp_dir.join(LEGACY_CHANNELS_FILE).is_file());
        let conn2 = open_db_at(&dir).unwrap();
        assert_eq!(list_providers_private_conn(&conn2).unwrap().len(), 1);

        // __KEEP__ 哨兵保留原 Key
        let updated = normalize_provider_input(
            &json!({
                "id": "ch-openai",
                "name": "OpenAI 重命名",
                "baseUrl": "https://api.openai.com/v1",
                "protocol": "openai-completions",
                "apiKey": "__KEEP__",
                "models": [{ "id": "gpt-4o" }]
            }),
            Some(&list[0]),
            10,
        )
        .unwrap();
        assert_eq!(updated.api_key, "sk-secret-123456789");
        assert_eq!(updated.credential_version, list[0].credential_version);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn records_and_summarizes_traffic_logs() {
        let dir = temp_openclaw_dir("traffic");
        let conn = open_db_at(&dir).unwrap();
        insert_traffic_log_conn(
            &conn,
            &TrafficLogEntry {
                id: 0,
                created_at: String::new(),
                app_id: "claude-code".into(),
                provider_id: "ch-1".into(),
                provider_name: "Test".into(),
                model_id: "claude-sonnet-4-5".into(),
                inbound_proto: "anthropic-messages".into(),
                upstream_proto: "openai-completions".into(),
                status_code: 200,
                ttfb_ms: 420,
                total_ms: 1500,
                input_tokens: 1000,
                output_tokens: 500,
                cache_read_tokens: 200,
                cache_write_tokens: 50,
                estimated_cost_usd: 0.012,
                is_failover: false,
                is_official_fallback: false,
                error_code: String::new(),
                error_summary: String::new(),
            },
        )
        .unwrap();
        let res =
            query_traffic_conn(&conn, Some("claude-code"), None, Some("error"), 20, 0).unwrap();
        assert_eq!(res["items"].as_array().unwrap().len(), 0);
        let res = query_traffic_conn(&conn, Some("claude-code"), None, None, 20, 0).unwrap();
        assert_eq!(res["items"].as_array().unwrap().len(), 1);
        assert_eq!(res["today"]["requests"], 1);
        assert_eq!(res["today"]["cacheReadTokens"], 200);
        assert_eq!(res["today"]["successRate"], 100.0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn updates_balance_without_clobbering_provider_fields_and_protects_baseline_snapshot() {
        let dir = temp_openclaw_dir("balance-baseline");
        let conn = open_db_at(&dir).unwrap();
        let rec = normalize_provider_input(
            &json!({
                "id": "p-bal",
                "name": "Initial Name",
                "baseUrl": "https://api.example.com/v1",
                "apiKey": "sk-test-12345678",
                "costMultiplier": 0.5,
                "providerConfig": { "headers": { "x-custom": "keep" } },
                "models": [{ "id": "m1" }]
            }),
            None,
            10,
        )
        .unwrap();
        upsert_provider_conn(&conn, &rec).unwrap();

        // 模拟并发修改了 name/baseUrl
        let mut edited = get_provider_private_conn(&conn, "p-bal").unwrap().unwrap();
        edited.name = "Concurrent User Edit".into();
        upsert_provider_conn(&conn, &edited).unwrap();

        // 仅更新余额快照，不得覆盖 name 和 headers
        assert!(update_provider_balance_only_conn(
            &conn,
            "p-bal",
            &json!({ "ok": true, "remaining": 42.5 })
        )
        .unwrap());
        let after = get_provider_private_conn(&conn, "p-bal").unwrap().unwrap();
        assert_eq!(after.name, "Concurrent User Edit");
        assert_eq!(after.cost_multiplier, 0.5);
        assert_eq!(after.provider_config["headers"]["x-custom"], "keep");
        assert_eq!(after.provider_config["balanceSnapshot"]["remaining"], 42.5);

        // 快照基线永久保护 + 按 (app_id, file_path) 独立配额
        let base_snap = SnapshotRecord {
            id: "snap-base".into(),
            app_id: "claude-code".into(),
            file_path: "/tmp/settings.json".into(),
            sha256_before: "abc".into(),
            backup_rel_path: "claude-code/snap-base.bak".into(),
            reason: "apply:direct".into(),
            created_at: "2026-01-01T00:00:00.000Z".into(),
        };
        insert_snapshot_conn(&conn, &base_snap).unwrap();
        for i in 1..=35 {
            insert_snapshot_conn(
                &conn,
                &SnapshotRecord {
                    id: format!("snap-{i:02}"),
                    app_id: "claude-code".into(),
                    file_path: "/tmp/settings.json".into(),
                    sha256_before: "xyz".into(),
                    backup_rel_path: format!("claude-code/snap-{i:02}.bak"),
                    reason: "apply:router".into(),
                    created_at: format!("2026-01-02T00:00:{i:02}.000Z"),
                },
            )
            .unwrap();
        }
        // 其他文件（如 MCP）不应挤掉主配置文件快照
        insert_snapshot_conn(
            &conn,
            &SnapshotRecord {
                id: "snap-mcp-1".into(),
                app_id: "claude-code".into(),
                file_path: "/tmp/.claude.json".into(),
                sha256_before: "mcp".into(),
                backup_rel_path: "claude-code/snap-mcp-1.bak".into(),
                reason: "mcp:sync".into(),
                created_at: "2026-01-03T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        let pruned = prune_old_snapshots_conn(&conn, "claude-code").unwrap();
        assert_eq!(pruned.len(), 6);
        assert!(get_snapshot_conn(&conn, "snap-base").unwrap().is_some());
        assert!(get_snapshot_conn(&conn, "snap-mcp-1").unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_installed_at_column_and_reorders_preferences_atomically() {
        let dir = temp_openclaw_dir("prefs-reorder");
        let cp_dir = dir.join("clawpanel");
        std::fs::create_dir_all(&cp_dir).unwrap();
        let db_path = cp_dir.join(DB_FILE);

        // 模拟无 installed_at 列的旧版 switch.db
        {
            let legacy = Connection::open(&db_path).unwrap();
            legacy
                .execute_batch(
                    "CREATE TABLE app_preferences (
                        app_id TEXT PRIMARY KEY,
                        visible INTEGER NOT NULL DEFAULT 1,
                        pinned INTEGER NOT NULL DEFAULT 0,
                        custom_config_dir TEXT NOT NULL DEFAULT '',
                        edition TEXT NOT NULL DEFAULT '',
                        sort_order INTEGER NOT NULL DEFAULT 100,
                        updated_at TEXT NOT NULL DEFAULT ''
                    );
                    INSERT INTO app_preferences (app_id, visible, pinned, custom_config_dir, edition, sort_order, updated_at)
                    VALUES ('codex', 0, 1, '/custom/codex', 'pro', 50, '2026-01-01T00:00:00.000Z');",
                )
                .unwrap();
        }

        let conn = open_db_at(&dir).unwrap();
        let initial = get_app_preference_conn(&conn, "codex").unwrap().unwrap();
        assert_eq!(initial.installed_at, "");
        assert!(initial.pinned);
        assert!(!initial.visible);
        assert_eq!(initial.custom_config_dir, "/custom/codex");

        // 写入 installed_at 后，传入空 installed_at 的 upsert 应保留原值
        let ts = "2027-01-02T03:04:05.000Z";
        set_app_installed_at_conn(&conn, "codex", ts, true, 10).unwrap();
        assert_eq!(
            get_app_preference_conn(&conn, "codex")
                .unwrap()
                .unwrap()
                .installed_at,
            ts
        );

        upsert_app_preference_conn(
            &conn,
            &AppPreferenceRecord {
                app_id: "codex".into(),
                visible: false,
                pinned: true,
                custom_config_dir: "/custom/codex".into(),
                edition: "pro".into(),
                sort_order: 80,
                installed_at: String::new(),
                updated_at: String::new(),
            },
        )
        .unwrap();
        assert_eq!(
            get_app_preference_conn(&conn, "codex")
                .unwrap()
                .unwrap()
                .installed_at,
            ts
        );

        // 批量重排：仅更新 sort_order，保留其余字段，并去重
        let count = reorder_app_preferences_conn(
            &conn,
            &[
                "gemini-cli".into(),
                "codex".into(),
                "claude-code".into(),
                "codex".into(),
            ],
        )
        .unwrap();
        assert_eq!(count, 3);
        let codex = get_app_preference_conn(&conn, "codex").unwrap().unwrap();
        assert_eq!(codex.sort_order, 20);
        assert!(!codex.visible);
        assert!(codex.pinned);
        assert_eq!(codex.custom_config_dir, "/custom/codex");
        assert_eq!(codex.edition, "pro");
        assert_eq!(codex.installed_at, ts);
        assert_eq!(
            get_app_preference_conn(&conn, "gemini-cli")
                .unwrap()
                .unwrap()
                .sort_order,
            10
        );
        assert_eq!(
            get_app_preference_conn(&conn, "claude-code")
                .unwrap()
                .unwrap()
                .sort_order,
            30
        );

        // 显式清空 installed_at
        set_app_installed_at_conn(&conn, "codex", "", true, 20).unwrap();
        assert_eq!(
            get_app_preference_conn(&conn, "codex")
                .unwrap()
                .unwrap()
                .installed_at,
            ""
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn traffic_analytics_returns_summary_by_model_and_3650_day_window() {
        let dir = temp_openclaw_dir("analytics-2027");
        let conn = open_db_at(&dir).unwrap();

        let empty = query_traffic_analytics_conn(&conn, 3650).unwrap();
        assert_eq!(empty["days"], 3650);
        assert_eq!(empty["summary"]["requests"], 0);
        assert_eq!(empty["summary"]["cacheHitRate"], 0.0);
        assert_eq!(empty["summary"]["successRate"], 100.0);
        assert_eq!(empty["byModel"].as_array().unwrap().len(), 0);

        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        insert_traffic_log_conn(
            &conn,
            &TrafficLogEntry {
                created_at: format!("{today}T10:00:00.000Z"),
                app_id: "claude-code".into(),
                provider_id: "p1".into(),
                provider_name: "Anthropic".into(),
                model_id: "claude-sonnet-4-6".into(),
                status_code: 200,
                ttfb_ms: 400,
                total_ms: 1200,
                input_tokens: 1000,
                output_tokens: 500,
                cache_read_tokens: 3000,
                cache_write_tokens: 200,
                estimated_cost_usd: 0.05,
                ..Default::default()
            },
        )
        .unwrap();
        insert_traffic_log_conn(
            &conn,
            &TrafficLogEntry {
                created_at: format!("{today}T10:05:00.000Z"),
                app_id: "codex".into(),
                provider_id: "p2".into(),
                provider_name: "OpenAI".into(),
                model_id: "gpt-5.4".into(),
                status_code: 500,
                ttfb_ms: 800,
                total_ms: 2400,
                estimated_cost_usd: 0.01,
                is_failover: true,
                ..Default::default()
            },
        )
        .unwrap();
        insert_traffic_log_conn(
            &conn,
            &TrafficLogEntry {
                created_at: "2025-01-15T08:00:00.000Z".into(),
                app_id: "openclaw".into(),
                provider_id: "p1".into(),
                provider_name: "Anthropic".into(),
                model_id: "claude-opus-4-6".into(),
                status_code: 200,
                ttfb_ms: 600,
                total_ms: 1800,
                input_tokens: 2000,
                output_tokens: 1000,
                estimated_cost_usd: 0.12,
                ..Default::default()
            },
        )
        .unwrap();

        let day1 = query_traffic_analytics_conn(&conn, 1).unwrap();
        assert_eq!(day1["summary"]["requests"], 2);
        assert_eq!(day1["summary"]["successCount"], 1);
        assert_eq!(day1["summary"]["errorCount"], 1);
        assert_eq!(day1["summary"]["successRate"], 50.0);
        assert_eq!(day1["summary"]["failoverCount"], 1);
        assert_eq!(day1["summary"]["avgTtfbMs"], 600);
        assert_eq!(day1["summary"]["avgTotalMs"], 1800);
        assert_eq!(day1["summary"]["cacheHitRate"], 75.0);
        assert_eq!(day1["daily"][0]["errorCount"], 1);
        assert_eq!(day1["byModel"][0]["modelId"], "claude-sonnet-4-6");
        assert_eq!(day1["byProvider"][0]["successCount"], 1);
        assert_eq!(day1["byProvider"][0]["avgTtfbMs"], 400);

        let all_time = query_traffic_analytics_conn(&conn, 3650).unwrap();
        assert_eq!(all_time["summary"]["requests"], 3);
        assert_eq!(all_time["byModel"][0]["modelId"], "claude-opus-4-6");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn redteam_sync_legacy_protects_switch_channels_delete_cleans_chain_and_skill_dual_unique_merges(
    ) {
        let dir = temp_openclaw_dir("redteam-db");
        let conn = open_db_at(&dir).unwrap();

        // 1. 字符串优先级/倍率解析对等 + PRAGMA synchronous = NORMAL
        let sync_mode: i64 = conn
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sync_mode, 1);

        let p_legacy = normalize_provider_input(
            &json!({
                "id": "ch-legacy-1",
                "name": "Legacy",
                "baseUrl": "https://api.example.com/v1",
                "apiKey": "sk-leg-1",
                "priority": "25",
                "costMultiplier": "1.75",
                "providerConfig": { "balanceSnapshot": { "remaining": 99.0 } },
                "models": [{ "id": "gpt-4o" }]
            }),
            None,
            10,
        )
        .unwrap();
        assert_eq!(p_legacy.priority, 25);
        assert!((p_legacy.cost_multiplier - 1.75).abs() < 1e-6);
        upsert_provider_conn(&conn, &p_legacy).unwrap();

        let p_switch = normalize_provider_input(
            &json!({
                "id": "sw-added-1",
                "name": "Switch Hub",
                "baseUrl": "https://api.anthropic.com/v1",
                "apiKey": "sk-sw-1",
                "models": [{ "id": "claude-sonnet-4" }]
            }),
            None,
            20,
        )
        .unwrap();
        upsert_provider_conn(&conn, &p_switch).unwrap();

        // 2. write_model_channels 风格的 removable_ids 保护 Switch 新增渠道并合并保留 balanceSnapshot
        let mut removable = HashSet::new();
        removable.insert("ch-legacy-1".to_string());
        sync_legacy_channels_doc_to_db_with_options(
            &conn,
            &json!({
                "channels": [{
                    "id": "ch-legacy-1",
                    "name": "Legacy Updated",
                    "baseUrl": "https://api.example.com/v1",
                    "apiKey": "__KEEP__",
                    "models": [{ "id": "gpt-4o" }]
                }]
            }),
            Some(&removable),
        )
        .unwrap();
        assert!(get_provider_private_conn(&conn, "sw-added-1")
            .unwrap()
            .is_some());
        let leg_after = get_provider_private_conn(&conn, "ch-legacy-1")
            .unwrap()
            .unwrap();
        assert_eq!(
            leg_after.provider_config["balanceSnapshot"]["remaining"],
            99.0
        );
        assert_eq!(leg_after.priority, 25);

        // 3. delete_provider_conn 原子清理 failover_chain_json 悬空 ID
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                active_provider_id: "sw-added-1".into(),
                active_model_id: String::new(),
                tier_models: json!({}),
                failover_chain: vec!["sw-added-1".into(), "ch-legacy-1".into()],
                failover_enabled: true,
                official_fallback: false,
                last_synced_hash: String::new(),
                updated_at: String::new(),
            },
        )
        .unwrap();
        assert!(delete_provider_conn(&conn, "sw-added-1").unwrap());
        let binding = get_app_binding_conn(&conn, "claude-code").unwrap().unwrap();
        assert_eq!(binding.active_provider_id, "");
        assert_eq!(binding.failover_chain, vec!["ch-legacy-1".to_string()]);

        // 4. skill_registry (id, slug) 双唯一键变更不报错
        upsert_skill_registry_conn(
            &conn,
            &SkillRegistryRecord {
                id: "sk-1".into(),
                slug: "slug-old".into(),
                name: "Skill One".into(),
                ..Default::default()
            },
        )
        .unwrap();
        upsert_skill_registry_conn(
            &conn,
            &SkillRegistryRecord {
                id: "sk-1".into(),
                slug: "slug-new".into(),
                name: "Skill One Renamed".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let all_skills = list_skill_registry_conn(&conn).unwrap();
        assert_eq!(all_skills.len(), 1);
        assert_eq!(all_skills[0].slug, "slug-new");

        // 5. ABSENT 快照不挤掉首份真实非 ABSENT 基线快照
        insert_snapshot_conn(
            &conn,
            &SnapshotRecord {
                id: "snap-absent".into(),
                app_id: "codex".into(),
                file_path: "/tmp/codex-cfg.toml".into(),
                sha256_before: "ABSENT".into(),
                backup_rel_path: "codex/snap-absent.bak".into(),
                reason: "apply:first".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        insert_snapshot_conn(
            &conn,
            &SnapshotRecord {
                id: "snap-real-1".into(),
                app_id: "codex".into(),
                file_path: "/tmp/codex-cfg.toml".into(),
                sha256_before: "deadbeef".into(),
                backup_rel_path: "codex/snap-real-1.bak".into(),
                reason: "apply:second".into(),
                created_at: "2026-01-01T00:01:00.000Z".into(),
            },
        )
        .unwrap();
        for i in 1..=35 {
            insert_snapshot_conn(
                &conn,
                &SnapshotRecord {
                    id: format!("snap-c-{i:02}"),
                    app_id: "codex".into(),
                    file_path: "/tmp/codex-cfg.toml".into(),
                    sha256_before: format!("h-{i}"),
                    backup_rel_path: format!("codex/snap-c-{i:02}.bak"),
                    reason: "apply:update".into(),
                    created_at: format!("2026-01-02T00:00:{i:02}.000Z"),
                },
            )
            .unwrap();
        }
        let _ = prune_old_snapshots_conn(&conn, "codex").unwrap();
        assert!(get_snapshot_conn(&conn, "snap-absent").unwrap().is_some());
        assert!(get_snapshot_conn(&conn, "snap-real-1").unwrap().is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
