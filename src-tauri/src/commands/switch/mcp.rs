//! 跨工具统一 MCP 矩阵引擎（Rust 桌面端）
//!
//! 覆盖 5 种原生配置格式：
//! - `json-mcp-servers`（Claude Code / Antigravity / Cursor / Claude Desktop / Qwen / Kimi / MiniMax / Copilot / Qoder / OpenClaw）
//! - `gemini-json`（Gemini CLI，`httpUrl` 映射）
//! - `codex-toml`（Codex CLI / ChatGPT Desktop，使用 `toml_edit` 无损保留注释）
//! - `opencode-json`（OpenCode 原生 `mcp.<id>` schema）
//! - `hermes-yaml`（Hermes `config.yaml` 中 `mcp_servers` 块）
//!
//! 安全不变量：
//! - 仅增删托管的 MCP ID，永不误删用户在某工具中手写的未纳管 MCP；
//! - 多个工具映射到同一物理文件（如 Codex 与 ChatGPT 共享 `~/.codex/config.toml`）时自动按物理路径合并，防互相覆盖；
//! - 每次同步写入前先生成 SHA-256 原子快照，失败自动逆序回滚。

use super::catalog::{app_catalog, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_mcp_server_conn, get_mcp_server_conn, list_app_preferences_conn, list_mcp_servers_conn,
    upsert_mcp_server_conn, AppPreferenceRecord, McpServerRecord,
};
use super::snapshot::{capture_snapshot, restore_snapshot, unified_diff, write_text_atomic};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedMcpFile {
    pub app_ids: Vec<String>,
    pub path: String,
    pub format: String,
    pub exists: bool,
    pub changed: bool,
    #[serde(skip_serializing)]
    pub after: String,
    pub diff: String,
    pub server_count: usize,
}

fn default_home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(up) = std::env::var("USERPROFILE") {
            let trimmed = up.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    dirs::home_dir().unwrap_or_default()
}

fn canonical_path_key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

fn sanitize_mcp_id(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "mcp-server".into()
    } else {
        trimmed.to_string()
    }
}

pub fn builtin_mcp_templates() -> Value {
    json!([
        {
            "id": "context7",
            "name": "Context7 文档检索",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@upstash/context7-mcp"],
            "env": {},
            "description": "实时查询主流库与框架最新官方文档",
            "tags": ["docs", "coding"]
        },
        {
            "id": "filesystem",
            "name": "Filesystem 文件系统",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
            "env": {},
            "description": "授权读写指定目录内的本地文件",
            "tags": ["files", "official"]
        },
        {
            "id": "fetch",
            "name": "Fetch 网页抓取",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-fetch"],
            "env": {},
            "description": "抓取并转换网页正文为 Markdown",
            "tags": ["web", "official"]
        },
        {
            "id": "playwright",
            "name": "Playwright 浏览器自动化",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@playwright/mcp@latest"],
            "env": {},
            "description": "驱动浏览器进行页面调试、截图与端到端测试",
            "tags": ["browser", "qa"]
        },
        {
            "id": "github",
            "name": "GitHub 仓库与 PR",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-github"],
            "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "" },
            "description": "读取与操作 GitHub Issues、PR 与代码检索",
            "tags": ["git", "official"]
        },
        {
            "id": "sequential-thinking",
            "name": "Sequential Thinking 结构化推理",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-sequential-thinking"],
            "env": {},
            "description": "分步反思与复杂问题拆解工具",
            "tags": ["reasoning", "official"]
        },
        {
            "id": "memory",
            "name": "Memory 知识图谱记忆",
            "transport": "stdio",
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-memory"],
            "env": {},
            "description": "跨会话持久化本地知识图谱",
            "tags": ["memory", "official"]
        }
    ])
}

pub fn normalize_mcp_input(
    input: &Value,
    existing: Option<&McpServerRecord>,
) -> Result<McpServerRecord, String> {
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.map(|e| e.name.as_str()))
        .ok_or_else(|| "MCP 服务器名称不能为空".to_string())?
        .to_string();
    let raw_id = input
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| existing.map(|e| e.id.as_str()))
        .unwrap_or(&name);
    let id = sanitize_mcp_id(raw_id);

    let transport_raw = input
        .get("transport")
        .and_then(Value::as_str)
        .unwrap_or_else(|| existing.map(|e| e.transport.as_str()).unwrap_or("stdio"))
        .trim()
        .to_ascii_lowercase();
    let transport = match transport_raw.as_str() {
        "http" | "streamable-http" | "streamable_http" => "http".to_string(),
        "sse" => "sse".to_string(),
        _ => "stdio".to_string(),
    };

    let command = input
        .get("command")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.map(|e| e.command.clone()).unwrap_or_default());
    let url = input
        .get("url")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.map(|e| e.url.clone()).unwrap_or_default());

    if transport == "stdio" && command.is_empty() {
        return Err("stdio 模式必须填写启动命令（command）".into());
    }
    if transport != "stdio" && !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("HTTP / SSE 模式必须填写有效的 http(s):// 地址".into());
    }

    let args = match input.get("args") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => existing.map(|e| e.args.clone()).unwrap_or_default(),
    };
    let env = match input.get("env").and_then(Value::as_object) {
        Some(map) => map
            .iter()
            .filter(|(k, _)| !k.trim().is_empty())
            .map(|(k, v)| {
                (
                    k.trim().to_string(),
                    v.as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| v.to_string()),
                )
            })
            .collect(),
        None => existing.map(|e| e.env.clone()).unwrap_or_default(),
    };
    let headers = match input.get("headers").and_then(Value::as_object) {
        Some(map) => map
            .iter()
            .filter(|(k, _)| !k.trim().is_empty())
            .map(|(k, v)| {
                (
                    k.trim().to_string(),
                    v.as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| v.to_string()),
                )
            })
            .collect(),
        None => existing.map(|e| e.headers.clone()).unwrap_or_default(),
    };
    let mut enabled_set = BTreeSet::new();
    match input.get("enabledApps") {
        Some(Value::Array(arr)) => {
            for v in arr {
                if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if find_catalog_app(s).is_some_and(|a| a.capabilities.mcp) {
                        enabled_set.insert(s.to_string());
                    }
                }
            }
        }
        _ => {
            if let Some(prev) = existing {
                for s in &prev.enabled_apps {
                    enabled_set.insert(s.clone());
                }
            }
        }
    }
    let description = input
        .get("description")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.map(|e| e.description.clone()).unwrap_or_default());
    let tags = match input.get("tags") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect(),
        _ => existing.map(|e| e.tags.clone()).unwrap_or_default(),
    };

    Ok(McpServerRecord {
        id,
        name,
        transport,
        command,
        args,
        env,
        url,
        headers,
        enabled_apps: enabled_set.into_iter().collect(),
        description,
        tags,
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    })
}

fn encode_json_mcp_entry(rec: &McpServerRecord, gemini_style: bool) -> Value {
    let mut obj = serde_json::Map::new();
    if rec.transport == "stdio" {
        obj.insert("command".into(), json!(rec.command));
        if !rec.args.is_empty() {
            obj.insert("args".into(), json!(rec.args));
        }
        if !rec.env.is_empty() {
            obj.insert("env".into(), json!(rec.env));
        }
    } else if gemini_style {
        if rec.transport == "http" {
            obj.insert("httpUrl".into(), json!(rec.url));
        } else {
            obj.insert("url".into(), json!(rec.url));
        }
        if !rec.headers.is_empty() {
            obj.insert("headers".into(), json!(rec.headers));
        }
    } else {
        obj.insert("type".into(), json!(rec.transport));
        obj.insert("url".into(), json!(rec.url));
        if !rec.headers.is_empty() {
            obj.insert("headers".into(), json!(rec.headers));
        }
    }
    Value::Object(obj)
}

fn encode_opencode_mcp_entry(rec: &McpServerRecord) -> Value {
    let mut obj = serde_json::Map::new();
    if rec.transport == "stdio" {
        let mut cmd = vec![rec.command.clone()];
        cmd.extend(rec.args.clone());
        obj.insert("type".into(), json!("local"));
        obj.insert("command".into(), json!(cmd));
        if !rec.env.is_empty() {
            obj.insert("environment".into(), json!(rec.env));
        }
    } else {
        obj.insert("type".into(), json!("remote"));
        obj.insert("url".into(), json!(rec.url));
        if !rec.headers.is_empty() {
            obj.insert("headers".into(), json!(rec.headers));
        }
    }
    obj.insert("enabled".into(), json!(true));
    Value::Object(obj)
}

pub fn render_mcp_for_format(
    format: &str,
    source: &str,
    desired: &[McpServerRecord],
    managed_ids: &BTreeSet<String>,
) -> Result<String, String> {
    // 无目标 MCP 且文件中不存在任何托管条目时，逐字节保留原文件（不制造无意义的格式化或空块 Diff）
    if desired.is_empty() {
        let existing_ids: BTreeSet<String> = parse_mcp_from_format(format, source)
            .into_iter()
            .map(|r| r.id)
            .collect();
        if !managed_ids.iter().any(|mid| existing_ids.contains(mid)) {
            return Ok(source.to_string());
        }
    }
    match format {
        "json-mcp-servers" | "gemini-json" => {
            let trimmed = source.trim_start_matches('\u{feff}').trim();
            let mut doc = if trimmed.is_empty() {
                json!({})
            } else {
                serde_json::from_str::<Value>(trimmed)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}))
            };
            if !doc.get("mcpServers").is_some_and(Value::is_object) {
                doc["mcpServers"] = json!({});
            }
            let map = doc["mcpServers"]
                .as_object_mut()
                .expect("mcpServers object");
            let desired_ids: BTreeSet<&str> = desired.iter().map(|s| s.id.as_str()).collect();
            for mid in managed_ids {
                if !desired_ids.contains(mid.as_str()) {
                    map.remove(mid);
                }
            }
            let gemini_style = format == "gemini-json";
            for rec in desired {
                map.insert(rec.id.clone(), encode_json_mcp_entry(rec, gemini_style));
            }
            let mut out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
            out.push('\n');
            Ok(out)
        }
        "opencode-json" => {
            let trimmed = source.trim_start_matches('\u{feff}').trim();
            let mut doc = if trimmed.is_empty() {
                json!({})
            } else {
                serde_json::from_str::<Value>(trimmed)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}))
            };
            if !doc.get("mcp").is_some_and(Value::is_object) {
                doc["mcp"] = json!({});
            }
            let map = doc["mcp"].as_object_mut().expect("mcp object");
            let desired_ids: BTreeSet<&str> = desired.iter().map(|s| s.id.as_str()).collect();
            for mid in managed_ids {
                if !desired_ids.contains(mid.as_str()) {
                    map.remove(mid);
                }
            }
            for rec in desired {
                map.insert(rec.id.clone(), encode_opencode_mcp_entry(rec));
            }
            let mut out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
            out.push('\n');
            Ok(out)
        }
        "codex-toml" => {
            let mut doc = if source.trim().is_empty() {
                toml_edit::DocumentMut::new()
            } else {
                source
                    .parse::<toml_edit::DocumentMut>()
                    .map_err(|e| format!("解析 Codex config.toml 失败: {e}"))?
            };
            let desired_ids: BTreeSet<&str> = desired.iter().map(|s| s.id.as_str()).collect();
            if let Some(tbl) = doc.get_mut("mcp_servers").and_then(|v| v.as_table_mut()) {
                for mid in managed_ids {
                    if !desired_ids.contains(mid.as_str()) {
                        tbl.remove(mid);
                    }
                }
            }
            if !desired.is_empty() {
                if !doc.as_table().contains_key("mcp_servers") {
                    let mut root_tbl = toml_edit::Table::new();
                    root_tbl.set_implicit(true);
                    doc["mcp_servers"] = toml_edit::Item::Table(root_tbl);
                }
                let mcp_tbl = doc["mcp_servers"]
                    .as_table_mut()
                    .ok_or_else(|| "config.toml 中 mcp_servers 不是有效表".to_string())?;
                for rec in desired {
                    let mut sec = toml_edit::Table::new();
                    if rec.transport == "stdio" {
                        sec.insert("command", toml_edit::value(rec.command.as_str()));
                        if !rec.args.is_empty() {
                            let mut arr = toml_edit::Array::new();
                            for a in &rec.args {
                                arr.push(a.as_str());
                            }
                            sec.insert(
                                "args",
                                toml_edit::Item::Value(toml_edit::Value::Array(arr)),
                            );
                        }
                        if !rec.env.is_empty() {
                            let mut env_tbl = toml_edit::Table::new();
                            for (k, v) in &rec.env {
                                env_tbl.insert(k, toml_edit::value(v.as_str()));
                            }
                            sec.insert("env", toml_edit::Item::Table(env_tbl));
                        }
                    } else {
                        sec.insert("url", toml_edit::value(rec.url.as_str()));
                        if !rec.headers.is_empty() {
                            let mut hdr_tbl = toml_edit::Table::new();
                            for (k, v) in &rec.headers {
                                hdr_tbl.insert(k, toml_edit::value(v.as_str()));
                            }
                            sec.insert("http_headers", toml_edit::Item::Table(hdr_tbl));
                        }
                    }
                    mcp_tbl.insert(&rec.id, toml_edit::Item::Table(sec));
                }
            }
            let mut out = doc.to_string();
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            Ok(out)
        }
        "hermes-yaml" => {
            let mut root: serde_yaml::Mapping = if source.trim().is_empty() {
                serde_yaml::Mapping::new()
            } else {
                serde_yaml::from_str::<serde_yaml::Mapping>(source).unwrap_or_default()
            };
            let key = serde_yaml::Value::String("mcp_servers".into());
            let mut map = root
                .get(&key)
                .and_then(serde_yaml::Value::as_mapping)
                .cloned()
                .unwrap_or_default();
            let desired_ids: BTreeSet<&str> = desired.iter().map(|s| s.id.as_str()).collect();
            for mid in managed_ids {
                if !desired_ids.contains(mid.as_str()) {
                    map.remove(serde_yaml::Value::String(mid.clone()));
                }
            }
            for rec in desired {
                let mut entry = serde_yaml::Mapping::new();
                if rec.transport == "stdio" {
                    entry.insert(
                        serde_yaml::Value::String("command".into()),
                        serde_yaml::Value::String(rec.command.clone()),
                    );
                    if !rec.args.is_empty() {
                        entry.insert(
                            serde_yaml::Value::String("args".into()),
                            serde_yaml::Value::Sequence(
                                rec.args
                                    .iter()
                                    .map(|a| serde_yaml::Value::String(a.clone()))
                                    .collect(),
                            ),
                        );
                    }
                    if !rec.env.is_empty() {
                        let mut em = serde_yaml::Mapping::new();
                        for (k, v) in &rec.env {
                            em.insert(
                                serde_yaml::Value::String(k.clone()),
                                serde_yaml::Value::String(v.clone()),
                            );
                        }
                        entry.insert(
                            serde_yaml::Value::String("env".into()),
                            serde_yaml::Value::Mapping(em),
                        );
                    }
                } else {
                    entry.insert(
                        serde_yaml::Value::String("url".into()),
                        serde_yaml::Value::String(rec.url.clone()),
                    );
                    if !rec.headers.is_empty() {
                        let mut hm = serde_yaml::Mapping::new();
                        for (k, v) in &rec.headers {
                            hm.insert(
                                serde_yaml::Value::String(k.clone()),
                                serde_yaml::Value::String(v.clone()),
                            );
                        }
                        entry.insert(
                            serde_yaml::Value::String("headers".into()),
                            serde_yaml::Value::Mapping(hm),
                        );
                    }
                }
                map.insert(
                    serde_yaml::Value::String(rec.id.clone()),
                    serde_yaml::Value::Mapping(entry),
                );
            }
            if map.is_empty() {
                root.remove(&key);
            } else {
                root.insert(key, serde_yaml::Value::Mapping(map));
            }
            let mut out = serde_yaml::to_string(&root).map_err(|e| e.to_string())?;
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            Ok(out)
        }
        other => Err(format!("不支持的 MCP 配置格式: {other}")),
    }
}

pub fn parse_mcp_from_format(format: &str, source: &str) -> Vec<McpServerRecord> {
    let mut out = Vec::new();
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let parse_json_obj_entry = |id_raw: &str, v: &Value| -> Option<McpServerRecord> {
        let obj = v.as_object()?;
        let id = sanitize_mcp_id(id_raw);
        let cmd = obj
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let url = obj
            .get("url")
            .or_else(|| obj.get("httpUrl"))
            .or_else(|| obj.get("serverUrl"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let transport = if !cmd.is_empty() {
            "stdio".to_string()
        } else if !url.is_empty() {
            let t = obj.get("type").and_then(Value::as_str).unwrap_or(
                if obj.get("httpUrl").is_some() {
                    "http"
                } else {
                    "sse"
                },
            );
            if t == "sse" {
                "sse".into()
            } else {
                "http".into()
            }
        } else {
            return None;
        };
        let args = obj
            .get("args")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let env = obj
            .get("env")
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let headers = obj
            .get("headers")
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string()))
                    .collect()
            })
            .unwrap_or_default();
        Some(McpServerRecord {
            id: id.clone(),
            name: id_raw.trim().to_string(),
            transport,
            command: cmd,
            args,
            env,
            url,
            headers,
            enabled_apps: Vec::new(),
            description: String::new(),
            tags: vec!["imported".into()],
            updated_at: now.clone(),
        })
    };

    match format {
        "json-mcp-servers" | "gemini-json" => {
            if let Ok(doc) = serde_json::from_str::<Value>(source.trim_start_matches('\u{feff}')) {
                if let Some(map) = doc.get("mcpServers").and_then(Value::as_object) {
                    for (k, v) in map {
                        if let Some(rec) = parse_json_obj_entry(k, v) {
                            out.push(rec);
                        }
                    }
                }
            }
        }
        "opencode-json" => {
            if let Ok(doc) = serde_json::from_str::<Value>(source.trim_start_matches('\u{feff}')) {
                if let Some(map) = doc.get("mcp").and_then(Value::as_object) {
                    for (k, v) in map {
                        let Some(obj) = v.as_object() else { continue };
                        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("local");
                        if kind == "remote" {
                            let url = obj
                                .get("url")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if url.is_empty() {
                                continue;
                            }
                            let headers = obj
                                .get("headers")
                                .and_then(Value::as_object)
                                .map(|m| {
                                    m.iter()
                                        .map(|(hk, hv)| {
                                            (hk.clone(), hv.as_str().unwrap_or("").to_string())
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            out.push(McpServerRecord {
                                id: sanitize_mcp_id(k),
                                name: k.clone(),
                                transport: "http".into(),
                                command: String::new(),
                                args: Vec::new(),
                                env: BTreeMap::new(),
                                url,
                                headers,
                                enabled_apps: Vec::new(),
                                description: String::new(),
                                tags: vec!["imported".into()],
                                updated_at: now.clone(),
                            });
                        } else if let Some(cmd_arr) = obj.get("command").and_then(Value::as_array) {
                            let parts: Vec<String> = cmd_arr
                                .iter()
                                .filter_map(|x| x.as_str().map(str::to_string))
                                .collect();
                            if parts.is_empty() {
                                continue;
                            }
                            let env = obj
                                .get("environment")
                                .and_then(Value::as_object)
                                .map(|m| {
                                    m.iter()
                                        .map(|(ek, ev)| {
                                            (ek.clone(), ev.as_str().unwrap_or("").to_string())
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            out.push(McpServerRecord {
                                id: sanitize_mcp_id(k),
                                name: k.clone(),
                                transport: "stdio".into(),
                                command: parts[0].clone(),
                                args: parts[1..].to_vec(),
                                env,
                                url: String::new(),
                                headers: BTreeMap::new(),
                                enabled_apps: Vec::new(),
                                description: String::new(),
                                tags: vec!["imported".into()],
                                updated_at: now.clone(),
                            });
                        }
                    }
                }
            }
        }
        "codex-toml" => {
            if let Ok(doc) = source.parse::<toml_edit::DocumentMut>() {
                if let Some(mcp_tbl) = doc.get("mcp_servers").and_then(|v| v.as_table()) {
                    for (k, item) in mcp_tbl.iter() {
                        let Some(sec) = item.as_table() else { continue };
                        let cmd = sec
                            .get("command")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        let url = sec
                            .get("url")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        if cmd.is_empty() && url.is_empty() {
                            continue;
                        }
                        let args = sec
                            .get("args")
                            .and_then(|v| v.as_array())
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_default();
                        let env = sec
                            .get("env")
                            .and_then(|v| v.as_table())
                            .map(|t| {
                                t.iter()
                                    .filter_map(|(ek, ev)| {
                                        ev.as_str().map(|s| (ek.to_string(), s.to_string()))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let headers = sec
                            .get("http_headers")
                            .and_then(|v| v.as_table())
                            .map(|t| {
                                t.iter()
                                    .filter_map(|(hk, hv)| {
                                        hv.as_str().map(|s| (hk.to_string(), s.to_string()))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        out.push(McpServerRecord {
                            id: sanitize_mcp_id(k),
                            name: k.to_string(),
                            transport: if !cmd.is_empty() { "stdio" } else { "http" }.into(),
                            command: cmd,
                            args,
                            env,
                            url,
                            headers,
                            enabled_apps: Vec::new(),
                            description: String::new(),
                            tags: vec!["imported".into()],
                            updated_at: now.clone(),
                        });
                    }
                }
            }
        }
        "hermes-yaml" => {
            if let Ok(doc) = serde_yaml::from_str::<Value>(source) {
                if let Some(map) = doc.get("mcp_servers").and_then(Value::as_object) {
                    for (k, v) in map {
                        if let Some(rec) = parse_json_obj_entry(k, v) {
                            out.push(rec);
                        }
                    }
                }
            }
        }
        _ => {}
    }
    out
}

pub fn plan_mcp_sync_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    target_app_ids: Option<&[String]>,
    extra_removed_ids: Option<&[String]>,
) -> Result<Vec<PlannedMcpFile>, String> {
    let servers = list_mcp_servers_conn(conn)?;
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();

    let mut managed_ids: BTreeSet<String> = servers.iter().map(|s| s.id.clone()).collect();
    if let Some(removed) = extra_removed_ids {
        for r in removed {
            if !r.trim().is_empty() {
                managed_ids.insert(r.trim().to_string());
            }
        }
    }

    let filter: Option<BTreeSet<&str>> = target_app_ids
        .filter(|v| !v.is_empty())
        .map(|v| v.iter().map(String::as_str).collect());

    // 按物理文件路径分组，避免 codex 与 chatgpt 共享同一 ~/.codex/config.toml 时互相覆盖
    struct FileGroup {
        path: PathBuf,
        format: String,
        app_ids: Vec<String>,
        desired_ids: BTreeSet<String>,
    }
    let mut groups: BTreeMap<String, FileGroup> = BTreeMap::new();

    for meta in app_catalog() {
        if !meta.capabilities.mcp || meta.mcp_format == "none" {
            continue;
        }
        if let Some(f) = filter.as_ref() {
            if !f.contains(meta.id.as_str()) {
                continue;
            }
        }
        let pref = prefs.get(&meta.id);
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, pref)?;
        let Some(mcp_path) = paths.mcp_file else {
            continue;
        };
        let enabled_here: Vec<&McpServerRecord> = servers
            .iter()
            .filter(|s| s.enabled_apps.iter().any(|a| a == &meta.id))
            .collect();

        // 若目标文件不存在且没有任何启用的 MCP，跳过避免空建目录
        if !mcp_path.is_file() && enabled_here.is_empty() {
            continue;
        }

        let key = canonical_path_key(&mcp_path);
        let entry = groups.entry(key).or_insert_with(|| FileGroup {
            path: mcp_path.clone(),
            format: meta.mcp_format.clone(),
            app_ids: Vec::new(),
            desired_ids: BTreeSet::new(),
        });
        entry.app_ids.push(meta.id.clone());
        for s in enabled_here {
            entry.desired_ids.insert(s.id.clone());
        }
    }

    let server_map: HashMap<&str, &McpServerRecord> =
        servers.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut planned = Vec::new();
    for group in groups.into_values() {
        let before = std::fs::read_to_string(&group.path).unwrap_or_default();
        let desired: Vec<McpServerRecord> = group
            .desired_ids
            .iter()
            .filter_map(|id| server_map.get(id.as_str()).map(|r| (*r).clone()))
            .collect();
        let after = render_mcp_for_format(&group.format, &before, &desired, &managed_ids)?;
        let label = group
            .path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("mcp");
        let diff = unified_diff(label, &before, &after);
        planned.push(PlannedMcpFile {
            app_ids: group.app_ids,
            path: group.path.to_string_lossy().into_owned(),
            format: group.format,
            exists: group.path.is_file(),
            changed: before != after,
            after,
            diff,
            server_count: desired.len(),
        });
    }
    Ok(planned)
}

pub fn apply_mcp_sync_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    target_app_ids: Option<&[String]>,
    extra_removed_ids: Option<&[String]>,
) -> Result<Value, String> {
    let plan = plan_mcp_sync_in(
        conn,
        home_dir,
        openclaw_dir,
        target_app_ids,
        extra_removed_ids,
    )?;
    let mut snapshots = Vec::new();
    let mut written = Vec::new();

    let res: Result<(), String> = (|| {
        for item in &plan {
            if !item.changed {
                continue;
            }
            let target = PathBuf::from(&item.path);
            let owner_app = item.app_ids.first().map(String::as_str).unwrap_or("mcp");
            let snap = capture_snapshot(conn, openclaw_dir, owner_app, &target, "mcp:sync")?;
            snapshots.push(snap);
            write_text_atomic(&target, &item.after, false)?;
            let readback = std::fs::read_to_string(&target)
                .map_err(|e| format!("MCP 写入回读校验失败: {e}"))?;
            if readback != item.after {
                return Err(format!("MCP 写入回读不一致: {}", item.path));
            }
            written.push(item.path.clone());
        }
        Ok(())
    })();

    if let Err(err) = res {
        for snap in snapshots.iter().rev() {
            let _ = restore_snapshot(conn, openclaw_dir, &snap.id);
        }
        return Err(err);
    }

    Ok(json!({
        "ok": true,
        "filesWritten": written,
        "snapshots": snapshots,
        "plan": plan,
    }))
}

pub fn import_mcp_from_apps_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    target_app_ids: Option<&[String]>,
) -> Result<Value, String> {
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let filter: Option<BTreeSet<&str>> = target_app_ids
        .filter(|v| !v.is_empty())
        .map(|v| v.iter().map(String::as_str).collect());

    let mut imported = 0usize;
    let mut merged = 0usize;
    let mut scanned_apps = Vec::new();

    for meta in app_catalog() {
        if !meta.capabilities.mcp || meta.mcp_format == "none" {
            continue;
        }
        if let Some(f) = filter.as_ref() {
            if !f.contains(meta.id.as_str()) {
                continue;
            }
        }
        let pref = prefs.get(&meta.id);
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, pref)?;
        let Some(mcp_path) = paths.mcp_file else {
            continue;
        };
        if !mcp_path.is_file() {
            continue;
        }
        let raw = std::fs::read_to_string(&mcp_path).unwrap_or_default();
        let found = parse_mcp_from_format(&meta.mcp_format, &raw);
        if found.is_empty() {
            continue;
        }
        scanned_apps.push(meta.id.clone());
        for mut rec in found {
            if let Some(mut existing) = get_mcp_server_conn(conn, &rec.id)? {
                if !existing.enabled_apps.iter().any(|a| a == &meta.id) {
                    existing.enabled_apps.push(meta.id.clone());
                    existing.enabled_apps.sort();
                    upsert_mcp_server_conn(conn, &existing)?;
                    merged += 1;
                }
            } else {
                rec.enabled_apps = vec![meta.id.clone()];
                upsert_mcp_server_conn(conn, &rec)?;
                imported += 1;
            }
        }
    }

    Ok(json!({
        "ok": true,
        "imported": imported,
        "merged": merged,
        "scannedApps": scanned_apps,
        "servers": list_mcp_servers_conn(conn)?,
    }))
}

pub fn list_mcp_overview(conn: &Connection) -> Result<Value, String> {
    let servers = list_mcp_servers_conn(conn)?;
    let supported_apps: Vec<Value> = app_catalog()
        .iter()
        .filter(|a| a.capabilities.mcp)
        .map(|a| {
            json!({
                "id": a.id,
                "name": a.name,
                "glyph": a.glyph,
                "mcpFormat": a.mcp_format,
            })
        })
        .collect();
    Ok(json!({
        "servers": servers,
        "supportedApps": supported_apps,
        "templates": builtin_mcp_templates(),
    }))
}

pub fn save_mcp_server(
    conn: &Connection,
    payload: &Value,
    auto_sync: bool,
) -> Result<Value, String> {
    let existing = payload
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .and_then(|id| get_mcp_server_conn(conn, id).ok().flatten());
    let rec = normalize_mcp_input(payload, existing.as_ref())?;
    upsert_mcp_server_conn(conn, &rec)?;
    let sync = if auto_sync {
        Some(apply_mcp_sync_in(
            conn,
            &default_home_dir(),
            &crate::commands::openclaw_dir(),
            None,
            None,
        )?)
    } else {
        None
    };
    Ok(json!({ "server": rec, "sync": sync }))
}

pub fn delete_mcp_server(conn: &Connection, id: &str, auto_sync: bool) -> Result<Value, String> {
    let deleted = delete_mcp_server_conn(conn, id)?;
    let removed = vec![id.trim().to_string()];
    let sync = if deleted && auto_sync {
        Some(apply_mcp_sync_in(
            conn,
            &default_home_dir(),
            &crate::commands::openclaw_dir(),
            None,
            Some(&removed),
        )?)
    } else {
        None
    };
    Ok(json!({ "deleted": deleted, "sync": sync }))
}

pub fn plan_mcp_sync(conn: &Connection, app_ids: Option<Vec<String>>) -> Result<Value, String> {
    let plan = plan_mcp_sync_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        app_ids.as_deref(),
        None,
    )?;
    Ok(json!({ "files": plan }))
}

pub fn apply_mcp_sync(conn: &Connection, app_ids: Option<Vec<String>>) -> Result<Value, String> {
    apply_mcp_sync_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        app_ids.as_deref(),
        None,
    )
}

pub fn import_mcp_from_apps(
    conn: &Connection,
    app_ids: Option<Vec<String>>,
) -> Result<Value, String> {
    import_mcp_from_apps_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        app_ids.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_codex_and_opencode_match_shared_golden_fixture() {
        let raw = include_str!("../../../../tests/fixtures/switch/mcp-codec-cases.json");
        let fx: Value = serde_json::from_str(raw).unwrap();

        let tc = &fx["codexTomlStdioAndHttp"];
        let servers: Vec<McpServerRecord> = tc["servers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| normalize_mcp_input(v, None).unwrap())
            .collect();
        let managed: BTreeSet<String> = tc["managedIds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        let out = render_mcp_for_format(
            "codex-toml",
            tc["source"].as_str().unwrap(),
            &servers,
            &managed,
        )
        .unwrap();
        for needle in tc["mustContain"].as_array().unwrap() {
            let s = needle.as_str().unwrap();
            assert!(out.contains(s), "Codex TOML MCP 缺少 {s:?}\n实际:\n{out}");
        }
        // 反向解析验证往返无损
        let parsed = parse_mcp_from_format("codex-toml", &out);
        assert!(parsed
            .iter()
            .any(|p| p.id == "context7" && p.command == "npx"));
        assert!(parsed
            .iter()
            .any(|p| p.id == "remote-docs" && p.url == "https://mcp.example.com/v1"));
        assert!(parsed.iter().any(|p| p.id == "unmanaged_local"));

        let oc = &fx["opencodeJsonSchema"];
        let oc_servers: Vec<McpServerRecord> = oc["servers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| normalize_mcp_input(v, None).unwrap())
            .collect();
        let oc_managed: BTreeSet<String> = oc["managedIds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        let oc_out = render_mcp_for_format(
            "opencode-json",
            oc["source"].as_str().unwrap(),
            &oc_servers,
            &oc_managed,
        )
        .unwrap();
        let oc_doc: Value = serde_json::from_str(&oc_out).unwrap();
        assert_eq!(oc_doc["mcp"]["keep-manual"]["url"], "https://manual.test");
        assert_eq!(oc_doc["mcp"]["filesystem"]["type"], "local");
        assert_eq!(oc_doc["mcp"]["filesystem"]["command"][0], "npx");
        assert_eq!(oc_doc["mcp"]["cloud-mcp"]["type"], "remote");

        // QA 回归：空中心库且无托管项需移除时，原文件必须逐字节不变
        let raw_compact = "{\"theme\":\"dark\",\"custom\":[1,2,3]}";
        assert_eq!(
            render_mcp_for_format("json-mcp-servers", raw_compact, &[], &BTreeSet::new()).unwrap(),
            raw_compact
        );
        assert_eq!(
            render_mcp_for_format("opencode-json", raw_compact, &[], &BTreeSet::new()).unwrap(),
            raw_compact
        );
    }
}
