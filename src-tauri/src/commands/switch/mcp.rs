//! 跨工具统一 MCP 矩阵引擎（Rust 桌面端）
//!
//! 覆盖 5 种原生配置格式：
//! - `json-mcp-servers`（Claude Code / Antigravity / Cursor / Claude Desktop / Qwen / Kimi / MiniMax / Copilot / Qoder / OpenClaw）
//! - `gemini-json`（Gemini CLI，`httpUrl` 映射）
//! - `codex-toml`（Codex CLI / ChatGPT Desktop，使用 `toml_edit` 无损保留注释）
//! - `opencode-json`（OpenCode 原生 `mcp.<id>` schema）
//! - `hermes-yaml`（Hermes `config.yaml` 中 `mcp_servers` 块，保留其余注释与结构）
//!
//! 安全不变量：
//! - 严格解析 JSONC / YAML / TOML，非空损坏文件绝不回落空白而覆盖原有配置；
//! - 仅增删托管与墓碑记录的 MCP ID，永不误删用户在工具中手写的未纳管 MCP；
//! - 多个工具映射到同一物理文件时先合并全量并集再过滤，防止单独同步覆盖兄弟工具；
//! - 每次同步写入前先生成 SHA-256 原子快照，以 `sensitive: true`（`0600`）写盘，失败自动逆序回滚。

use super::catalog::{app_catalog, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_mcp_server_conn, get_mcp_server_conn, get_meta_json_conn, list_app_preferences_conn,
    list_mcp_servers_conn, set_meta_json_conn, upsert_mcp_server_conn, AppPreferenceRecord,
    McpServerRecord,
};
use super::snapshot::{capture_snapshot, restore_snapshot, unified_diff, write_text_atomic};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

const META_MCP_TOMBSTONES: &str = "mcp_tombstones";
const META_MCP_KNOWN_IDS: &str = "mcp_known_ids";
const META_MCP_RAW_ALIASES: &str = "mcp_raw_aliases";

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

/// 将连续非法字符折叠为单个 `-`，并与 Node 端 `sanitizeMcpId` 保持字节级一致
fn sanitize_mcp_id(raw: &str) -> String {
    let mut out = String::new();
    let mut in_invalid_run = false;
    for c in raw.trim().to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            if in_invalid_run {
                out.push('-');
                in_invalid_run = false;
            }
            out.push(c);
        } else {
            in_invalid_run = true;
        }
    }
    if in_invalid_run {
        out.push('-');
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "mcp-server".into()
    } else {
        trimmed.to_string()
    }
}

fn json_value_to_env_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn yaml_value_to_string(v: &serde_yaml::Value) -> Option<String> {
    match v {
        serde_yaml::Value::Null => Some(String::new()),
        serde_yaml::Value::String(s) => Some(s.clone()),
        serde_yaml::Value::Bool(b) => Some(b.to_string()),
        serde_yaml::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn toml_item_to_string(item: &toml_edit::Item) -> Option<String> {
    let v = item.as_value()?;
    if let Some(s) = v.as_str() {
        Some(s.to_string())
    } else if let Some(b) = v.as_bool() {
        Some(b.to_string())
    } else if let Some(i) = v.as_integer() {
        Some(i.to_string())
    } else {
        v.as_float().map(|f| f.to_string())
    }
}

/// 统一推断省略 `type` 时的远程 MCP 传输协议：URL 路径以 `/sse` 结尾判为 `sse`，其余默认 `http`
fn infer_remote_transport(type_opt: Option<&str>, url: &str, has_http_url: bool) -> String {
    let explicit = type_opt.unwrap_or("").trim().to_ascii_lowercase();
    if explicit == "sse" {
        return "sse".into();
    }
    if matches!(
        explicit.as_str(),
        "http" | "streamable-http" | "streamable_http"
    ) {
        return "http".into();
    }
    if has_http_url {
        return "http".into();
    }
    let path_only = url
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    if path_only.ends_with("/sse") {
        "sse".into()
    } else {
        "http".into()
    }
}

/// 单遍状态机剥离 JSONC `//`、`/* */` 注释与尾随逗号（严格保留字符串内容，拒绝未闭合块注释）
fn strip_jsonc(raw: &str) -> Result<String, String> {
    let src = raw.trim_start_matches('\u{feff}');
    let chars: Vec<char> = src.chars().collect();
    let mut no_comments = String::with_capacity(src.len());
    let mut in_str = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if in_str {
            no_comments.push(ch);
            if ch == '\\' && i + 1 < chars.len() {
                i += 1;
                no_comments.push(chars[i]);
            } else if ch == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_str = true;
            no_comments.push(ch);
            i += 1;
        } else if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            if i < chars.len() {
                no_comments.push('\n');
                i += 1;
            }
        } else if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '*' && i + 1 < chars.len() && chars[i + 1] == '/' {
                    closed = true;
                    i += 2;
                    break;
                }
                if chars[i] == '\n' {
                    no_comments.push('\n');
                }
                i += 1;
            }
            if !closed {
                return Err("JSONC 多行注释 /* ... */ 未闭合".into());
            }
        } else {
            no_comments.push(ch);
            i += 1;
        }
    }

    let nc_chars: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(no_comments.len());
    in_str = false;
    i = 0;
    while i < nc_chars.len() {
        let ch = nc_chars[i];
        if in_str {
            out.push(ch);
            if ch == '\\' && i + 1 < nc_chars.len() {
                i += 1;
                out.push(nc_chars[i]);
            } else if ch == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_str = true;
            out.push(ch);
            i += 1;
        } else if ch == ',' {
            let mut j = i + 1;
            while j < nc_chars.len() && nc_chars[j].is_whitespace() {
                j += 1;
            }
            if j < nc_chars.len() && (nc_chars[j] == '}' || nc_chars[j] == ']') {
                i += 1;
                continue;
            }
            out.push(ch);
            i += 1;
        } else {
            out.push(ch);
            i += 1;
        }
    }
    Ok(out)
}

fn parse_jsonc_object_strict(
    source: &str,
    label: &str,
) -> Result<serde_json::Map<String, Value>, String> {
    let trimmed = source.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(serde_json::Map::new());
    }
    let cleaned = strip_jsonc(trimmed)
        .map_err(|e| format!("解析 {label} 失败（已阻止写入以防止清空原有配置）: {e}"))?;
    let val: Value = serde_json::from_str(&cleaned).map_err(|e| {
        format!("解析 {label} 失败（JSON/JSONC 语法错误，已阻止写入以防止清空原有配置）: {e}")
    })?;
    match val {
        Value::Object(map) => Ok(map),
        _ => Err(format!(
            "{label} 根节点必须是 JSON 对象（已阻止覆盖原有配置）"
        )),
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
            .filter(|v| !v.is_null())
            .map(json_value_to_env_string)
            .collect(),
        _ => existing.map(|e| e.args.clone()).unwrap_or_default(),
    };
    let env = match input.get("env").and_then(Value::as_object) {
        Some(map) => map
            .iter()
            .filter(|(k, _)| !k.trim().is_empty())
            .map(|(k, v)| (k.trim().to_string(), json_value_to_env_string(v)))
            .collect(),
        None => existing.map(|e| e.env.clone()).unwrap_or_default(),
    };
    let headers = match input.get("headers").and_then(Value::as_object) {
        Some(map) => map
            .iter()
            .filter(|(k, _)| !k.trim().is_empty())
            .map(|(k, v)| (k.trim().to_string(), json_value_to_env_string(v)))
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

fn build_hermes_yaml_entry(rec: &McpServerRecord) -> serde_yaml::Mapping {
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
    entry
}

fn render_yaml_scalar_line(val: &str) -> String {
    serde_json::to_string(val).unwrap_or_else(|_| format!("\"{val}\""))
}

fn format_hermes_yaml_scalar(s: &str) -> String {
    let needs_quotes = s.is_empty()
        || s.starts_with(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '#' | '-'
                        | '?'
                        | ':'
                        | ','
                        | '['
                        | ']'
                        | '{'
                        | '}'
                        | '&'
                        | '*'
                        | '!'
                        | '|'
                        | '>'
                        | '\''
                        | '"'
                        | '%'
                        | '@'
                        | '`'
                )
        })
        || s.ends_with(char::is_whitespace)
        || s.contains(": ")
        || s.contains(" #")
        || s.contains('\n')
        || s.contains('\r')
        || matches!(s, "true" | "false" | "null" | "~")
        || s.parse::<f64>().is_ok();
    if needs_quotes {
        render_yaml_scalar_line(s)
    } else {
        s.to_string()
    }
}

/// 将 `mcp_servers` 映射渲染为标准块级 YAML，保证 Rust/Node 完全互读
fn render_hermes_mcp_block(map: &serde_yaml::Mapping) -> Vec<String> {
    if map.is_empty() {
        return Vec::new();
    }
    let mut lines = vec!["mcp_servers:".to_string()];
    for (k_val, v_val) in map {
        let Some(k) = k_val.as_str() else {
            continue;
        };
        let Ok(sub_yaml) = serde_yaml::to_string(v_val) else {
            continue;
        };
        lines.push(format!("  {}:", format_hermes_yaml_scalar(k)));
        for sub_line in sub_yaml.trim_start_matches("---\n").lines() {
            if !sub_line.trim().is_empty() {
                lines.push(format!("    {sub_line}"));
            }
        }
    }
    lines
}

/// 在保留源 YAML 其余段落与注释的前提下替换顶级 `mcp_servers:` 块，并通过 serde_yaml 回读自验
fn splice_hermes_mcp_yaml(
    source: &str,
    orig_root: &serde_yaml::Mapping,
    target_map: &serde_yaml::Mapping,
) -> Option<String> {
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let clean = source.trim_start_matches('\u{feff}');
    let lines: Vec<&str> = if clean.is_empty() {
        Vec::new()
    } else {
        clean
            .split('\n')
            .map(|l| l.trim_end_matches('\r'))
            .collect()
    };

    // 找到顶层 `mcp_servers:` 起止行（避开块级多行字符串 `|`/`>` 内部）
    let mut start_idx: Option<usize> = None;
    let mut end_idx: Option<usize> = None;
    let mut block_scalar_indent: Option<usize> = None;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if let Some(base_indent) = block_scalar_indent {
            let cur_indent = line.len() - line.trim_start_matches(' ').len();
            if trimmed.is_empty() || cur_indent > base_indent {
                continue;
            }
            block_scalar_indent = None;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed == "---" || trimmed == "..." {
            continue;
        }
        let indent = line.len() - line.trim_start_matches(' ').len();
        if indent == 0 {
            if start_idx.is_some() && end_idx.is_none() {
                end_idx = Some(idx);
            }
            if let Some((raw_k, rest)) = line.split_once(':') {
                let k = raw_k.trim().trim_matches('"').trim_matches('\'');
                if k == "mcp_servers" {
                    start_idx = Some(idx);
                    continue;
                }
                let r_trim = rest.trim();
                if r_trim.starts_with('|') || r_trim.starts_with('>') {
                    block_scalar_indent = Some(0);
                }
            }
        } else {
            let after_colon = line.split_once(':').map(|(_, r)| r.trim()).unwrap_or("");
            if after_colon.starts_with('|') || after_colon.starts_with('>') {
                block_scalar_indent = Some(indent);
            }
        }
    }
    if start_idx.is_some() && end_idx.is_none() {
        end_idx = Some(lines.len());
    }

    let mut out_lines: Vec<String> = match (start_idx, end_idx) {
        (Some(s), Some(e)) => {
            let mut v: Vec<String> = lines[..s].iter().map(|x| (*x).to_string()).collect();
            v.extend(lines[e..].iter().map(|x| (*x).to_string()));
            v
        }
        _ => lines.iter().map(|x| (*x).to_string()).collect(),
    };
    while out_lines.last().is_some_and(|l| l.trim().is_empty()) {
        out_lines.pop();
    }

    let block = render_hermes_mcp_block(target_map);
    if !block.is_empty() {
        if !out_lines.is_empty() {
            out_lines.push(String::new());
        }
        out_lines.extend(block);
    }

    let candidate = if out_lines.is_empty() {
        String::new()
    } else {
        format!("{}{}", out_lines.join(eol), eol)
    };

    // 自校验：确认拼接后的文档能被 serde_yaml 解析且每个顶级键与目标完全一致
    let reparsed = if candidate.trim().is_empty() {
        serde_yaml::Mapping::new()
    } else {
        serde_yaml::from_str::<serde_yaml::Value>(&candidate)
            .ok()
            .and_then(|v| match v {
                serde_yaml::Value::Mapping(m) => Some(m),
                serde_yaml::Value::Null => Some(serde_yaml::Mapping::new()),
                _ => None,
            })?
    };

    let mcp_key = serde_yaml::Value::String("mcp_servers".into());
    for (k, v) in orig_root {
        if k == &mcp_key {
            continue;
        }
        if reparsed.get(k) != Some(v) {
            return None;
        }
    }
    if target_map.is_empty() {
        if reparsed.get(&mcp_key).is_some() {
            return None;
        }
    } else if reparsed.get(&mcp_key) != Some(&serde_yaml::Value::Mapping(target_map.clone())) {
        return None;
    }

    Some(candidate)
}

fn parse_hermes_yaml_strict(source: &str) -> Result<serde_yaml::Mapping, String> {
    let clean = source.trim_start_matches('\u{feff}');
    if clean.trim().is_empty() {
        return Ok(serde_yaml::Mapping::new());
    }
    let val: serde_yaml::Value = serde_yaml::from_str(clean).map_err(|e| {
        format!("解析 Hermes config.yaml 失败（已阻止写入以防止清空原有配置）: {e}")
    })?;
    match val {
        serde_yaml::Value::Null => Ok(serde_yaml::Mapping::new()),
        serde_yaml::Value::Mapping(m) => {
            let key = serde_yaml::Value::String("mcp_servers".into());
            if let Some(sub) = m.get(&key) {
                if !sub.is_null() && !sub.is_mapping() {
                    return Err("Hermes config.yaml 中 mcp_servers 必须是 YAML 映射对象".into());
                }
            }
            Ok(m)
        }
        _ => Err("Hermes config.yaml 根节点必须是 YAML 映射对象（已阻止覆盖原有配置）".into()),
    }
}

/// 严格解析指定格式中的 MCP 列表；若源文件存在语法错误则返回明确错误
pub fn parse_mcp_from_format_strict(
    format: &str,
    source: &str,
) -> Result<Vec<McpServerRecord>, String> {
    let mut out = Vec::new();
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let parse_json_obj_entry =
        |id_raw: &str, obj: &serde_json::Map<String, Value>| -> Option<McpServerRecord> {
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
            if cmd.is_empty() && url.is_empty() {
                return None;
            }
            let transport = if !cmd.is_empty() {
                "stdio".to_string()
            } else {
                infer_remote_transport(
                    obj.get("type").and_then(Value::as_str),
                    &url,
                    obj.get("httpUrl").is_some(),
                )
            };
            let args = obj
                .get("args")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter(|x| !x.is_null())
                        .map(json_value_to_env_string)
                        .collect()
                })
                .unwrap_or_default();
            let env = obj
                .get("env")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter(|(k, _)| !k.trim().is_empty())
                        .map(|(k, v)| (k.trim().to_string(), json_value_to_env_string(v)))
                        .collect()
                })
                .unwrap_or_default();
            let headers = obj
                .get("headers")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter(|(k, _)| !k.trim().is_empty())
                        .map(|(k, v)| (k.trim().to_string(), json_value_to_env_string(v)))
                        .collect()
                })
                .unwrap_or_default();
            Some(McpServerRecord {
                id,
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
            let doc = parse_jsonc_object_strict(source, format)?;
            if let Some(mcp_val) = doc.get("mcpServers") {
                if !mcp_val.is_null() {
                    let map = mcp_val
                        .as_object()
                        .ok_or_else(|| format!("{format} 中 mcpServers 必须是对象"))?;
                    for (k, v) in map {
                        if let Some(obj) = v.as_object() {
                            if let Some(rec) = parse_json_obj_entry(k, obj) {
                                out.push(rec);
                            }
                        }
                    }
                }
            }
        }
        "opencode-json" => {
            let doc = parse_jsonc_object_strict(source, "OpenCode opencode.json")?;
            if let Some(mcp_val) = doc.get("mcp") {
                if !mcp_val.is_null() {
                    let map = mcp_val
                        .as_object()
                        .ok_or_else(|| "opencode.json 中 mcp 必须是对象".to_string())?;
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
                                        .filter(|(hk, _)| !hk.trim().is_empty())
                                        .map(|(hk, hv)| {
                                            (hk.trim().to_string(), json_value_to_env_string(hv))
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            out.push(McpServerRecord {
                                id: sanitize_mcp_id(k),
                                name: k.clone(),
                                transport: infer_remote_transport(None, &url, false),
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
                                .filter(|x| !x.is_null())
                                .map(json_value_to_env_string)
                                .collect();
                            if parts.is_empty() || parts[0].trim().is_empty() {
                                continue;
                            }
                            let env = obj
                                .get("environment")
                                .and_then(Value::as_object)
                                .map(|m| {
                                    m.iter()
                                        .filter(|(ek, _)| !ek.trim().is_empty())
                                        .map(|(ek, ev)| {
                                            (ek.trim().to_string(), json_value_to_env_string(ev))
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
            let clean = source.trim_start_matches('\u{feff}');
            if !clean.trim().is_empty() {
                let doc = clean
                    .parse::<toml_edit::DocumentMut>()
                    .map_err(|e| format!("解析 Codex config.toml 失败: {e}"))?;
                if let Some(mcp_tbl) = doc.get("mcp_servers").and_then(|v| v.as_table_like()) {
                    for (k, item) in mcp_tbl.iter() {
                        // 使用 as_table_like() 兼容标准表 [mcp_servers.x] 与内联表 x = { ... }
                        let Some(sec) = item.as_table_like() else {
                            continue;
                        };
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
                                    .filter_map(|x| {
                                        x.as_str()
                                            .map(str::to_string)
                                            .or_else(|| x.as_integer().map(|n| n.to_string()))
                                            .or_else(|| x.as_float().map(|n| n.to_string()))
                                            .or_else(|| x.as_bool().map(|b| b.to_string()))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let env = sec
                            .get("env")
                            .and_then(|v| v.as_table_like())
                            .map(|t| {
                                t.iter()
                                    .filter(|(ek, _)| !ek.trim().is_empty())
                                    .filter_map(|(ek, ev)| {
                                        toml_item_to_string(ev).map(|s| (ek.trim().to_string(), s))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let headers = sec
                            .get("http_headers")
                            .and_then(|v| v.as_table_like())
                            .map(|t| {
                                t.iter()
                                    .filter(|(hk, _)| !hk.trim().is_empty())
                                    .filter_map(|(hk, hv)| {
                                        toml_item_to_string(hv).map(|s| (hk.trim().to_string(), s))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let type_opt = sec.get("type").and_then(|v| v.as_str());
                        let transport = if !cmd.is_empty() {
                            "stdio".to_string()
                        } else {
                            infer_remote_transport(type_opt, &url, false)
                        };
                        out.push(McpServerRecord {
                            id: sanitize_mcp_id(k),
                            name: k.to_string(),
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
                        });
                    }
                }
            }
        }
        "hermes-yaml" => {
            let root = parse_hermes_yaml_strict(source)?;
            let key = serde_yaml::Value::String("mcp_servers".into());
            if let Some(map) = root.get(&key).and_then(serde_yaml::Value::as_mapping) {
                for (k_val, v_val) in map {
                    let Some(k_str) = k_val.as_str() else {
                        continue;
                    };
                    let Some(entry_map) = v_val.as_mapping() else {
                        continue;
                    };
                    let get_str = |name: &str| -> String {
                        entry_map
                            .get(serde_yaml::Value::String(name.into()))
                            .and_then(yaml_value_to_string)
                            .unwrap_or_default()
                            .trim()
                            .to_string()
                    };
                    let cmd = get_str("command");
                    let url = {
                        let u = get_str("url");
                        if !u.is_empty() {
                            u
                        } else {
                            let hu = get_str("httpUrl");
                            if !hu.is_empty() {
                                hu
                            } else {
                                get_str("serverUrl")
                            }
                        }
                    };
                    if cmd.is_empty() && url.is_empty() {
                        continue;
                    }
                    let type_opt = entry_map
                        .get(serde_yaml::Value::String("type".into()))
                        .and_then(yaml_value_to_string);
                    let has_http_url = entry_map
                        .get(serde_yaml::Value::String("httpUrl".into()))
                        .is_some();
                    let transport = if !cmd.is_empty() {
                        "stdio".to_string()
                    } else {
                        infer_remote_transport(type_opt.as_deref(), &url, has_http_url)
                    };
                    let args = entry_map
                        .get(serde_yaml::Value::String("args".into()))
                        .and_then(serde_yaml::Value::as_sequence)
                        .map(|seq| seq.iter().filter_map(yaml_value_to_string).collect())
                        .unwrap_or_default();
                    let read_yaml_map = |field: &str| -> BTreeMap<String, String> {
                        entry_map
                            .get(serde_yaml::Value::String(field.into()))
                            .and_then(serde_yaml::Value::as_mapping)
                            .map(|m| {
                                m.iter()
                                    .filter_map(|(mk, mv)| {
                                        let key_s = mk.as_str()?.trim();
                                        if key_s.is_empty() {
                                            return None;
                                        }
                                        yaml_value_to_string(mv).map(|vs| (key_s.to_string(), vs))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default()
                    };
                    out.push(McpServerRecord {
                        id: sanitize_mcp_id(k_str),
                        name: k_str.trim().to_string(),
                        transport,
                        command: cmd,
                        args,
                        env: read_yaml_map("env"),
                        url,
                        headers: read_yaml_map("headers"),
                        enabled_apps: Vec::new(),
                        description: String::new(),
                        tags: vec!["imported".into()],
                        updated_at: now.clone(),
                    });
                }
            }
        }
        other => return Err(format!("不支持的 MCP 配置格式: {other}")),
    }
    Ok(out)
}

#[allow(dead_code)]
pub fn parse_mcp_from_format(format: &str, source: &str) -> Vec<McpServerRecord> {
    parse_mcp_from_format_strict(format, source).unwrap_or_default()
}

pub fn render_mcp_for_format(
    format: &str,
    source: &str,
    desired: &[McpServerRecord],
    managed_ids: &BTreeSet<String>,
) -> Result<String, String> {
    // 严格校验现有内容：非空文件语法异常直接报错，绝不退化为空映射抹除用户配置
    let existing_entries = parse_mcp_from_format_strict(format, source)?;
    let desired_ids: BTreeSet<&str> = desired.iter().map(|s| s.id.as_str()).collect();

    // 无目标 MCP 且文件中不存在任何托管条目（含原始别名）时，逐字节保留原文件
    if desired.is_empty() {
        let has_managed = existing_entries
            .iter()
            .any(|e| managed_ids.contains(&e.id) || managed_ids.contains(&e.name));
        if !has_managed {
            return Ok(source.to_string());
        }
    }

    match format {
        "json-mcp-servers" | "gemini-json" => {
            let mut doc = parse_jsonc_object_strict(source, format)?;
            let mut map = match doc.get("mcpServers") {
                None | Some(Value::Null) => serde_json::Map::new(),
                Some(Value::Object(m)) => m.clone(),
                _ => return Err(format!("{format} 中 mcpServers 必须是对象")),
            };
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                let sid = sanitize_mcp_id(&key);
                let should_drop = (managed_ids.contains(&key)
                    || managed_ids.contains(&sid)
                    || (key != sid && desired_ids.contains(sid.as_str())))
                    && !desired_ids.contains(key.as_str());
                if should_drop {
                    map.remove(&key);
                }
            }
            let gemini_style = format == "gemini-json";
            for rec in desired {
                map.insert(rec.id.clone(), encode_json_mcp_entry(rec, gemini_style));
            }
            doc.insert("mcpServers".into(), Value::Object(map));
            let mut out =
                serde_json::to_string_pretty(&Value::Object(doc)).map_err(|e| e.to_string())?;
            out.push('\n');
            Ok(out)
        }
        "opencode-json" => {
            let mut doc = parse_jsonc_object_strict(source, "OpenCode opencode.json")?;
            let mut map = match doc.get("mcp") {
                None | Some(Value::Null) => serde_json::Map::new(),
                Some(Value::Object(m)) => m.clone(),
                _ => return Err("opencode.json 中 mcp 必须是对象".into()),
            };
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                let sid = sanitize_mcp_id(&key);
                let should_drop = (managed_ids.contains(&key)
                    || managed_ids.contains(&sid)
                    || (key != sid && desired_ids.contains(sid.as_str())))
                    && !desired_ids.contains(key.as_str());
                if should_drop {
                    map.remove(&key);
                }
            }
            for rec in desired {
                map.insert(rec.id.clone(), encode_opencode_mcp_entry(rec));
            }
            doc.insert("mcp".into(), Value::Object(map));
            let mut out =
                serde_json::to_string_pretty(&Value::Object(doc)).map_err(|e| e.to_string())?;
            out.push('\n');
            Ok(out)
        }
        "codex-toml" => {
            let clean = source.trim_start_matches('\u{feff}');
            let mut doc = if clean.trim().is_empty() {
                toml_edit::DocumentMut::new()
            } else {
                clean
                    .parse::<toml_edit::DocumentMut>()
                    .map_err(|e| format!("解析 Codex config.toml 失败: {e}"))?
            };

            if let Some(mcp_item) = doc.get_mut("mcp_servers") {
                if let Some(tbl) = mcp_item.as_table_like_mut() {
                    let existing_keys: Vec<String> =
                        tbl.iter().map(|(k, _)| k.to_string()).collect();
                    for key in existing_keys {
                        let sid = sanitize_mcp_id(&key);
                        let should_drop = (managed_ids.contains(&key)
                            || managed_ids.contains(&sid)
                            || (key != sid && desired_ids.contains(sid.as_str())))
                            && !desired_ids.contains(key.as_str());
                        if should_drop {
                            tbl.remove(&key);
                        }
                    }
                    if tbl.is_empty() && desired.is_empty() {
                        doc.remove("mcp_servers");
                    }
                } else {
                    return Err("config.toml 中 mcp_servers 不是有效表".into());
                }
            }

            if !desired.is_empty() {
                // 若原文件中 `mcp_servers` 为内联表，先转换为标准表再写入子表
                if let Some(existing_inline) = doc
                    .get("mcp_servers")
                    .and_then(|v| v.as_inline_table())
                    .cloned()
                {
                    let mut converted = toml_edit::Table::new();
                    converted.set_implicit(true);
                    for (k, v) in existing_inline.iter() {
                        converted.insert(k, toml_edit::Item::Value(v.clone()));
                    }
                    doc["mcp_servers"] = toml_edit::Item::Table(converted);
                } else if !doc.as_table().contains_key("mcp_servers") {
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
            let mut root = parse_hermes_yaml_strict(source)?;
            let key = serde_yaml::Value::String("mcp_servers".into());
            let mut map = root
                .get(&key)
                .and_then(serde_yaml::Value::as_mapping)
                .cloned()
                .unwrap_or_default();

            let existing_keys: Vec<serde_yaml::Value> = map.keys().cloned().collect();
            for k_val in existing_keys {
                if let Some(k_str) = k_val.as_str() {
                    let sid = sanitize_mcp_id(k_str);
                    let should_drop = (managed_ids.contains(k_str)
                        || managed_ids.contains(&sid)
                        || (k_str != sid && desired_ids.contains(sid.as_str())))
                        && !desired_ids.contains(k_str);
                    if should_drop {
                        map.remove(&k_val);
                    }
                }
            }
            for rec in desired {
                map.insert(
                    serde_yaml::Value::String(rec.id.clone()),
                    serde_yaml::Value::Mapping(build_hermes_yaml_entry(rec)),
                );
            }

            if let Some(spliced) = splice_hermes_mcp_yaml(source, &root, &map) {
                return Ok(spliced);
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

fn read_meta_string_list(conn: &Connection, key: &str) -> Result<Vec<String>, String> {
    let Some(val) = get_meta_json_conn(conn, key)? else {
        return Ok(Vec::new());
    };
    Ok(val
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default())
}

fn write_meta_string_list(conn: &Connection, key: &str, items: &[String]) -> Result<(), String> {
    let set: BTreeSet<String> = items
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let arr: Vec<Value> = set.into_iter().map(Value::String).collect();
    set_meta_json_conn(conn, key, &Value::Array(arr))
}

fn read_raw_alias_map(conn: &Connection) -> Result<HashMap<String, Vec<String>>, String> {
    let Some(Value::Object(obj)) = get_meta_json_conn(conn, META_MCP_RAW_ALIASES)? else {
        return Ok(HashMap::new());
    };
    let mut map = HashMap::new();
    for (k, v) in obj {
        if let Some(arr) = v.as_array() {
            let list: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if !list.is_empty() {
                map.insert(k, list);
            }
        }
    }
    Ok(map)
}

fn write_raw_alias_map(
    conn: &Connection,
    map: &HashMap<String, Vec<String>>,
) -> Result<(), String> {
    let mut obj = serde_json::Map::new();
    for (k, list) in map {
        obj.insert(
            k.clone(),
            Value::Array(list.iter().cloned().map(Value::String).collect()),
        );
    }
    set_meta_json_conn(conn, META_MCP_RAW_ALIASES, &Value::Object(obj))
}

fn record_tombstone_ids(conn: &Connection, ids: &[String]) -> Result<(), String> {
    let mut set: BTreeSet<String> = read_meta_string_list(conn, META_MCP_TOMBSTONES)?
        .into_iter()
        .collect();
    for id in ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() {
            set.insert(trimmed.to_string());
        }
    }
    let list: Vec<String> = set.into_iter().collect();
    write_meta_string_list(conn, META_MCP_TOMBSTONES, &list)
}

fn clear_tombstone_id(conn: &Connection, id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let prev = read_meta_string_list(conn, META_MCP_TOMBSTONES)?;
    if !prev.iter().any(|x| x == trimmed) {
        return Ok(());
    }
    let next: Vec<String> = prev.into_iter().filter(|x| x != trimmed).collect();
    write_meta_string_list(conn, META_MCP_TOMBSTONES, &next)
}

fn build_managed_ids_set(
    conn: &Connection,
    servers: &[McpServerRecord],
    extra_removed_ids: Option<&[String]>,
) -> Result<BTreeSet<String>, String> {
    let current_ids: BTreeSet<String> = servers.iter().map(|s| s.id.clone()).collect();
    let mut managed_ids = current_ids.clone();
    for t in read_meta_string_list(conn, META_MCP_TOMBSTONES)? {
        managed_ids.insert(t);
    }
    for k in read_meta_string_list(conn, META_MCP_KNOWN_IDS)? {
        if !current_ids.contains(&k) {
            managed_ids.insert(k);
        }
    }
    let aliases = read_raw_alias_map(conn)?;
    let snapshot: Vec<String> = managed_ids.iter().cloned().collect();
    for id in snapshot {
        if let Some(raw_list) = aliases.get(&id) {
            for raw_k in raw_list {
                if !current_ids.contains(raw_k) {
                    managed_ids.insert(raw_k.clone());
                }
            }
        }
    }
    if let Some(removed) = extra_removed_ids {
        for r in removed {
            if !r.trim().is_empty() {
                managed_ids.insert(r.trim().to_string());
            }
        }
    }
    Ok(managed_ids)
}

fn prune_resolved_tombstones(
    conn: &Connection,
    servers: &[McpServerRecord],
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<(), String> {
    let current_ids: BTreeSet<String> = servers.iter().map(|s| s.id.clone()).collect();
    let tombstones: Vec<String> = read_meta_string_list(conn, META_MCP_TOMBSTONES)?
        .into_iter()
        .filter(|id| !current_ids.contains(id))
        .collect();
    let known = read_meta_string_list(conn, META_MCP_KNOWN_IDS)?;
    let missing_known: Vec<String> = known
        .into_iter()
        .filter(|id| !current_ids.contains(id))
        .collect();
    let mut candidates: BTreeSet<String> = tombstones.iter().cloned().collect();
    candidates.extend(missing_known.iter().cloned());

    let mut still_on_disk = BTreeSet::new();
    if !candidates.is_empty() {
        let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
            .into_iter()
            .map(|p| (p.app_id.clone(), p))
            .collect();
        let mut visited = BTreeSet::new();
        for meta in app_catalog() {
            if !meta.capabilities.mcp || meta.mcp_format == "none" {
                continue;
            }
            let Ok(paths) =
                resolve_app_paths(&meta.id, home_dir, openclaw_dir, prefs.get(&meta.id))
            else {
                continue;
            };
            let Some(mcp_path) = paths.mcp_file else {
                continue;
            };
            if !mcp_path.is_file() {
                continue;
            }
            let key = canonical_path_key(&mcp_path);
            if !visited.insert(key) {
                continue;
            }
            match std::fs::read_to_string(&mcp_path)
                .ok()
                .and_then(|raw| parse_mcp_from_format_strict(&meta.mcp_format, &raw).ok())
            {
                Some(entries) => {
                    for rec in entries {
                        if candidates.contains(&rec.id) {
                            still_on_disk.insert(rec.id);
                        }
                        if candidates.contains(&rec.name) {
                            still_on_disk.insert(rec.name);
                        }
                    }
                }
                None => {
                    still_on_disk.extend(candidates.iter().cloned());
                }
            }
        }
    }

    let next_tombstones: Vec<String> = tombstones
        .into_iter()
        .filter(|id| still_on_disk.contains(id))
        .collect();
    write_meta_string_list(conn, META_MCP_TOMBSTONES, &next_tombstones)?;

    let mut next_known: Vec<String> = current_ids.iter().cloned().collect();
    for id in missing_known {
        if still_on_disk.contains(&id) {
            next_known.push(id);
        }
    }
    write_meta_string_list(conn, META_MCP_KNOWN_IDS, &next_known)?;

    let mut aliases = read_raw_alias_map(conn)?;
    let before_len = aliases.len();
    aliases.retain(|k, _| current_ids.contains(k) || still_on_disk.contains(k));
    if aliases.len() != before_len {
        write_raw_alias_map(conn, &aliases)?;
    }
    Ok(())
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
    let managed_ids = build_managed_ids_set(conn, &servers, extra_removed_ids)?;

    let filter: Option<BTreeSet<&str>> = target_app_ids
        .filter(|v| !v.is_empty())
        .map(|v| v.iter().map(String::as_str).collect());

    // 关键不变量：必须先按物理路径对全部 MCP 应用分组并求启用并集，再根据 appIds 过滤要写入的文件组，
    // 确保单独同步 codex 时不会从共享 ~/.codex/config.toml 中误删 chatgpt 的 MCP 条目
    struct FileGroup {
        path: PathBuf,
        format: String,
        app_ids: Vec<String>,
        desired_ids: BTreeSet<String>,
        matched_filter: bool,
    }
    let mut groups: BTreeMap<String, FileGroup> = BTreeMap::new();

    for meta in app_catalog() {
        if !meta.capabilities.mcp || meta.mcp_format == "none" {
            continue;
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

        let key = canonical_path_key(&mcp_path);
        let matches_here = filter.as_ref().is_none_or(|f| f.contains(meta.id.as_str()));
        let entry = groups.entry(key).or_insert_with(|| FileGroup {
            path: mcp_path.clone(),
            format: meta.mcp_format.clone(),
            app_ids: Vec::new(),
            desired_ids: BTreeSet::new(),
            matched_filter: filter.is_none(),
        });
        entry.app_ids.push(meta.id.clone());
        if matches_here {
            entry.matched_filter = true;
        }
        for s in enabled_here {
            entry.desired_ids.insert(s.id.clone());
        }
    }

    let server_map: HashMap<&str, &McpServerRecord> =
        servers.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut planned = Vec::new();
    for group in groups.into_values() {
        if !group.matched_filter {
            continue;
        }
        let exists = group.path.is_file();
        if !exists && group.desired_ids.is_empty() {
            continue;
        }
        let before = if exists {
            std::fs::read_to_string(&group.path)
                .map_err(|e| format!("读取 MCP 配置文件 {} 失败: {e}", group.path.display()))?
        } else {
            String::new()
        };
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
            exists,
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
            // MCP 配置常含 API Key / Token，Unix 下统一保持 0600 敏感权限
            write_text_atomic(&target, &item.after, true)?;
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

    let servers = list_mcp_servers_conn(conn)?;
    prune_resolved_tombstones(conn, &servers, home_dir, openclaw_dir)?;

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
    let mut aliases = read_raw_alias_map(conn)?;
    let mut alias_changed = false;
    let mut known_ids = read_meta_string_list(conn, META_MCP_KNOWN_IDS)?;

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
        let raw = std::fs::read_to_string(&mcp_path)
            .map_err(|e| format!("读取 {} MCP 配置失败: {e}", meta.name))?;
        let found = parse_mcp_from_format_strict(&meta.mcp_format, &raw)?;
        if found.is_empty() {
            continue;
        }
        scanned_apps.push(meta.id.clone());
        for mut rec in found {
            if !rec.name.is_empty() && rec.name != rec.id {
                let entry = aliases.entry(rec.id.clone()).or_default();
                if !entry.contains(&rec.name) {
                    entry.push(rec.name.clone());
                    alias_changed = true;
                }
            }
            known_ids.push(rec.id.clone());
            clear_tombstone_id(conn, &rec.id)?;

            if let Some(mut existing) = get_mcp_server_conn(conn, &rec.id)? {
                let mut changed = false;
                if !existing.enabled_apps.iter().any(|a| a == &meta.id) {
                    existing.enabled_apps.push(meta.id.clone());
                    existing.enabled_apps.sort();
                    changed = true;
                }
                for (ek, ev) in &rec.env {
                    if !ev.is_empty()
                        && existing
                            .env
                            .get(ek)
                            .map(|cur| cur.is_empty())
                            .unwrap_or(true)
                    {
                        existing.env.insert(ek.clone(), ev.clone());
                        changed = true;
                    }
                }
                for (hk, hv) in &rec.headers {
                    if !hv.is_empty()
                        && existing
                            .headers
                            .get(hk)
                            .map(|cur| cur.is_empty())
                            .unwrap_or(true)
                    {
                        existing.headers.insert(hk.clone(), hv.clone());
                        changed = true;
                    }
                }
                if changed {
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

    if alias_changed {
        write_raw_alias_map(conn, &aliases)?;
    }
    write_meta_string_list(conn, META_MCP_KNOWN_IDS, &known_ids)?;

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
    clear_tombstone_id(conn, &rec.id)?;
    let mut known = read_meta_string_list(conn, META_MCP_KNOWN_IDS)?;
    known.push(rec.id.clone());
    write_meta_string_list(conn, META_MCP_KNOWN_IDS, &known)?;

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
    let trimmed = id.trim();
    let sanitized = sanitize_mcp_id(trimmed);
    let deleted = delete_mcp_server_conn(conn, trimmed)?;
    let aliases = read_raw_alias_map(conn)?;
    let mut removed = vec![trimmed.to_string(), sanitized.clone()];
    if let Some(extra) = aliases.get(trimmed).or_else(|| aliases.get(&sanitized)) {
        removed.extend(extra.iter().cloned());
    }
    if deleted {
        record_tombstone_ids(conn, &removed)?;
    }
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

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-mcp-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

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

    #[test]
    fn jsonc_hermes_yaml_and_toml_inline_preserve_configs_and_reject_malformed() {
        // JSONC 注释与尾逗号无损解析，绝不丢失非 MCP 字段
        let jsonc = "{\n  // Cursor user settings\n  \"projects\": [\"a\", \"b\",],\n  /* block comment */\n  \"mcpServers\": {\n    \"remote-http\": { \"url\": \"https://api.test/mcp\" },\n    \"remote-sse\": { \"url\": \"https://api.test/sse\" },\n  },\n}\n";
        let parsed_jsonc = parse_mcp_from_format_strict("json-mcp-servers", jsonc).unwrap();
        assert_eq!(parsed_jsonc[0].transport, "http");
        assert_eq!(parsed_jsonc[1].transport, "sse");
        let rendered_jsonc = render_mcp_for_format(
            "json-mcp-servers",
            jsonc,
            &[normalize_mcp_input(
                &json!({ "id": "ctx7", "name": "ctx7", "transport": "stdio", "command": "npx", "env": { "PORT": 3000, "EMPTY": null } }),
                None,
            )
            .unwrap()],
            &BTreeSet::new(),
        )
        .unwrap();
        let doc: Value = serde_json::from_str(&rendered_jsonc).unwrap();
        assert_eq!(doc["projects"][0], "a");
        assert_eq!(doc["mcpServers"]["ctx7"]["env"]["PORT"], "3000");
        assert_eq!(doc["mcpServers"]["ctx7"]["env"]["EMPTY"], "");

        // 损坏 JSON 必须返回错误，严禁回落为空 `{}`
        assert!(
            render_mcp_for_format("json-mcp-servers", "{ broken: ", &[], &BTreeSet::new()).is_err()
        );

        // Hermes YAML 保留注释 + 处理 mcp_servers: {} 无重复键 + 拒绝非法 YAML
        let hermes_src =
            "# Hermes top comment\nmodel:\n  default: gpt-5 # inline\nmcp_servers: {}\n";
        let ctx = normalize_mcp_input(
            &json!({ "id": "ctx7", "name": "ctx7", "transport": "stdio", "command": "npx", "args": ["-y", "@upstash/context7-mcp"], "env": { "K": "V" } }),
            None,
        )
        .unwrap();
        let hermes_out =
            render_mcp_for_format("hermes-yaml", hermes_src, &[ctx], &BTreeSet::new()).unwrap();
        assert!(hermes_out.contains("# Hermes top comment"));
        assert_eq!(hermes_out.matches("mcp_servers:").count(), 1);
        let hermes_back = parse_mcp_from_format_strict("hermes-yaml", &hermes_out).unwrap();
        assert_eq!(hermes_back.len(), 1);
        assert_eq!(hermes_back[0].args, vec!["-y", "@upstash/context7-mcp"]);
        assert_eq!(hermes_back[0].env.get("K").map(String::as_str), Some("V"));
        assert!(
            render_mcp_for_format("hermes-yaml", "model: [unclosed", &[], &BTreeSet::new())
                .is_err()
        );

        // Codex TOML 内联表与带点引号表头往返
        let toml_src = "[mcp_servers.\"my.server\"]\ncommand = \"npx\"\nargs = [\n  \"-y\",\n  \"pkg\",\n]\nenv = { TOKEN = \"abc\", NUM = 42 }\n";
        let toml_parsed = parse_mcp_from_format_strict("codex-toml", toml_src).unwrap();
        assert_eq!(toml_parsed.len(), 1);
        assert_eq!(toml_parsed[0].id, "my-server");
        assert_eq!(
            toml_parsed[0].env.get("TOKEN").map(String::as_str),
            Some("abc")
        );
        assert_eq!(
            toml_parsed[0].env.get("NUM").map(String::as_str),
            Some("42")
        );
    }

    #[test]
    fn shared_file_filtered_sync_preserves_sibling_and_tombstone_persists() {
        let home = temp_dir("shared");
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();
        let conn = super::super::db::open_db_at(&openclaw).unwrap();

        let s_codex = normalize_mcp_input(
            &json!({ "id": "s-codex", "name": "Codex MCP", "transport": "stdio", "command": "npx", "enabledApps": ["codex"] }),
            None,
        )
        .unwrap();
        let s_chatgpt = normalize_mcp_input(
            &json!({ "id": "s-chatgpt", "name": "ChatGPT MCP", "transport": "stdio", "command": "uvx", "enabledApps": ["chatgpt"] }),
            None,
        )
        .unwrap();
        upsert_mcp_server_conn(&conn, &s_codex).unwrap();
        upsert_mcp_server_conn(&conn, &s_chatgpt).unwrap();

        // 仅同步 codex 时，共享 ~/.codex/config.toml 中的 s-chatgpt 绝不能被删掉
        let filter = vec!["codex".to_string()];
        apply_mcp_sync_in(&conn, &home, &openclaw, Some(&filter), None).unwrap();
        let codex_toml = std::fs::read_to_string(home.join(".codex").join("config.toml")).unwrap();
        assert!(codex_toml.contains("[mcp_servers.s-codex]"));
        assert!(codex_toml.contains("[mcp_servers.s-chatgpt]"));

        // auto_sync=false 删除 s-codex，墓碑持久化到 meta，后续同步安全清理孤儿条目
        delete_mcp_server_conn(&conn, "s-codex").unwrap();
        record_tombstone_ids(&conn, &["s-codex".into()]).unwrap();
        apply_mcp_sync_in(&conn, &home, &openclaw, None, None).unwrap();
        let codex_after = std::fs::read_to_string(home.join(".codex").join("config.toml")).unwrap();
        assert!(!codex_after.contains("s-codex"));
        assert!(codex_after.contains("[mcp_servers.s-chatgpt]"));

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn sanitize_mcp_id_collapses_invalid_runs() {
        assert_eq!(sanitize_mcp_id("a  b"), "a-b");
        assert_eq!(sanitize_mcp_id("a--b"), "a--b");
        assert_eq!(sanitize_mcp_id("My.Server!"), "my-server");
        assert_eq!(sanitize_mcp_id("..."), "mcp-server");
    }
}
