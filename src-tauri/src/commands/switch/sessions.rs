//! 跨工具统一会话浏览器与一键 Resume（Rust 桌面端）
//!
//! 只读扫描主流 Coding CLI 的真实本地会话文件：
//! - Claude Code：`~/.claude/projects/<project>/*.jsonl`（`claude --resume <id>`）
//! - Codex / ChatGPT Desktop：`~/.codex/sessions/**/*.jsonl`（`codex resume <id>`）
//! - Gemini CLI：`~/.gemini/tmp/*/chats/*.json`（`gemini --resume <id>`）
//!
//! 安全不变量：所有详情读取与清理操作均严格校验 canonical 路径落在已知会话根目录下。

use super::db::{
    commit_session_usage_batch_conn, list_model_pricing_conn, list_session_usage_files_map_conn,
    SessionUsageDailyRow, SessionUsageFileMeta,
};
use super::router::rectifier::{estimate_cost_with_multiplier, match_custom_pricing};
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Instant, UNIX_EPOCH};

const MAX_SCAN_JSONL_LINES: usize = 5_000;
const MAX_USAGE_JSONL_LINES: usize = 100_000;
const MAX_DETAIL_SCAN_LINES: usize = 20_000;
const MAX_DETAIL_MESSAGES: usize = 200;
const MAX_JSONL_LINE_BYTES: usize = 256 * 1024;
const MAX_JSON_SESSION_BYTES: u64 = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSessionSummary {
    pub id: String,
    pub app_id: String,
    pub app_name: String,
    pub project: String,
    pub cwd: String,
    pub title: String,
    pub message_count: usize,
    pub updated_at: String,
    pub updated_ms: u64,
    pub file_path: String,
    pub resume_cmd: String,
    pub bytes: u64,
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

fn expand_env_dir(var: &str, home_dir: &Path) -> Option<PathBuf> {
    let raw = std::env::var(var).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "~" {
        return Some(home_dir.to_path_buf());
    }
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        return Some(home_dir.join(rest));
    }
    Some(PathBuf::from(trimmed))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RootKind {
    Claude,
    Codex,
    Gemini,
    OpenCodeJson,
    HermesJsonl,
    Pi,
    OhMyPi,
    QwenJsonl,
    QwenGemini,
    Kimi,
    OpenClawAgents,
    OpenClaw,
}

fn session_roots(home_dir: &Path) -> Vec<(&'static str, &'static str, RootKind, PathBuf)> {
    let claude_dir =
        expand_env_dir("CLAUDE_CONFIG_DIR", home_dir).unwrap_or_else(|| home_dir.join(".claude"));
    let codex_dir =
        expand_env_dir("CODEX_HOME", home_dir).unwrap_or_else(|| home_dir.join(".codex"));
    let hermes_dir =
        expand_env_dir("HERMES_HOME", home_dir).unwrap_or_else(|| home_dir.join(".hermes"));
    let kimi_dir =
        expand_env_dir("KIMI_CODE_HOME", home_dir).unwrap_or_else(|| home_dir.join(".kimi"));
    vec![
        (
            "claude-code",
            "Claude Code",
            RootKind::Claude,
            claude_dir.join("projects"),
        ),
        (
            "codex",
            "Codex / ChatGPT",
            RootKind::Codex,
            codex_dir.join("sessions"),
        ),
        (
            "gemini-cli",
            "Gemini CLI",
            RootKind::Gemini,
            home_dir.join(".gemini").join("tmp"),
        ),
        (
            "opencode",
            "OpenCode",
            RootKind::OpenCodeJson,
            home_dir
                .join(".local")
                .join("share")
                .join("opencode")
                .join("storage")
                .join("session"),
        ),
        (
            "opencode",
            "OpenCode",
            RootKind::OpenCodeJson,
            home_dir
                .join(".openclaw")
                .join("clawpanel")
                .join("opencode")
                .join("home")
                .join("data")
                .join("opencode")
                .join("storage")
                .join("session"),
        ),
        (
            "hermes",
            "Hermes Agent",
            RootKind::HermesJsonl,
            hermes_dir.join("sessions"),
        ),
        (
            "pi",
            "Pi",
            RootKind::Pi,
            home_dir.join(".pi").join("agent").join("sessions"),
        ),
        (
            "pi",
            "Pi",
            RootKind::Pi,
            home_dir
                .join(".openclaw")
                .join("clawpanel")
                .join("pi")
                .join("home")
                .join("agent")
                .join("sessions"),
        ),
        (
            "oh-my-pi",
            "Oh My Pi",
            RootKind::OhMyPi,
            home_dir.join(".omp").join("agent").join("sessions"),
        ),
        (
            "qwen-code",
            "Qwen Code",
            RootKind::QwenJsonl,
            home_dir.join(".qwen").join("projects"),
        ),
        (
            "qwen-code",
            "Qwen Code",
            RootKind::QwenGemini,
            home_dir.join(".qwen").join("tmp"),
        ),
        (
            "kimi-code",
            "Kimi Code",
            RootKind::Kimi,
            kimi_dir.join("sessions"),
        ),
        (
            "kimi-code",
            "Kimi Code",
            RootKind::Kimi,
            home_dir.join(".kimi-code").join("sessions"),
        ),
        (
            "openclaw",
            "OpenClaw",
            RootKind::OpenClawAgents,
            home_dir.join(".openclaw").join("agents"),
        ),
        (
            "openclaw",
            "OpenClaw",
            RootKind::OpenClaw,
            home_dir.join(".openclaw").join("sessions"),
        ),
    ]
}

fn sqlite_session_dbs(home_dir: &Path) -> Vec<(&'static str, &'static str, PathBuf)> {
    let hermes_dir =
        expand_env_dir("HERMES_HOME", home_dir).unwrap_or_else(|| home_dir.join(".hermes"));
    vec![
        (
            "opencode",
            "OpenCode",
            home_dir
                .join(".local")
                .join("share")
                .join("opencode")
                .join("opencode.db"),
        ),
        (
            "opencode",
            "OpenCode",
            home_dir
                .join(".openclaw")
                .join("clawpanel")
                .join("opencode")
                .join("home")
                .join("data")
                .join("opencode")
                .join("opencode.db"),
        ),
        ("hermes", "Hermes Agent", hermes_dir.join("state.db")),
    ]
}

fn project_label_from_cwd(cwd: &str, fallback: &str) -> String {
    let trimmed = cwd.trim();
    if !trimmed.is_empty() {
        let clean = trimmed.trim_end_matches(['/', '\\']);
        if let Some(name) = clean.rsplit(['/', '\\']).find(|s| !s.is_empty()) {
            return name.to_string();
        }
        return trimmed.to_string();
    }
    fallback.to_string()
}

fn is_safe_session_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn format_session_path_arg(bin: &str, file_path: &Path) -> String {
    let raw = file_path.to_string_lossy();
    if raw.is_empty() {
        return String::new();
    }
    #[cfg(target_os = "windows")]
    {
        // Windows 下的 cmd / PowerShell 参数安全校验：拒绝换行、NUL、双引号及环境变量/子表达式展开字符
        if raw
            .chars()
            .any(|c| c.is_control() || matches!(c, '"' | '%' | '$' | '`'))
        {
            return String::new();
        }
        format!("{bin} --session \"{raw}\"")
    }
    #[cfg(not(target_os = "windows"))]
    {
        if raw.chars().any(|c| c.is_control()) {
            return String::new();
        }
        // POSIX shell 使用单引号转义，彻底屏蔽 $, `, ;, && 等元字符展开
        let escaped = raw.replace('\'', "'\\''");
        format!("{bin} --session '{escaped}'")
    }
}

fn resume_cmd_for(app_id: &str, session_id: &str, file_path: &Path) -> String {
    if app_id == "openclaw" {
        return "openclaw".into();
    }
    if app_id == "pi" {
        return format_session_path_arg("pi", file_path);
    }
    if app_id == "oh-my-pi" {
        return format_session_path_arg("omp", file_path);
    }
    // 严格校验 session_id 白名单，阻断恢复命令注入
    if !is_safe_session_id(session_id) {
        return String::new();
    }
    match app_id {
        "claude-code" => format!("claude --resume {session_id}"),
        "codex" => format!("codex resume {session_id}"),
        "gemini-cli" => format!("gemini --resume {session_id}"),
        "opencode" => format!("opencode -s {session_id}"),
        "hermes" => format!("hermes --resume {session_id}"),
        "qwen-code" => format!("qwen --resume {session_id}"),
        "kimi-code" => format!("kimi --session {session_id}"),
        _ => {
            if is_safe_session_id(app_id) {
                format!("{app_id} --resume {session_id}")
            } else {
                String::new()
            }
        }
    }
}

fn collect_files(dir: &Path, ext: &str, max_depth: usize, out: &mut Vec<(PathBuf, u64, u64)>) {
    if max_depth == 0 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_files(&p, ext, max_depth - 1, out);
        } else if meta.is_file()
            && p.extension()
                .and_then(|s| s.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case(ext))
        {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push((p, mtime, meta.len()));
        }
    }
}

fn ms_to_iso(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    chrono::DateTime::from_timestamp(secs, ((ms % 1000) * 1_000_000) as u32)
        // 对齐 Node Date.toISOString() 毫秒精度
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn extract_text_snippet(val: &Value) -> String {
    match val {
        Value::String(s) => s.trim().to_string(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|b| {
                if let Some(s) = b.as_str() {
                    return Some(s);
                }
                b.get("text")
                    .or_else(|| b.get("content"))
                    .or_else(|| b.get("input_text"))
                    .or_else(|| b.get("output_text"))
                    .and_then(Value::as_str)
            })
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .to_string(),
        Value::Object(obj) => obj
            .get("text")
            .or_else(|| obj.get("content"))
            .map(extract_text_snippet)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum JsonlEntryKind {
    Primary,
    CodexEvent,
    KimiPart,
}

fn extract_jsonl_entry(v: &Value) -> Option<(JsonlEntryKind, String, String)> {
    let top_type = v.get("type").and_then(Value::as_str).unwrap_or("");
    // Codex event_msg（user_message / agent_message）：保留用于兜底，存在 response_item 时自动去重
    if top_type == "event_msg" {
        let ev_type = v
            .pointer("/payload/type")
            .and_then(Value::as_str)
            .unwrap_or("");
        let msg = v
            .pointer("/payload/message")
            .map(extract_text_snippet)
            .unwrap_or_default();
        if !msg.is_empty() {
            if ev_type == "user_message" {
                return Some((JsonlEntryKind::CodexEvent, "user".into(), msg));
            }
            if ev_type == "agent_message" {
                return Some((JsonlEntryKind::CodexEvent, "assistant".into(), msg));
            }
        }
        return None;
    }
    // Codex response_item
    if top_type == "response_item" {
        let p_role = v
            .pointer("/payload/role")
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(p_role, "user" | "assistant") {
            let txt = v
                .pointer("/payload/content")
                .map(extract_text_snippet)
                .unwrap_or_default();
            if !txt.is_empty() {
                return Some((JsonlEntryKind::Primary, p_role.into(), txt));
            }
        }
        return None;
    }

    // Kimi wire.jsonl 支持顶层或 message 信封格式的 TurnBegin / ContentPart
    let kimi_type = v
        .pointer("/message/type")
        .and_then(Value::as_str)
        .unwrap_or(top_type);
    let kimi_payload = v
        .pointer("/message/payload")
        .or_else(|| v.get("payload"))
        .unwrap_or(&Value::Null);
    if kimi_type == "TurnBegin" {
        let txt = kimi_payload
            .get("user_input")
            .or_else(|| v.pointer("/message/content"))
            .map(extract_text_snippet)
            .unwrap_or_default();
        if !txt.is_empty() {
            return Some((JsonlEntryKind::Primary, "user".into(), txt));
        }
        return None;
    }
    if kimi_type == "ContentPart" {
        let part_type = kimi_payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(part_type, "" | "text" | "output_text" | "input_text") {
            let txt = kimi_payload
                .get("text")
                .or_else(|| kimi_payload.get("content"))
                .map(extract_text_snippet)
                .unwrap_or_default();
            if !txt.is_empty() {
                return Some((JsonlEntryKind::KimiPart, "assistant".into(), txt));
            }
        }
        return None;
    }

    let role = v
        .pointer("/message/role")
        .or_else(|| v.pointer("/payload/role"))
        .or_else(|| v.get("role"))
        .or_else(|| v.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(role, "user" | "assistant") {
        return None;
    }
    let text = v
        .pointer("/message/content")
        .or_else(|| v.pointer("/payload/content"))
        .or_else(|| v.get("content"))
        .or_else(|| v.get("text"))
        .map(extract_text_snippet)
        .unwrap_or_default();
    if text.is_empty() {
        None
    } else {
        Some((JsonlEntryKind::Primary, role.to_string(), text))
    }
}

struct BoilerplateRegexes {
    tag_blocks: Vec<(Regex, Regex)>,
    agents_header: Regex,
    leading_hashes: Regex,
    automation_name: Regex,
}

fn boilerplate_regexes() -> &'static BoilerplateRegexes {
    static RE: OnceLock<BoilerplateRegexes> = OnceLock::new();
    RE.get_or_init(|| {
        let tags = [
            "INSTRUCTIONS",
            "environment_context",
            "external_automation_run",
            "system-reminder",
            "user_instructions",
            "permissions instructions",
            "collaboration_mode",
            "git-context",
            "system",
            "turn_aborted",
            "local-command-caveat",
            "command-name",
            "command-message",
            "command-args",
            "local-command-stdout",
        ];
        let tag_blocks = tags
            .iter()
            .filter_map(|tag| {
                let closed = Regex::new(&format!(r"(?is)<{tag}(?:\s[^>]*)?>.*?</{tag}>")).ok()?;
                let unclosed = Regex::new(&format!(r"(?is)<{tag}(?:\s[^>]*)?>.*$")).ok()?;
                Some((closed, unclosed))
            })
            .collect();
        BoilerplateRegexes {
            tag_blocks,
            agents_header: Regex::new(r"(?im)^#+\s*AGENTS\.md\b[^\r\n]*").unwrap(),
            leading_hashes: Regex::new(r"^#+\s*").unwrap(),
            automation_name: Regex::new(
                r"(?is)<external_automation_run[^>]*>.*?Automation:\s*([^\r\n<]+)",
            )
            .unwrap(),
        }
    })
}

fn extract_automation_fallback_title(raw_text: &str) -> Option<String> {
    let cap = boilerplate_regexes().automation_name.captures(raw_text)?;
    let name = cap.get(1)?.as_str().trim();
    if name.is_empty() {
        return None;
    }
    let label = format!("[自动化] {name}");
    Some(label.chars().take(80).collect())
}

/// 剥离 Codex/Claude/Kimi 注入的规则、上下文与自动化包装标签，提取首条真实人类消息并规整至 80 字符
pub(crate) fn extract_clean_session_title(raw_text: &str) -> String {
    let mut text = raw_text.trim().to_string();
    if text.is_empty() {
        return String::new();
    }
    let re = boilerplate_regexes();
    for (closed, unclosed) in &re.tag_blocks {
        text = closed.replace_all(&text, " ").into_owned();
        text = unclosed.replace_all(&text, " ").into_owned();
    }
    text = re.agents_header.replace_all(&text, " ").into_owned();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    const PREFIXES: &[&str] = &[
        "you are codex",
        "you are claude",
        "this session is being continued from a previous conversation",
        "caveat: the messages below were generated by the user while running local commands",
    ];
    if PREFIXES.iter().any(|p| lower.starts_with(p)) {
        return String::new();
    }
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    let no_hash = re.leading_hashes.replace(&collapsed, "");
    let final_clean = no_hash.trim();
    if final_clean.is_empty() {
        return String::new();
    }
    final_clean.chars().take(80).collect()
}

/// 有界前向流式行扫描：分块读取 64KB，遇到超过 MAX_JSONL_LINE_BYTES（256KB）的单行（如超大 Base64 截图）直接流式丢弃跳过，避免内存暴涨
fn for_each_bounded_jsonl_line(file: &mut File, max_lines: usize, mut cb: impl FnMut(&str)) {
    let mut chunk = vec![0u8; STREAM_CHUNK_BYTES];
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut oversized = false;
    let mut line_count = 0usize;

    while let Ok(n) = file.read(&mut chunk) {
        if n == 0 {
            break;
        }
        let mut start = 0usize;
        for (i, &b) in chunk[..n].iter().enumerate() {
            if b == b'\n' {
                if !oversized {
                    let seg = &chunk[start..i];
                    if line_buf.len() + seg.len() <= MAX_JSONL_LINE_BYTES {
                        line_buf.extend_from_slice(seg);
                    } else {
                        oversized = true;
                        line_buf.clear();
                    }
                }
                line_count += 1;
                if !oversized && !line_buf.is_empty() {
                    let text = String::from_utf8_lossy(&line_buf);
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        cb(trimmed);
                    }
                }
                line_buf.clear();
                oversized = false;
                start = i + 1;
                if line_count >= max_lines {
                    return;
                }
            }
        }
        if start < n && !oversized {
            let tail = &chunk[start..n];
            if line_buf.len() + tail.len() <= MAX_JSONL_LINE_BYTES {
                line_buf.extend_from_slice(tail);
            } else {
                oversized = true;
                line_buf.clear();
            }
        }
    }

    if !oversized && !line_buf.is_empty() && line_count < max_lines {
        let text = String::from_utf8_lossy(&line_buf);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            cb(trimmed);
        }
    }
}

fn summarize_jsonl_session(
    app_id: &str,
    app_name: &str,
    file_path: &Path,
    mtime: u64,
    bytes: u64,
) -> Option<CliSessionSummary> {
    let mut file = File::open(file_path).ok()?;
    let stem = file_path.file_stem()?.to_string_lossy().to_string();
    let raw_parent = file_path
        .parent()
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let dir_fallback = if app_id == "openclaw" && raw_parent == "sessions" {
        file_path
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .filter(|s| !s.is_empty() && s != ".openclaw")
            .unwrap_or_else(|| "openclaw".to_string())
    } else {
        raw_parent
    };

    let mut session_id = if app_id == "kimi-code" {
        file_path
            .parent()
            .and_then(|p| p.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| stem.clone())
    } else {
        stem.clone()
    };
    let mut cwd = String::new();
    let mut title = String::new();
    let mut automation_title = String::new();
    let mut event_title = String::new();
    let mut event_auto_title = String::new();
    let mut primary_count = 0usize;
    let mut event_msg_count = 0usize;
    let mut prev_was_kimi_part = false;

    for_each_bounded_jsonl_line(&mut file, MAX_SCAN_JSONL_LINES, |trimmed| {
        if !trimmed.starts_with('{') {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        if let Some(sid) = v
            .get("sessionId")
            .or_else(|| {
                if v.get("type").and_then(Value::as_str) == Some("session") {
                    v.get("id")
                } else {
                    None
                }
            })
            .or_else(|| {
                if v.get("type").and_then(Value::as_str) == Some("session_meta") {
                    v.pointer("/payload/id")
                } else {
                    None
                }
            })
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            session_id = sid.to_string();
        }
        if cwd.is_empty() {
            if let Some(dir) = v
                .get("cwd")
                .or_else(|| v.pointer("/payload/cwd"))
                .or_else(|| v.get("workingDirectory"))
                .or_else(|| v.get("directory"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                cwd = dir.to_string();
            }
        }
        if let Some((kind, role, txt)) = extract_jsonl_entry(&v) {
            match kind {
                JsonlEntryKind::CodexEvent => {
                    event_msg_count += 1;
                    if event_title.is_empty() && role == "user" {
                        let cleaned = extract_clean_session_title(&txt);
                        if !cleaned.is_empty() {
                            event_title = cleaned;
                        } else if event_auto_title.is_empty() {
                            if let Some(auto_t) = extract_automation_fallback_title(&txt) {
                                event_auto_title = auto_t;
                            }
                        }
                    }
                }
                JsonlEntryKind::KimiPart => {
                    if !prev_was_kimi_part {
                        primary_count += 1;
                        prev_was_kimi_part = true;
                    }
                }
                JsonlEntryKind::Primary => {
                    prev_was_kimi_part = false;
                    primary_count += 1;
                    if title.is_empty() && role == "user" {
                        let cleaned = extract_clean_session_title(&txt);
                        if !cleaned.is_empty() {
                            title = cleaned;
                        } else if automation_title.is_empty() {
                            if let Some(auto_t) = extract_automation_fallback_title(&txt) {
                                automation_title = auto_t;
                            }
                        }
                    }
                }
            }
        }
    });

    // 若存在 response_item 等主消息流，则自动忽略 Codex 镜像 event_msg，避免消息计数翻倍
    let msg_count = if primary_count > 0 {
        primary_count
    } else {
        event_msg_count
    };
    if title.is_empty() {
        title = if !event_title.is_empty() {
            event_title
        } else if !automation_title.is_empty() {
            automation_title
        } else if !event_auto_title.is_empty() {
            event_auto_title
        } else {
            stem
        };
    }
    let project = project_label_from_cwd(&cwd, &dir_fallback);
    let resume_cmd = resume_cmd_for(app_id, &session_id, file_path);
    Some(CliSessionSummary {
        id: session_id,
        app_id: app_id.into(),
        app_name: app_name.into(),
        project,
        cwd,
        title,
        message_count: msg_count,
        updated_at: ms_to_iso(mtime),
        updated_ms: mtime,
        file_path: file_path.to_string_lossy().into_owned(),
        resume_cmd,
        bytes,
    })
}

fn summarize_chat_json_session(
    app_id: &str,
    app_name: &str,
    file_path: &Path,
    mtime: u64,
    bytes: u64,
) -> Option<CliSessionSummary> {
    if bytes > MAX_JSON_SESSION_BYTES {
        return None;
    }
    let meta_len = std::fs::metadata(file_path).ok()?.len();
    if meta_len > MAX_JSON_SESSION_BYTES {
        return None;
    }
    let raw = std::fs::read_to_string(file_path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let stem = file_path.file_stem()?.to_string_lossy().to_string();
    let session_id = v
        .get("sessionId")
        .or_else(|| v.get("id"))
        .and_then(Value::as_str)
        .unwrap_or(&stem)
        .to_string();
    let cwd = v
        .get("cwd")
        .or_else(|| v.get("workingDirectory"))
        .or_else(|| v.get("workspacePath"))
        .or_else(|| v.get("directory"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let fallback_proj = file_path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let msgs = v.get("messages").and_then(Value::as_array);
    let msg_count = msgs.map(|a| a.len()).unwrap_or(0);
    let title = msgs
        .and_then(|arr| {
            arr.iter()
                .filter(|m| {
                    matches!(
                        m.get("type")
                            .or_else(|| m.get("role"))
                            .and_then(Value::as_str),
                        Some("user")
                    )
                })
                .filter_map(|m| {
                    m.get("content")
                        .or_else(|| m.get("parts"))
                        .or_else(|| m.get("text"))
                        .map(extract_text_snippet)
                })
                .map(|s| extract_clean_session_title(&s))
                .find(|s| !s.is_empty())
        })
        .or_else(|| {
            v.get("title")
                .and_then(Value::as_str)
                .map(extract_clean_session_title)
        })
        .filter(|s| !s.is_empty())
        .unwrap_or(stem);
    Some(CliSessionSummary {
        id: session_id.clone(),
        app_id: app_id.into(),
        app_name: app_name.into(),
        project: project_label_from_cwd(&cwd, &fallback_proj),
        cwd,
        title,
        message_count: msg_count,
        updated_at: ms_to_iso(mtime),
        updated_ms: mtime,
        file_path: file_path.to_string_lossy().into_owned(),
        resume_cmd: resume_cmd_for(app_id, &session_id, file_path),
        bytes,
    })
}

fn summarize_opencode_json_session(
    file_path: &Path,
    mtime: u64,
    bytes: u64,
) -> Option<CliSessionSummary> {
    if bytes > MAX_JSON_SESSION_BYTES {
        return None;
    }
    let meta_len = std::fs::metadata(file_path).ok()?.len();
    if meta_len > MAX_JSON_SESSION_BYTES {
        return None;
    }
    let raw = std::fs::read_to_string(file_path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let stem = file_path.file_stem()?.to_string_lossy().to_string();
    let session_id = v
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();
    let cwd = v
        .get("directory")
        .or_else(|| v.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let title = v
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect())
        .unwrap_or_else(|| session_id.clone());
    let updated_ms = v
        .pointer("/time/updated")
        .and_then(Value::as_u64)
        .unwrap_or(mtime);
    Some(CliSessionSummary {
        id: session_id.clone(),
        app_id: "opencode".into(),
        app_name: "OpenCode".into(),
        project: project_label_from_cwd(&cwd, "opencode"),
        cwd,
        title,
        message_count: 0,
        updated_at: ms_to_iso(updated_ms),
        updated_ms,
        file_path: file_path.to_string_lossy().into_owned(),
        resume_cmd: resume_cmd_for("opencode", &session_id, file_path),
        bytes,
    })
}

fn query_sqlite_sessions(
    app_id: &str,
    app_name: &str,
    db_path: &Path,
    out: &mut Vec<CliSessionSummary>,
) {
    if !db_path.is_file() {
        return;
    }
    let Ok(conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let db_str = db_path.to_string_lossy();
    if app_id == "opencode" {
        let with_cnt = "SELECT s.id, COALESCE(s.title, ''), COALESCE(s.directory, ''), COALESCE(s.time_updated, 0), (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) FROM session s ORDER BY s.time_updated DESC LIMIT 200";
        let fallback_sql = "SELECT id, COALESCE(title, ''), COALESCE(directory, ''), COALESCE(time_updated, 0), 0 FROM session ORDER BY time_updated DESC LIMIT 200";
        if let Ok(mut stmt) = conn
            .prepare(with_cnt)
            .or_else(|_| conn.prepare(fallback_sql))
        {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3).unwrap_or(0),
                    r.get::<_, i64>(4).unwrap_or(0),
                ))
            }) {
                for row in rows.flatten() {
                    let updated_ms = row.3.max(0) as u64;
                    let title = if row.1.is_empty() {
                        row.0.clone()
                    } else {
                        row.1.chars().take(120).collect()
                    };
                    out.push(CliSessionSummary {
                        id: row.0.clone(),
                        app_id: app_id.into(),
                        app_name: app_name.into(),
                        project: project_label_from_cwd(&row.2, "opencode"),
                        cwd: row.2,
                        title,
                        message_count: row.4.max(0) as usize,
                        updated_at: ms_to_iso(updated_ms),
                        updated_ms,
                        file_path: format!("sqlite://{db_str}#{}", row.0),
                        resume_cmd: resume_cmd_for("opencode", &row.0, db_path),
                        bytes: 0,
                    });
                }
            }
        }
    } else if app_id == "hermes" {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, COALESCE(title, ''), COALESCE(started_at, 0), COALESCE(message_count, 0) FROM sessions ORDER BY started_at DESC LIMIT 200",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, f64>(2).unwrap_or(0.0),
                    r.get::<_, i64>(3).unwrap_or(0),
                ))
            }) {
                for row in rows.flatten() {
                    let raw_ts = row.2.max(0.0);
                    let updated_ms = if raw_ts > 1e12 {
                        raw_ts as u64
                    } else {
                        (raw_ts * 1000.0) as u64
                    };
                    let title = if row.1.is_empty() {
                        row.0.clone()
                    } else {
                        row.1.chars().take(120).collect()
                    };
                    out.push(CliSessionSummary {
                        id: row.0.clone(),
                        app_id: app_id.into(),
                        app_name: app_name.into(),
                        project: "hermes".into(),
                        cwd: String::new(),
                        title,
                        message_count: row.3.max(0) as usize,
                        updated_at: ms_to_iso(updated_ms),
                        updated_ms,
                        file_path: format!("sqlite://{db_str}#{}", row.0),
                        resume_cmd: resume_cmd_for("hermes", &row.0, db_path),
                        bytes: 0,
                    });
                }
            }
        }
    }
}

pub fn list_sessions_in(
    home_dir: &Path,
    app_filter: Option<&str>,
    query: Option<&str>,
    limit: usize,
) -> Value {
    let mut candidates: Vec<(&'static str, &'static str, RootKind, PathBuf, u64, u64)> = Vec::new();
    let filter = app_filter.map(str::trim).filter(|s| !s.is_empty());
    let mut visited_roots: HashSet<PathBuf> = HashSet::new();

    for (app_id, app_name, kind, root) in session_roots(home_dir) {
        if let Some(f) = filter {
            if f != app_id && !(f == "chatgpt" && app_id == "codex") {
                continue;
            }
        }
        if !root.is_dir() {
            continue;
        }
        let canon_root = root.canonicalize().unwrap_or_else(|_| root.clone());
        if !visited_roots.insert(canon_root) {
            continue;
        }
        let ext = match kind {
            RootKind::Gemini | RootKind::QwenGemini | RootKind::OpenCodeJson => "json",
            _ => "jsonl",
        };
        let mut files = Vec::new();
        collect_files(&root, ext, 5, &mut files);
        for (p, mtime, bytes) in files {
            if matches!(kind, RootKind::Gemini | RootKind::QwenGemini)
                && !p
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "chats")
            {
                continue;
            }
            if kind == RootKind::OpenClawAgents
                && !p
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "sessions")
            {
                continue;
            }
            if kind == RootKind::Kimi {
                let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if fname != "wire.jsonl" && fname != "context.jsonl" {
                    continue;
                }
                if fname == "context.jsonl"
                    && p.parent().is_some_and(|d| d.join("wire.jsonl").is_file())
                {
                    continue;
                }
            }
            candidates.push((app_id, app_name, kind, p, mtime, bytes));
        }
    }

    // 先收集各只读 SQLite 索引（若存在）
    let mut db_items: Vec<CliSessionSummary> = Vec::new();
    let mut visited_dbs: HashSet<PathBuf> = HashSet::new();
    for (app_id, app_name, db_path) in sqlite_session_dbs(home_dir) {
        if let Some(f) = filter {
            if f != app_id {
                continue;
            }
        }
        if !db_path.is_file() {
            continue;
        }
        let canon_db = db_path.canonicalize().unwrap_or_else(|_| db_path.clone());
        if visited_dbs.insert(canon_db) {
            query_sqlite_sessions(app_id, app_name, &db_path, &mut db_items);
        }
    }

    candidates.sort_by_key(|a| Reverse(a.4));
    let cap = limit.clamp(1, 200);
    // 统一使用 Unicode 大小写不敏感匹配，与 Node 侧保持一致
    let q_low = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());

    let mut sessions = Vec::new();
    let mut seen_ids: HashSet<(String, String)> = HashSet::new();
    // 记录所有 SQLite 已纳管的 (app_id, id)，优先采用含真实消息的数据库记录，避免被 OpenCode storage/session/*.json 空壳遮蔽
    let db_owned_ids: HashSet<(String, String)> = db_items
        .iter()
        .map(|s| (s.app_id.clone(), s.id.clone()))
        .collect();
    let mut top_heap: BinaryHeap<Reverse<u64>> = BinaryHeap::new();
    let push_top_heap = |ms: u64, heap: &mut BinaryHeap<Reverse<u64>>| {
        heap.push(Reverse(ms));
        if heap.len() > cap {
            heap.pop();
        }
    };

    for s in db_items {
        if !seen_ids.insert((s.app_id.clone(), s.id.clone())) {
            continue;
        }
        if let Some(ref q) = q_low {
            let hay = format!(
                "{} {} {} {} {}",
                s.title, s.project, s.cwd, s.id, s.app_name
            )
            .to_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        push_top_heap(s.updated_ms, &mut top_heap);
        sessions.push(s);
    }

    // 预计算最后一个 OpenCodeJson 候选下标：其余候选文件的 updated_ms 均严格等于 mtime，可安全以 mtime < cutoff 早退
    let last_opencode_json_idx = candidates
        .iter()
        .rposition(|c| c.2 == RootKind::OpenCodeJson);

    for (idx, (app_id, app_name, kind, p, mtime, bytes)) in candidates.into_iter().enumerate() {
        if top_heap.len() >= cap
            && mtime < top_heap.peek().map(|r| r.0).unwrap_or(0)
            && last_opencode_json_idx.is_none_or(|end| idx > end)
        {
            break;
        }
        let item = match kind {
            RootKind::Gemini | RootKind::QwenGemini => {
                summarize_chat_json_session(app_id, app_name, &p, mtime, bytes)
            }
            RootKind::OpenCodeJson => summarize_opencode_json_session(&p, mtime, bytes),
            _ => summarize_jsonl_session(app_id, app_name, &p, mtime, bytes),
        };
        let Some(s) = item else { continue };
        let key = (s.app_id.clone(), s.id.clone());
        if kind == RootKind::OpenCodeJson && db_owned_ids.contains(&key) {
            continue;
        }
        if let Some(ref q) = q_low {
            let hay = format!(
                "{} {} {} {} {}",
                s.title, s.project, s.cwd, s.id, s.app_name
            )
            .to_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        if !seen_ids.insert(key) {
            continue;
        }
        push_top_heap(s.updated_ms, &mut top_heap);
        sessions.push(s);
    }

    sessions.sort_by_key(|a| Reverse(a.updated_ms));
    sessions.truncate(cap);

    json!({
        "sessions": sessions,
        "count": sessions.len(),
    })
}

fn validate_session_file_in(home_dir: &Path, file_path: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(file_path);
    let canon = target
        .canonicalize()
        .map_err(|_| "会话文件不存在或无法访问".to_string())?;
    let ext = canon
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "jsonl" && ext != "json" {
        return Err("安全限制：仅允许访问 .jsonl / .json 会话文件".into());
    }
    let in_known_root = session_roots(home_dir)
        .into_iter()
        .filter_map(|(_, _, kind, r)| r.canonicalize().ok().map(|cr| (kind, cr)))
        .any(|(kind, r)| {
            if !canon.starts_with(&r) {
                return false;
            }
            let expected_ext = match kind {
                RootKind::Gemini | RootKind::QwenGemini | RootKind::OpenCodeJson => "json",
                _ => "jsonl",
            };
            if ext != expected_ext {
                return false;
            }
            // 与扫描白名单严格对齐：禁止删除/读取非 chats 目录、非 sessions 目录及 Kimi 其他状态文件
            if matches!(kind, RootKind::Gemini | RootKind::QwenGemini)
                && !canon
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "chats")
            {
                return false;
            }
            if kind == RootKind::OpenClawAgents
                && !canon
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "sessions")
            {
                return false;
            }
            if kind == RootKind::Kimi {
                let fname = canon.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if fname != "wire.jsonl" && fname != "context.jsonl" {
                    return false;
                }
            }
            true
        });
    if !in_known_root {
        return Err("安全限制：目标路径不在受支持的 CLI 会话目录内".into());
    }
    Ok(canon)
}

fn read_sqlite_session_detail(home_dir: &Path, uri: &str) -> Result<Value, String> {
    let rest = uri.strip_prefix("sqlite://").unwrap_or("");
    // 使用 rsplit_once 避免本地目录路径中包含 '#' 时错误切分
    let (db_raw, sid) = rest
        .rsplit_once('#')
        .ok_or_else(|| "无效的 SQLite 会话标识".to_string())?;
    let db_canon = PathBuf::from(db_raw)
        .canonicalize()
        .map_err(|_| "会话数据库不存在".to_string())?;
    let allowed = sqlite_session_dbs(home_dir)
        .into_iter()
        .filter_map(|(app_id, _, p)| p.canonicalize().ok().map(|cp| (app_id, cp)))
        .find(|(_, cp)| *cp == db_canon)
        .ok_or_else(|| "安全限制：SQLite 数据库不在受支持的会话白名单内".to_string())?;

    let conn = Connection::open_with_flags(
        &db_canon,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("只读打开会话库失败: {e}"))?;

    let mut messages = Vec::new();
    if allowed.0 == "hermes" {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT COALESCE(role, 'message'), COALESCE(content, '') FROM messages WHERE session_id = ?1 ORDER BY rowid DESC LIMIT 200",
        ) {
            if let Ok(rows) = stmt.query_map([sid], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                let mut collected: Vec<(String, String)> = rows.flatten().collect();
                collected.reverse();
                for (role, text) in collected {
                    if !text.trim().is_empty() {
                        messages.push(
                            json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }),
                        );
                    }
                }
            }
        }
    } else if allowed.0 == "opencode" {
        let mut stmt_opt = conn
            .prepare("SELECT id, COALESCE(data, '') FROM message WHERE session_id = ?1 ORDER BY time_created DESC LIMIT 200")
            .ok();
        if stmt_opt.is_none() {
            stmt_opt = conn
                .prepare("SELECT '', COALESCE(data, '') FROM message WHERE session_id = ?1 ORDER BY time_created DESC LIMIT 200")
                .ok();
        }
        if let Some(mut stmt) = stmt_opt {
            if let Ok(rows) = stmt.query_map([sid], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                let mut collected: Vec<(String, String)> = rows.flatten().collect();
                collected.reverse();
                let mut part_stmt = conn
                    .prepare("SELECT COALESCE(data, '') FROM part WHERE message_id = ?1 ORDER BY time_created ASC, id ASC")
                    .or_else(|_| conn.prepare("SELECT COALESCE(data, '') FROM part WHERE message_id = ?1 ORDER BY rowid ASC"))
                    .ok();
                for (msg_id, raw) in collected {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                        let role = v.get("role").and_then(Value::as_str).unwrap_or("message");
                        let mut text = v
                            .get("content")
                            .or_else(|| v.get("text"))
                            .map(extract_text_snippet)
                            .unwrap_or_default();
                        if text.is_empty() && !msg_id.is_empty() {
                            if let Some(ref mut ps) = part_stmt {
                                if let Ok(part_rows) =
                                    ps.query_map([&msg_id], |r| r.get::<_, String>(0))
                                {
                                    let mut parts_text = Vec::new();
                                    for p_raw in part_rows.flatten() {
                                        if let Ok(pv) = serde_json::from_str::<Value>(&p_raw) {
                                            let pt = pv
                                                .get("type")
                                                .and_then(Value::as_str)
                                                .unwrap_or("");
                                            if matches!(
                                                pt,
                                                "" | "text" | "input_text" | "output_text"
                                            ) {
                                                let s = pv
                                                    .get("text")
                                                    .or_else(|| pv.get("content"))
                                                    .map(extract_text_snippet)
                                                    .unwrap_or_default();
                                                if !s.is_empty() {
                                                    parts_text.push(s);
                                                }
                                            }
                                        }
                                    }
                                    if !parts_text.is_empty() {
                                        text = parts_text.join("\n");
                                    }
                                }
                            }
                        }
                        if !text.is_empty() {
                            messages.push(
                                json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }),
                            );
                        }
                    }
                }
            }
        }
    }
    Ok(json!({ "filePath": uri, "messages": messages }))
}

/// 从简单 `{ role, text }` 消息数组生成兜底轮次 turns（供 SQLite / 简化对话使用）
fn build_turns_from_simple_messages(messages: &[Value]) -> Vec<Value> {
    let mut turns: Vec<Value> = Vec::new();
    let mut cur_user = String::new();
    let mut cur_ts = String::new();
    let mut cur_asst: Vec<String> = Vec::new();

    let flush = |turns: &mut Vec<Value>,
                 user_text: &mut String,
                 ts: &mut String,
                 asst: &mut Vec<String>| {
        if user_text.is_empty() && asst.is_empty() {
            return;
        }
        let idx = turns.len() + 1;
        let preview: String = user_text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(120)
            .collect();
        let assistant_text: String = asst.join("\n\n").chars().take(6000).collect();
        turns.push(json!({
            "index": idx,
            "timestamp": ts.clone(),
            "userText": user_text.chars().take(3000).collect::<String>(),
            "userPreview": if preview.is_empty() { format!("Turn #{idx}") } else { preview },
            "thinking": [],
            "toolCalls": [],
            "assistantText": assistant_text,
            "failedCount": 0,
            "touchedFiles": [],
            "usage": { "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "reasoningTokens": 0 },
        }));
        user_text.clear();
        ts.clear();
        asst.clear();
    };

    for m in messages {
        let role = m.get("role").and_then(Value::as_str).unwrap_or("");
        let text = m.get("text").and_then(Value::as_str).unwrap_or("");
        if role == "user" {
            flush(&mut turns, &mut cur_user, &mut cur_ts, &mut cur_asst);
            cur_user = text.to_string();
        } else if !text.is_empty() {
            cur_asst.push(text.to_string());
        }
    }
    flush(&mut turns, &mut cur_user, &mut cur_ts, &mut cur_asst);
    turns
}

#[derive(Clone, Default)]
struct UsageBucket {
    turns: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
}

#[derive(Clone, Copy, Default)]
struct TokenSample {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
}

impl TokenSample {
    fn is_zero(&self) -> bool {
        self.input <= 0
            && self.output <= 0
            && self.cache_read <= 0
            && self.cache_write <= 0
            && self.reasoning <= 0
    }
}

fn val_i64(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(0)
            .max(0),
        _ => 0,
    }
}

fn normalize_day_str(raw: Option<&Value>, fallback_day: &str) -> String {
    if let Some(s) = raw.and_then(Value::as_str) {
        let t = s.trim();
        if t.len() >= 10 {
            let b = &t.as_bytes()[..10];
            if b[4] == b'-'
                && b[7] == b'-'
                && b[..4].iter().all(|c| c.is_ascii_digit())
                && b[5..7].iter().all(|c| c.is_ascii_digit())
                && b[8..10].iter().all(|c| c.is_ascii_digit())
            {
                return t[..10].to_string();
            }
        }
    }
    if let Some(n) = raw.and_then(Value::as_i64) {
        let ms = if n > 10_000_000_000 { n } else { n * 1000 };
        let iso = ms_to_iso(ms.max(0) as u64);
        if iso.len() >= 10 {
            return iso[..10].to_string();
        }
    }
    if let Some(f) = raw.and_then(Value::as_f64) {
        let ms = if f > 1e11 {
            f as u64
        } else {
            (f * 1000.0) as u64
        };
        let iso = ms_to_iso(ms);
        if iso.len() >= 10 {
            return iso[..10].to_string();
        }
    }
    fallback_day.to_string()
}

fn extract_generic_usage(u: &Value) -> Option<TokenSample> {
    let obj = u.as_object()?;
    let raw_in = val_i64(
        obj.get("input_tokens")
            .or_else(|| obj.get("prompt_tokens"))
            .or_else(|| obj.get("inputTokens"))
            .or_else(|| obj.get("input")),
    );
    let out = val_i64(
        obj.get("output_tokens")
            .or_else(|| obj.get("completion_tokens"))
            .or_else(|| obj.get("outputTokens"))
            .or_else(|| obj.get("output")),
    );
    let cr_direct = val_i64(
        obj.get("cache_read_input_tokens")
            .or_else(|| obj.get("cache_read_tokens"))
            .or_else(|| obj.get("cached"))
            .or_else(|| obj.get("cacheRead"))
            .or_else(|| u.pointer("/cache/read")),
    );
    let cr_oai = val_i64(
        obj.get("cached_input_tokens")
            .or_else(|| u.pointer("/prompt_tokens_details/cached_tokens"))
            .or_else(|| u.pointer("/input_tokens_details/cached_tokens")),
    );
    let cr = if cr_direct > 0 { cr_direct } else { cr_oai };
    let cw = val_i64(
        obj.get("cache_creation_input_tokens")
            .or_else(|| obj.get("cache_write_tokens"))
            .or_else(|| obj.get("cacheWrite"))
            .or_else(|| u.pointer("/cache/write")),
    );
    let reas = val_i64(
        obj.get("reasoning_tokens")
            .or_else(|| obj.get("reasoning_output_tokens"))
            .or_else(|| obj.get("thinking_tokens"))
            .or_else(|| obj.get("thoughts"))
            .or_else(|| obj.get("reasoning"))
            .or_else(|| u.pointer("/output_tokens_details/reasoning_tokens")),
    );
    // OpenAI / Codex 风格的 cached_input_tokens 通常包含在 input_tokens 内，拆分以免重复计费
    let input = if cr_oai > 0 && cr_direct == 0 && raw_in >= cr_oai {
        raw_in - cr_oai
    } else {
        raw_in
    };
    let s = TokenSample {
        input,
        output: out,
        cache_read: cr,
        cache_write: cw,
        reasoning: reas,
    };
    if s.is_zero() {
        None
    } else {
        Some(s)
    }
}

fn parse_jsonl_file_usage(
    app_id: &str,
    file_path: &Path,
    mtime: u64,
    pricing_rows: &[Value],
) -> Option<(SessionUsageFileMeta, Vec<SessionUsageDailyRow>)> {
    let mut file = File::open(file_path).ok()?;
    let bytes = file.metadata().ok()?.len();
    let fallback_day = ms_to_iso(mtime).chars().take(10).collect::<String>();
    let stem = file_path.file_stem()?.to_string_lossy().to_string();
    let raw_parent = file_path
        .parent()
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut session_id = if app_id == "kimi-code" {
        raw_parent.clone()
    } else {
        stem
    };
    let mut cwd = String::new();
    let mut current_model = String::new();
    let mut codex_prev_total: Option<TokenSample> = None;
    let mut dedup_msg_usage: HashMap<String, (String, String, TokenSample)> = HashMap::new();
    let mut buckets: HashMap<(String, String), UsageBucket> = HashMap::new();
    let mut seen_turns_per_day: HashMap<(String, String), i64> = HashMap::new();

    for_each_bounded_jsonl_line(&mut file, MAX_USAGE_JSONL_LINES, |trimmed| {
        if !trimmed.starts_with('{') {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        if let Some(sid) = v
            .get("sessionId")
            .or_else(|| {
                if v.get("type").and_then(Value::as_str) == Some("session") {
                    v.get("id")
                } else {
                    None
                }
            })
            .or_else(|| {
                if v.get("type").and_then(Value::as_str) == Some("session_meta") {
                    v.pointer("/payload/id")
                } else {
                    None
                }
            })
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            session_id = sid.to_string();
        }
        if cwd.is_empty() {
            if let Some(dir) = v
                .get("cwd")
                .or_else(|| v.pointer("/payload/cwd"))
                .or_else(|| v.get("workingDirectory"))
                .or_else(|| v.get("directory"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                cwd = dir.to_string();
            }
        }
        if let Some(m) = v
            .pointer("/payload/model")
            .or_else(|| v.pointer("/payload/info/model"))
            .or_else(|| v.pointer("/message/model"))
            .or_else(|| v.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            current_model = m.to_string();
        }
        let day = normalize_day_str(
            v.get("timestamp")
                .or_else(|| v.get("created_at"))
                .or_else(|| v.get("createdAt"))
                .or_else(|| v.pointer("/payload/timestamp")),
            &fallback_day,
        );

        let top_type = v.get("type").and_then(Value::as_str).unwrap_or("");
        if top_type == "event_msg"
            && v.pointer("/payload/type").and_then(Value::as_str) == Some("token_count")
        {
            let info = v.pointer("/payload/info");
            let total_sample = info
                .and_then(|i| i.get("total_token_usage"))
                .and_then(extract_generic_usage);
            let last_sample = info
                .and_then(|i| i.get("last_token_usage"))
                .and_then(extract_generic_usage);

            let delta = if let Some(last) = last_sample {
                if let Some(tot) = total_sample {
                    codex_prev_total = Some(tot);
                }
                Some(last)
            } else if let Some(tot) = total_sample {
                let d = match codex_prev_total {
                    Some(prev)
                        if tot.input >= prev.input
                            && tot.output >= prev.output
                            && tot.cache_read >= prev.cache_read =>
                    {
                        TokenSample {
                            input: tot.input - prev.input,
                            output: tot.output - prev.output,
                            cache_read: tot.cache_read - prev.cache_read,
                            cache_write: tot.cache_write.saturating_sub(prev.cache_write),
                            reasoning: tot.reasoning.saturating_sub(prev.reasoning),
                        }
                    }
                    _ => tot,
                };
                codex_prev_total = Some(tot);
                if d.is_zero() {
                    None
                } else {
                    Some(d)
                }
            } else {
                None
            };

            if let Some(sample) = delta {
                let model = info
                    .and_then(|i| i.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&current_model)
                    .to_string();
                let key = (day, model);
                let b = buckets.entry(key.clone()).or_default();
                b.turns += 1;
                b.input += sample.input;
                b.output += sample.output;
                b.cache_read += sample.cache_read;
                b.cache_write += sample.cache_write;
                b.reasoning += sample.reasoning;
            }
            return;
        }

        // Claude / OpenClaw / Pi / Qwen / Hermes JSONL
        let msg_usage = v.pointer("/message/usage").or_else(|| v.get("usage"));
        if let Some(u) = msg_usage {
            if let Some(sample) = extract_generic_usage(u) {
                let model = v
                    .pointer("/message/model")
                    .or_else(|| v.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&current_model)
                    .to_string();
                let msg_id = v
                    .pointer("/message/id")
                    .or_else(|| v.get("requestId"))
                    .or_else(|| v.get("id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(mid) = msg_id {
                    dedup_msg_usage.insert(mid.to_string(), (day, model, sample));
                } else {
                    let b = buckets.entry((day, model)).or_default();
                    b.turns += 1;
                    b.input += sample.input;
                    b.output += sample.output;
                    b.cache_read += sample.cache_read;
                    b.cache_write += sample.cache_write;
                    b.reasoning += sample.reasoning;
                }
                return;
            }
        }

        if let Some((kind, role, _)) = extract_jsonl_entry(&v) {
            if kind != JsonlEntryKind::CodexEvent && role == "user" {
                *seen_turns_per_day
                    .entry((day, current_model.clone()))
                    .or_insert(0) += 1;
            }
        }
    });

    for (_, (day, model, sample)) in dedup_msg_usage {
        let b = buckets.entry((day, model)).or_default();
        b.turns += 1;
        b.input += sample.input;
        b.output += sample.output;
        b.cache_read += sample.cache_read;
        b.cache_write += sample.cache_write;
        b.reasoning += sample.reasoning;
    }

    if buckets.is_empty() {
        for ((day, model), turns) in seen_turns_per_day {
            if turns > 0 {
                buckets.entry((day, model)).or_default().turns += turns;
            }
        }
    }

    let project = project_label_from_cwd(&cwd, &raw_parent);
    let fp_str = file_path.to_string_lossy().into_owned();
    let rows: Vec<SessionUsageDailyRow> = buckets
        .into_iter()
        .map(|((day, model_id), b)| {
            let custom = match_custom_pricing(&model_id, pricing_rows);
            let bill_output = b.output + b.reasoning;
            let cost = estimate_cost_with_multiplier(
                &model_id,
                b.input.max(0),
                bill_output.max(0),
                b.cache_read.max(0),
                b.cache_write.max(0),
                custom,
                1.0,
            );
            SessionUsageDailyRow {
                file_path: fp_str.clone(),
                day,
                app_id: app_id.to_string(),
                model_id,
                project: project.clone(),
                turns: b.turns,
                input_tokens: b.input,
                output_tokens: b.output,
                cache_read_tokens: b.cache_read,
                cache_write_tokens: b.cache_write,
                reasoning_tokens: b.reasoning,
                estimated_cost_usd: cost,
            }
        })
        .collect();

    Some((
        SessionUsageFileMeta {
            file_path: fp_str,
            app_id: app_id.to_string(),
            project,
            session_id,
            mtime_ms: mtime as i64,
            file_size: bytes as i64,
            updated_at: ms_to_iso(mtime),
        },
        rows,
    ))
}

fn parse_chat_json_usage(
    app_id: &str,
    file_path: &Path,
    mtime: u64,
    bytes: u64,
    pricing_rows: &[Value],
) -> Option<(SessionUsageFileMeta, Vec<SessionUsageDailyRow>)> {
    if bytes > MAX_JSON_SESSION_BYTES {
        return None;
    }
    let raw = std::fs::read_to_string(file_path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let stem = file_path.file_stem()?.to_string_lossy().to_string();
    let session_id = v
        .get("sessionId")
        .or_else(|| v.get("id"))
        .and_then(Value::as_str)
        .unwrap_or(&stem)
        .to_string();
    let cwd = v
        .get("cwd")
        .or_else(|| v.get("workingDirectory"))
        .or_else(|| v.get("workspacePath"))
        .or_else(|| v.get("directory"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let fallback_proj = file_path
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let fallback_day: String = ms_to_iso(mtime).chars().take(10).collect();
    let project = project_label_from_cwd(&cwd, &fallback_proj);
    let mut buckets: HashMap<(String, String), UsageBucket> = HashMap::new();

    if let Some(arr) = v.get("messages").and_then(Value::as_array) {
        for m in arr {
            let usage_val = m.get("tokens").or_else(|| m.get("usage"));
            let Some(u) = usage_val else { continue };
            let Some(sample) = extract_generic_usage(u) else {
                continue;
            };
            let day = normalize_day_str(
                m.get("timestamp").or_else(|| m.get("createdAt")),
                &fallback_day,
            );
            let model = m
                .get("model")
                .and_then(Value::as_str)
                .or_else(|| v.get("model").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            let b = buckets.entry((day, model)).or_default();
            b.turns += 1;
            b.input += sample.input;
            b.output += sample.output;
            b.cache_read += sample.cache_read;
            b.cache_write += sample.cache_write;
            b.reasoning += sample.reasoning;
        }
    }

    let fp_str = file_path.to_string_lossy().into_owned();
    let rows: Vec<SessionUsageDailyRow> = buckets
        .into_iter()
        .map(|((day, model_id), b)| {
            let custom = match_custom_pricing(&model_id, pricing_rows);
            let cost = estimate_cost_with_multiplier(
                &model_id,
                b.input.max(0),
                (b.output + b.reasoning).max(0),
                b.cache_read.max(0),
                b.cache_write.max(0),
                custom,
                1.0,
            );
            SessionUsageDailyRow {
                file_path: fp_str.clone(),
                day,
                app_id: app_id.to_string(),
                model_id,
                project: project.clone(),
                turns: b.turns,
                input_tokens: b.input,
                output_tokens: b.output,
                cache_read_tokens: b.cache_read,
                cache_write_tokens: b.cache_write,
                reasoning_tokens: b.reasoning,
                estimated_cost_usd: cost,
            }
        })
        .collect();

    Some((
        SessionUsageFileMeta {
            file_path: fp_str,
            app_id: app_id.to_string(),
            project,
            session_id,
            mtime_ms: mtime as i64,
            file_size: bytes as i64,
            updated_at: ms_to_iso(mtime),
        },
        rows,
    ))
}

fn parse_opencode_sqlite_usage(
    db_path: &Path,
    mtime: u64,
    bytes: u64,
    pricing_rows: &[Value],
) -> Option<(SessionUsageFileMeta, Vec<SessionUsageDailyRow>)> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let fallback_day: String = ms_to_iso(mtime).chars().take(10).collect();
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(m.time_created, 0), COALESCE(m.data, ''), COALESCE(s.directory, '')
             FROM message m LEFT JOIN session s ON s.id = m.session_id
             LIMIT 10000",
        )
        .ok()?;
    let mut buckets: HashMap<(String, String), UsageBucket> = HashMap::new();
    let mut any_proj = String::from("opencode");
    if let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0).unwrap_or(0),
            r.get::<_, String>(1).unwrap_or_default(),
            r.get::<_, String>(2).unwrap_or_default(),
        ))
    }) {
        for (ts_ms, data_raw, dir_raw) in rows.flatten() {
            if !dir_raw.trim().is_empty() && any_proj == "opencode" {
                any_proj = project_label_from_cwd(&dir_raw, "opencode");
            }
            let Ok(v) = serde_json::from_str::<Value>(&data_raw) else {
                continue;
            };
            let Some(tokens_val) = v.get("tokens") else {
                continue;
            };
            let Some(sample) = extract_generic_usage(tokens_val) else {
                continue;
            };
            let day = if ts_ms > 0 {
                let ms = if ts_ms > 10_000_000_000 {
                    ts_ms
                } else {
                    ts_ms * 1000
                };
                let iso = ms_to_iso(ms as u64);
                if iso.len() >= 10 {
                    iso[..10].to_string()
                } else {
                    fallback_day.clone()
                }
            } else {
                fallback_day.clone()
            };
            let model = v
                .get("modelID")
                .or_else(|| v.get("model"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let b = buckets.entry((day, model)).or_default();
            b.turns += 1;
            b.input += sample.input;
            b.output += sample.output;
            b.cache_read += sample.cache_read;
            b.cache_write += sample.cache_write;
            b.reasoning += sample.reasoning;
        }
    }
    let fp_str = format!("sqlite://{}#usage", db_path.to_string_lossy());
    let rows: Vec<SessionUsageDailyRow> = buckets
        .into_iter()
        .map(|((day, model_id), b)| {
            let custom = match_custom_pricing(&model_id, pricing_rows);
            let cost = estimate_cost_with_multiplier(
                &model_id,
                b.input.max(0),
                (b.output + b.reasoning).max(0),
                b.cache_read.max(0),
                b.cache_write.max(0),
                custom,
                1.0,
            );
            SessionUsageDailyRow {
                file_path: fp_str.clone(),
                day,
                app_id: "opencode".into(),
                model_id,
                project: any_proj.clone(),
                turns: b.turns,
                input_tokens: b.input,
                output_tokens: b.output,
                cache_read_tokens: b.cache_read,
                cache_write_tokens: b.cache_write,
                reasoning_tokens: b.reasoning,
                estimated_cost_usd: cost,
            }
        })
        .collect();
    Some((
        SessionUsageFileMeta {
            file_path: fp_str,
            app_id: "opencode".into(),
            project: any_proj,
            session_id: "usage".into(),
            mtime_ms: mtime as i64,
            file_size: bytes as i64,
            updated_at: ms_to_iso(mtime),
        },
        rows,
    ))
}

/// 增量/全量扫描所有受支持 AI 工具的本地会话文件（`force = true` 时忽略缓存 mtime/size 重算）
pub fn refresh_session_usage_rollup_in(
    conn: &Connection,
    home_dir: &Path,
    force: bool,
) -> Result<Value, String> {
    let t0 = Instant::now();
    let cached_map = list_session_usage_files_map_conn(conn)?;
    let pricing_rows = list_model_pricing_conn(conn)?;

    let mut discovered_keys: HashSet<String> = HashSet::new();
    let mut updates: Vec<(SessionUsageFileMeta, Vec<SessionUsageDailyRow>)> = Vec::new();
    let mut skipped_files = 0usize;
    let mut scanned_files = 0usize;
    let mut visited_roots: HashSet<PathBuf> = HashSet::new();

    for (app_id, _app_name, kind, root) in session_roots(home_dir) {
        if !root.is_dir() {
            continue;
        }
        let canon_root = root.canonicalize().unwrap_or_else(|_| root.clone());
        if !visited_roots.insert(canon_root) {
            continue;
        }
        if kind == RootKind::OpenCodeJson {
            continue;
        }
        let ext = match kind {
            RootKind::Gemini | RootKind::QwenGemini => "json",
            _ => "jsonl",
        };
        let mut files = Vec::new();
        collect_files(&root, ext, 5, &mut files);
        for (p, mtime, bytes) in files {
            if matches!(kind, RootKind::Gemini | RootKind::QwenGemini)
                && !p
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "chats")
            {
                continue;
            }
            if kind == RootKind::OpenClawAgents
                && !p
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "sessions")
            {
                continue;
            }
            if kind == RootKind::Kimi {
                let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if fname != "wire.jsonl" && fname != "context.jsonl" {
                    continue;
                }
                if fname == "context.jsonl"
                    && p.parent().is_some_and(|d| d.join("wire.jsonl").is_file())
                {
                    continue;
                }
            }
            let fp_str = p.to_string_lossy().into_owned();
            if !discovered_keys.insert(fp_str.clone()) {
                continue;
            }
            scanned_files += 1;
            if !force {
                if let Some((cm, cs)) = cached_map.get(&fp_str) {
                    if *cm == mtime as i64 && *cs == bytes as i64 {
                        skipped_files += 1;
                        continue;
                    }
                }
            }
            let parsed = match kind {
                RootKind::Gemini | RootKind::QwenGemini => {
                    parse_chat_json_usage(app_id, &p, mtime, bytes, &pricing_rows)
                }
                _ => parse_jsonl_file_usage(app_id, &p, mtime, &pricing_rows),
            };
            if let Some(pair) = parsed {
                updates.push(pair);
            }
        }
    }

    let mut visited_dbs: HashSet<PathBuf> = HashSet::new();
    for (app_id, _, db_path) in sqlite_session_dbs(home_dir) {
        if app_id != "opencode" || !db_path.is_file() {
            continue;
        }
        let canon_db = db_path.canonicalize().unwrap_or_else(|_| db_path.clone());
        if !visited_dbs.insert(canon_db) {
            continue;
        }
        if let Ok(meta) = std::fs::metadata(&db_path) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let bytes = meta.len();
            let fp_str = format!("sqlite://{}#usage", db_path.to_string_lossy());
            if discovered_keys.insert(fp_str.clone()) {
                scanned_files += 1;
                if !force {
                    if let Some((cm, cs)) = cached_map.get(&fp_str) {
                        if *cm == mtime as i64 && *cs == bytes as i64 {
                            skipped_files += 1;
                            continue;
                        }
                    }
                }
                if let Some(pair) =
                    parse_opencode_sqlite_usage(&db_path, mtime, bytes, &pricing_rows)
                {
                    updates.push(pair);
                }
            }
        }
    }

    let removed_paths: Vec<String> = cached_map
        .keys()
        .filter(|k| !discovered_keys.contains(*k))
        .cloned()
        .collect();
    let updated_files = updates.len();
    let removed_files = removed_paths.len();
    commit_session_usage_batch_conn(conn, &updates, &removed_paths)?;

    Ok(json!({
        "ok": true,
        "scannedFiles": scanned_files,
        "updatedFiles": updated_files,
        "skippedFiles": skipped_files,
        "removedFiles": removed_files,
        "totalFiles": discovered_keys.len(),
        "durationMs": t0.elapsed().as_millis() as u64,
    }))
}

#[derive(Clone)]
struct DetailToolCall {
    call_id: String,
    name: String,
    target: String,
    ok: bool,
    summary: String,
}

#[derive(Clone)]
enum DetailStep {
    Message {
        role: String,
        text: String,
        timestamp: String,
        is_kimi: bool,
        thinking: Vec<String>,
        tool_uses: Vec<DetailToolCall>,
        tool_results: Vec<(String, bool, String)>,
        usage: TokenSample,
    },
    CodexToolCall(DetailToolCall),
    CodexToolResult {
        call_id: String,
        ok: bool,
        summary: String,
    },
    CodexReasoning(String),
    TokenSampleStep(TokenSample),
}

fn extract_tool_target(args: Option<&Value>) -> String {
    let Some(v) = args else {
        return String::new();
    };
    let obj_opt = v.as_object().cloned().or_else(|| {
        v.as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .and_then(|p| p.as_object().cloned())
    });
    if let Some(obj) = obj_opt {
        for k in [
            "file_path",
            "path",
            "TargetFile",
            "target_file",
            "AbsolutePath",
            "command",
            "CommandLine",
            "url",
            "query",
        ] {
            if let Some(s) = obj
                .get(k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return s.chars().take(120).collect();
            }
        }
    }
    String::new()
}

fn is_file_write_tool(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    matches!(
        low.as_str(),
        "write_to_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "edit"
            | "edit_file"
            | "write_file"
            | "write"
            | "apply_patch"
            | "create_file"
    ) || low.contains("write")
        || low.contains("edit")
        || low.contains("patch")
}

fn extract_detail_steps(v: &Value) -> Vec<DetailStep> {
    let mut out = Vec::new();
    let ts = v
        .get("timestamp")
        .or_else(|| v.get("created_at"))
        .or_else(|| v.get("createdAt"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let top_type = v.get("type").and_then(Value::as_str).unwrap_or("");

    if top_type == "event_msg" {
        if v.pointer("/payload/type").and_then(Value::as_str) == Some("token_count") {
            if let Some(s) = v
                .pointer("/payload/info/last_token_usage")
                .and_then(extract_generic_usage)
            {
                out.push(DetailStep::TokenSampleStep(s));
            }
        }
        return out;
    }

    if top_type == "response_item" {
        let ptype = v
            .pointer("/payload/type")
            .and_then(Value::as_str)
            .unwrap_or("");
        if ptype == "function_call" || ptype == "custom_tool_call" {
            let name = v
                .pointer("/payload/name")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let call_id = v
                .pointer("/payload/call_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let args = v
                .pointer("/payload/arguments")
                .or_else(|| v.pointer("/payload/input"));
            let target = extract_tool_target(args);
            out.push(DetailStep::CodexToolCall(DetailToolCall {
                call_id,
                name,
                target,
                ok: true,
                summary: String::new(),
            }));
            return out;
        }
        if ptype == "function_call_output" || ptype == "custom_tool_call_output" {
            let call_id = v
                .pointer("/payload/call_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let raw_out = v
                .pointer("/payload/output")
                .map(extract_text_snippet)
                .unwrap_or_default();
            let low = raw_out.to_ascii_lowercase();
            let failed = low.contains("\"error\"")
                || low.contains("exit code 1")
                || low.contains("exited with code 1")
                || low.starts_with("error:");
            out.push(DetailStep::CodexToolResult {
                call_id,
                ok: !failed,
                summary: raw_out.chars().take(180).collect(),
            });
            return out;
        }
        if ptype == "reasoning" {
            let txt = v
                .pointer("/payload/summary")
                .or_else(|| v.pointer("/payload/content"))
                .map(extract_text_snippet)
                .unwrap_or_default();
            if !txt.is_empty() {
                out.push(DetailStep::CodexReasoning(txt.chars().take(1200).collect()));
            }
            return out;
        }
    }

    let Some((kind, role, text)) = extract_jsonl_entry(v) else {
        // 检查仅包含 tool_result 或 thinking 块的记录
        let content_arr = v
            .pointer("/message/content")
            .or_else(|| v.get("content"))
            .and_then(Value::as_array);
        if let Some(arr) = content_arr {
            let mut thinking = Vec::new();
            let mut tool_uses = Vec::new();
            let mut tool_results = Vec::new();
            for blk in arr {
                let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                if btype == "thinking" {
                    let th = blk
                        .get("thinking")
                        .or_else(|| blk.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if !th.is_empty() {
                        thinking.push(th.chars().take(1200).collect());
                    }
                } else if btype == "tool_use" {
                    let cid = blk
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let name = blk
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let target = extract_tool_target(blk.get("input"));
                    tool_uses.push(DetailToolCall {
                        call_id: cid,
                        name,
                        target,
                        ok: true,
                        summary: String::new(),
                    });
                } else if btype == "tool_result" {
                    let cid = blk
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let is_err = blk
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let sum = blk
                        .get("content")
                        .map(extract_text_snippet)
                        .unwrap_or_default()
                        .chars()
                        .take(180)
                        .collect();
                    tool_results.push((cid, !is_err, sum));
                }
            }
            if !thinking.is_empty() || !tool_uses.is_empty() || !tool_results.is_empty() {
                let msg_role = v
                    .pointer("/message/role")
                    .or_else(|| v.get("role"))
                    .and_then(Value::as_str)
                    .unwrap_or("assistant");
                let usage = v
                    .pointer("/message/usage")
                    .or_else(|| v.get("usage"))
                    .and_then(extract_generic_usage)
                    .unwrap_or_default();
                out.push(DetailStep::Message {
                    role: msg_role.to_string(),
                    text: String::new(),
                    timestamp: ts,
                    is_kimi: false,
                    thinking,
                    tool_uses,
                    tool_results,
                    usage,
                });
            }
        }
        return out;
    };

    if kind == JsonlEntryKind::CodexEvent {
        return out;
    }

    let mut thinking = Vec::new();
    let mut tool_uses = Vec::new();
    let mut tool_results = Vec::new();
    let mut prose_parts: Vec<String> = Vec::new();
    let mut has_content_arr = false;
    if let Some(arr) = v
        .pointer("/message/content")
        .or_else(|| v.pointer("/payload/content"))
        .or_else(|| v.get("content"))
        .and_then(Value::as_array)
    {
        has_content_arr = true;
        for blk in arr {
            if let Some(s) = blk.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                prose_parts.push(s.to_string());
                continue;
            }
            let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(btype, "thinking" | "reasoning") {
                let th = blk
                    .get("thinking")
                    .or_else(|| blk.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if !th.is_empty() {
                    thinking.push(th.chars().take(1200).collect());
                }
            } else if btype == "tool_use" {
                let cid = blk
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let name = blk
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let target = extract_tool_target(blk.get("input"));
                tool_uses.push(DetailToolCall {
                    call_id: cid,
                    name,
                    target,
                    ok: true,
                    summary: String::new(),
                });
            } else if btype == "tool_result" {
                let cid = blk
                    .get("tool_use_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let is_err = blk
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let sum = blk
                    .get("content")
                    .map(extract_text_snippet)
                    .unwrap_or_default()
                    .chars()
                    .take(180)
                    .collect();
                tool_results.push((cid, !is_err, sum));
            } else {
                let pt = blk
                    .get("text")
                    .or_else(|| blk.get("input_text"))
                    .or_else(|| blk.get("output_text"))
                    .or_else(|| blk.get("content"))
                    .map(extract_text_snippet)
                    .unwrap_or_default();
                if !pt.is_empty() {
                    prose_parts.push(pt);
                }
            }
        }
    }
    if let Some(reas_s) = v
        .pointer("/message/reasoning_content")
        .or_else(|| v.get("reasoning_content"))
        .and_then(Value::as_str)
    {
        let t = reas_s.trim();
        if !t.is_empty() {
            thinking.push(t.chars().take(1200).collect());
        }
    }
    let usage = v
        .pointer("/message/usage")
        .or_else(|| v.get("usage"))
        .and_then(extract_generic_usage)
        .unwrap_or_default();

    let clean_text = if has_content_arr {
        prose_parts.join(" ").trim().to_string()
    } else {
        text
    };
    out.push(DetailStep::Message {
        role,
        text: clean_text,
        timestamp: ts,
        is_kimi: kind == JsonlEntryKind::KimiPart,
        thinking,
        tool_uses,
        tool_results,
        usage,
    });
    out
}

fn build_turns_from_steps(steps: Vec<DetailStep>) -> Vec<Value> {
    struct TurnAcc {
        ts: String,
        user_text: String,
        thinking: Vec<String>,
        tools: Vec<DetailToolCall>,
        assistant_parts: Vec<String>,
        usage: TokenSample,
    }
    let mut accs: Vec<TurnAcc> = Vec::new();
    let mut current: Option<TurnAcc> = None;

    fn ensure_current<'a>(cur: &'a mut Option<TurnAcc>, ts: &str) -> &'a mut TurnAcc {
        cur.get_or_insert_with(|| TurnAcc {
            ts: ts.to_string(),
            user_text: String::new(),
            thinking: Vec::new(),
            tools: Vec::new(),
            assistant_parts: Vec::new(),
            usage: TokenSample::default(),
        })
    }

    for step in steps {
        match step {
            DetailStep::Message {
                role,
                text,
                timestamp,
                is_kimi,
                thinking,
                tool_uses,
                tool_results,
                usage,
            } => {
                // 纯 tool_result 回传包（user 角色但无真实用户文本，只携工具结果）归属于当前活跃轮次
                let is_pure_tool_result =
                    role == "user" && text.trim().is_empty() && !tool_results.is_empty();
                if role == "user" && !is_pure_tool_result {
                    if let Some(prev) = current.take() {
                        accs.push(prev);
                    }
                    let mut next = TurnAcc {
                        ts: timestamp,
                        user_text: text,
                        thinking,
                        tools: tool_uses,
                        assistant_parts: Vec::new(),
                        usage,
                    };
                    for (cid, ok, sum) in tool_results {
                        if let Some(tc) = next
                            .tools
                            .iter_mut()
                            .rev()
                            .find(|t| !cid.is_empty() && t.call_id == cid)
                        {
                            tc.ok = ok;
                            tc.summary = sum;
                        }
                    }
                    current = Some(next);
                } else {
                    let cur = ensure_current(&mut current, &timestamp);
                    if cur.ts.is_empty() && !timestamp.is_empty() {
                        cur.ts = timestamp;
                    }
                    cur.thinking.extend(thinking);
                    for tc in tool_uses {
                        cur.tools.push(tc);
                    }
                    for (cid, ok, sum) in tool_results {
                        if let Some(tc) = cur
                            .tools
                            .iter_mut()
                            .rev()
                            .find(|t| !cid.is_empty() && t.call_id == cid)
                        {
                            tc.ok = ok;
                            tc.summary = sum;
                        }
                    }
                    if !text.is_empty() {
                        if is_kimi {
                            if let Some(last) = cur.assistant_parts.last_mut() {
                                last.push_str(&text);
                            } else {
                                cur.assistant_parts.push(text);
                            }
                        } else {
                            cur.assistant_parts.push(text);
                        }
                    }
                    cur.usage.input += usage.input;
                    cur.usage.output += usage.output;
                    cur.usage.cache_read += usage.cache_read;
                    cur.usage.reasoning += usage.reasoning;
                }
            }
            DetailStep::CodexToolCall(tc) => {
                ensure_current(&mut current, "").tools.push(tc);
            }
            DetailStep::CodexToolResult {
                call_id,
                ok,
                summary,
            } => {
                if let Some(cur) = current.as_mut() {
                    if let Some(tc) = cur.tools.iter_mut().rev().find(|t| {
                        (!call_id.is_empty() && t.call_id == call_id) || t.summary.is_empty()
                    }) {
                        tc.ok = ok;
                        tc.summary = summary;
                    }
                }
            }
            DetailStep::CodexReasoning(th) => {
                ensure_current(&mut current, "").thinking.push(th);
            }
            DetailStep::TokenSampleStep(s) => {
                let cur = ensure_current(&mut current, "");
                cur.usage.input += s.input;
                cur.usage.output += s.output;
                cur.usage.cache_read += s.cache_read;
                cur.usage.reasoning += s.reasoning;
            }
        }
    }
    if let Some(last) = current {
        accs.push(last);
    }

    accs.into_iter()
        .enumerate()
        .map(|(i, t)| {
            let idx = i + 1;
            let clean_preview: String = extract_clean_session_title(&t.user_text)
                .chars()
                .take(100)
                .collect();
            let user_preview = if !clean_preview.is_empty() {
                clean_preview
            } else if !t.user_text.trim().is_empty() {
                t.user_text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(100).collect()
            } else {
                format!("Turn #{idx}")
            };
            let failed_count = t.tools.iter().filter(|tc| !tc.ok).count();
            let mut touched: Vec<String> = Vec::new();
            for tc in &t.tools {
                if !tc.target.is_empty() && is_file_write_tool(&tc.name) && !touched.contains(&tc.target) {
                    touched.push(tc.target.clone());
                }
            }
            let tool_calls_json: Vec<Value> = t
                .tools
                .into_iter()
                .map(|tc| {
                    json!({
                        "name": tc.name,
                        "target": tc.target,
                        "ok": tc.ok,
                        "summary": tc.summary,
                    })
                })
                .collect();
            json!({
                "index": idx,
                "timestamp": t.ts,
                "userText": t.user_text.chars().take(3000).collect::<String>(),
                "userPreview": user_preview,
                "thinking": t.thinking,
                "toolCalls": tool_calls_json,
                "assistantText": t.assistant_parts.join("\n\n").chars().take(6000).collect::<String>(),
                "failedCount": failed_count,
                "touchedFiles": touched,
                "usage": {
                    "inputTokens": t.usage.input,
                    "outputTokens": t.usage.output,
                    "cacheReadTokens": t.usage.cache_read,
                    "reasoningTokens": t.usage.reasoning,
                },
            })
        })
        .collect()
}

/// 从文件末尾反向 64KB 分块读取最近 MAX_DETAIL_MESSAGES 条会话消息与结构化轮次，单行超过 256KB 流式跳过且避免加载整文件
fn read_jsonl_tail_messages_and_turns(file: &mut File) -> Result<(Vec<Value>, Vec<Value>), String> {
    let total_len = file.metadata().map_err(|e| e.to_string())?.len();
    if total_len == 0 {
        return Ok((Vec::new(), Vec::new()));
    }

    let mut primary_rev: Vec<(String, String, bool)> = Vec::new();
    let mut event_rev: Vec<(String, String)> = Vec::new();
    let mut raw_values_rev: Vec<Value> = Vec::new();
    let mut pending_tail: Vec<u8> = Vec::new();
    let mut pending_oversized = false;
    let mut scanned_lines = 0usize;
    let mut pos = total_len;
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut hit_limit = false;

    let mut process_line = |raw_bytes: &[u8]| -> bool {
        scanned_lines += 1;
        if scanned_lines > MAX_DETAIL_SCAN_LINES {
            return true;
        }
        let s = String::from_utf8_lossy(raw_bytes);
        let trimmed = s.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            return false;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            return false;
        };
        if raw_values_rev.len() < MAX_DETAIL_MESSAGES * 4 {
            raw_values_rev.push(v.clone());
        }
        let Some((kind, role, text)) = extract_jsonl_entry(&v) else {
            return false;
        };
        match kind {
            JsonlEntryKind::CodexEvent => {
                if event_rev.len() < MAX_DETAIL_MESSAGES {
                    event_rev.push((role, text));
                }
            }
            JsonlEntryKind::KimiPart => {
                if let Some((prev_role, prev_text, prev_kimi)) = primary_rev.last_mut() {
                    if *prev_kimi && prev_role == "assistant" {
                        // 反向合并同一轮 Kimi ContentPart 流式片段（原序为 text + prev_text）
                        let mut merged = text;
                        merged.push_str(prev_text);
                        *prev_text = merged;
                        return false;
                    }
                }
                if primary_rev.len() >= MAX_DETAIL_MESSAGES {
                    return true;
                }
                primary_rev.push((role, text, true));
            }
            JsonlEntryKind::Primary => {
                if primary_rev.len() >= MAX_DETAIL_MESSAGES {
                    return true;
                }
                primary_rev.push((role, text, false));
            }
        }
        false
    };

    while pos > 0 && !hit_limit {
        let read_len = (pos.min(STREAM_CHUNK_BYTES as u64)) as usize;
        pos -= read_len as u64;
        file.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
        file.read_exact(&mut buf[..read_len])
            .map_err(|e| e.to_string())?;

        let mut seg_end = read_len;
        for i in (0..read_len).rev() {
            if buf[i] == b'\n' {
                if !pending_oversized {
                    let slice = &buf[i + 1..seg_end];
                    if slice.len() + pending_tail.len() <= MAX_JSONL_LINE_BYTES {
                        if pending_tail.is_empty() {
                            if !slice.is_empty() && process_line(slice) {
                                hit_limit = true;
                                break;
                            }
                        } else {
                            let mut combined = Vec::with_capacity(slice.len() + pending_tail.len());
                            combined.extend_from_slice(slice);
                            combined.extend_from_slice(&pending_tail);
                            if process_line(&combined) {
                                hit_limit = true;
                                break;
                            }
                        }
                    }
                }
                pending_tail.clear();
                pending_oversized = false;
                seg_end = i;
            }
        }

        if hit_limit {
            break;
        }
        if seg_end > 0 {
            if pending_oversized || seg_end + pending_tail.len() > MAX_JSONL_LINE_BYTES {
                pending_oversized = true;
                pending_tail.clear();
            } else {
                let mut next = Vec::with_capacity(seg_end + pending_tail.len());
                next.extend_from_slice(&buf[..seg_end]);
                next.extend_from_slice(&pending_tail);
                pending_tail = next;
            }
        }
    }

    if !hit_limit && pos == 0 && !pending_oversized && !pending_tail.is_empty() {
        let _ = process_line(&pending_tail);
    }

    let messages: Vec<Value> = if !primary_rev.is_empty() {
        primary_rev
            .into_iter()
            .rev()
            .map(|(role, text, _)| {
                json!({ "role": role, "text": text.chars().take(1500).collect::<String>() })
            })
            .collect()
    } else {
        event_rev
            .into_iter()
            .rev()
            .map(|(role, text)| {
                json!({ "role": role, "text": text.chars().take(1500).collect::<String>() })
            })
            .collect()
    };

    raw_values_rev.reverse();
    let mut steps = Vec::new();
    for v in raw_values_rev {
        steps.extend(extract_detail_steps(&v));
    }
    let mut turns = build_turns_from_steps(steps);
    if turns.is_empty() && !messages.is_empty() {
        turns = build_turns_from_simple_messages(&messages);
    }
    Ok((messages, turns))
}

pub fn read_session_detail_in(home_dir: &Path, file_path: &str) -> Result<Value, String> {
    if file_path.starts_with("sqlite://") {
        let mut res = read_sqlite_session_detail(home_dir, file_path)?;
        let turns = res
            .get("messages")
            .and_then(Value::as_array)
            .map(|arr| build_turns_from_simple_messages(arr))
            .unwrap_or_default();
        res["turns"] = Value::Array(turns);
        return Ok(res);
    }
    let canon = validate_session_file_in(home_dir, file_path)?;
    if canon
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("json"))
    {
        let meta_len = std::fs::metadata(&canon).map_err(|e| e.to_string())?.len();
        if meta_len > MAX_JSON_SESSION_BYTES {
            return Err("会话文件超过 32MB 安全上限，拒绝全量解析".into());
        }
        let mut messages = Vec::new();
        let raw = std::fs::read_to_string(&canon).map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if let Some(arr) = v.get("messages").and_then(Value::as_array) {
            let start = arr.len().saturating_sub(MAX_DETAIL_MESSAGES);
            for m in &arr[start..] {
                let role = m
                    .get("type")
                    .or_else(|| m.get("role"))
                    .and_then(Value::as_str)
                    .unwrap_or("message");
                let text = m
                    .get("content")
                    .or_else(|| m.get("parts"))
                    .or_else(|| m.get("text"))
                    .map(extract_text_snippet)
                    .unwrap_or_default();
                if !text.is_empty() {
                    messages.push(
                        json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }),
                    );
                }
            }
        }
        let turns = build_turns_from_simple_messages(&messages);
        return Ok(
            json!({ "filePath": canon.to_string_lossy(), "messages": messages, "turns": turns }),
        );
    }

    let mut file = File::open(&canon).map_err(|e| e.to_string())?;
    let (messages, turns) = read_jsonl_tail_messages_and_turns(&mut file)?;
    Ok(json!({ "filePath": canon.to_string_lossy(), "messages": messages, "turns": turns }))
}

pub fn delete_session_in(home_dir: &Path, file_path: &str) -> Result<Value, String> {
    if file_path.starts_with("sqlite://") || file_path.to_ascii_lowercase().ends_with(".db") {
        return Err(
            "安全限制：SQLite 数据库托管的会话请在对应 CLI 内清理，不支持直接删除库文件".into(),
        );
    }
    let canon = validate_session_file_in(home_dir, file_path)?;
    std::fs::remove_file(&canon).map_err(|e| format!("清理会话文件失败: {e}"))?;
    Ok(json!({ "ok": true, "deleted": true }))
}

pub fn list_sessions(app_filter: Option<&str>, query: Option<&str>, limit: usize) -> Value {
    list_sessions_in(&default_home_dir(), app_filter, query, limit)
}

pub fn read_session_detail(file_path: &str) -> Result<Value, String> {
    read_session_detail_in(&default_home_dir(), file_path)
}

pub fn delete_session(file_path: &str) -> Result<Value, String> {
    delete_session_in(&default_home_dir(), file_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_cwd_parses_response_items_filters_before_limit_and_discovers_more_tools() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-sess-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let codex_day = home.join(".codex").join("sessions").join("2026").join("12");
        let pi_dir = home.join(".pi").join("agent").join("sessions").join("proj");
        std::fs::create_dir_all(&codex_day).unwrap();
        std::fs::create_dir_all(&pi_dir).unwrap();

        let mut lines = vec![
            r#"{"type":"session_meta","payload":{"id":"codex-old-match","cwd":"/workspace/real-app"}}"#.to_string(),
        ];
        for i in 0..320 {
            lines.push(format!(
                r#"{{"type":"response_item","payload":{{"role":"user","content":[{{"type":"input_text","text":"needle-turn-{i}"}}]}}}}"#
            ));
        }
        std::fs::write(codex_day.join("s1.jsonl"), lines.join("\n")).unwrap();
        std::fs::write(
            pi_dir.join("pi1.jsonl"),
            r#"{"type":"session","id":"pi-1","cwd":"/workspace/pi-app"}
{"type":"message","message":{"role":"user","content":"Hello Pi"}}"#,
        )
        .unwrap();

        let res = list_sessions_in(&home, Some("codex"), Some("needle-turn"), 1);
        let arr = res["sessions"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["cwd"], "/workspace/real-app");
        assert_eq!(arr[0]["project"], "real-app");
        assert_eq!(arr[0]["messageCount"], 320);

        let detail = read_session_detail_in(&home, arr[0]["filePath"].as_str().unwrap()).unwrap();
        let msgs = detail["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 200);
        assert_eq!(msgs.last().unwrap()["text"], "needle-turn-319");

        let pi_res = list_sessions_in(&home, Some("pi"), None, 10);
        assert_eq!(pi_res["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(pi_res["sessions"][0]["cwd"], "/workspace/pi-app");

        assert!(delete_session_in(&home, "sqlite:///tmp/state.db#abc").is_err());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn skips_codex_boilerplate_and_truncates_clean_title_to_80_chars() {
        assert_eq!(
            extract_clean_session_title(
                "# AGENTS.md instructions\n\n<INSTRUCTIONS>\n# Rule\n</INSTRUCTIONS>"
            ),
            ""
        );
        assert_eq!(
            extract_clean_session_title(
                "<external_automation_run>Automation: daily</external_automation_run>"
            ),
            ""
        );

        let home = std::env::temp_dir().join(format!(
            "clawpanel-sess-title-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let codex_day = home.join(".codex").join("sessions").join("2027").join("01");
        std::fs::create_dir_all(&codex_day).unwrap();
        let real_prompt = "### 修复   Windows   终端启动失败\n并且支持超长标题自动规整裁剪测试零一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥一二三四五六七八九十";
        let lines = [
            r##"{"type":"session_meta","payload":{"id":"cx-clean-1","cwd":"/repo/demo"}}"##
                .to_string(),
            r##"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"<external_automation_run>Automation: daily</external_automation_run>"}]}}"##
                .to_string(),
            r##"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions\n\n<INSTRUCTIONS>\n遵循规范\n</INSTRUCTIONS>\n<environment_context><cwd>/repo/demo</cwd></environment_context>"}]}}"##
                .to_string(),
            serde_json::json!({"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":real_prompt}]}}).to_string(),
        ];
        std::fs::write(codex_day.join("s1.jsonl"), lines.join("\n")).unwrap();

        let res = list_sessions_in(&home, Some("codex"), None, 10);
        let title = res["sessions"][0]["title"].as_str().unwrap();
        assert!(title.starts_with("修复 Windows 终端启动失败 并且支持超长标题"));
        assert!(!title.contains('\n'));
        assert!(!title.contains('#'));
        assert!(!title.contains("AGENTS.md"));
        assert!(title.chars().count() <= 80);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn scans_openclaw_agent_and_root_sessions_with_safe_delete_allowlist() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-openclaw-sess-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let agent_sess_dir = home
            .join(".openclaw")
            .join("agents")
            .join("main")
            .join("sessions");
        let root_sess_dir = home.join(".openclaw").join("sessions");
        let non_sess_auth = home
            .join(".openclaw")
            .join("agents")
            .join("main")
            .join("auth.json");
        std::fs::create_dir_all(&agent_sess_dir).unwrap();
        std::fs::create_dir_all(&root_sess_dir).unwrap();

        let s1 = agent_sess_dir.join("oc-1.jsonl");
        std::fs::write(
            &s1,
            "{\"type\":\"session\",\"id\":\"oc-1\",\"cwd\":\"/workspace/clawpanel\"}\n{\"role\":\"user\",\"content\":\"检查 OpenClaw 会话\"}\n{\"role\":\"assistant\",\"content\":\"扫描成功\"}\n",
        )
        .unwrap();
        let s2 = root_sess_dir.join("oc-2.jsonl");
        std::fs::write(&s2, "{\"role\":\"user\",\"content\":\"根目录会话\"}\n").unwrap();
        std::fs::write(&non_sess_auth, "{\"secret\":true}\n").unwrap();

        let res = list_sessions_in(&home, Some("openclaw"), None, 20);
        let arr = res["sessions"].as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert!(arr.iter().all(|s| s["appId"] == "openclaw"
            && s["appName"] == "OpenClaw"
            && s["resumeCmd"] == "openclaw"));

        let detail = read_session_detail_in(&home, &s1.to_string_lossy()).unwrap();
        assert_eq!(detail["messages"].as_array().unwrap().len(), 2);

        // 非会话 JSON 必须被安全白名单拒绝删除
        assert!(delete_session_in(&home, &non_sess_auth.to_string_lossy()).is_err());
        assert!(non_sess_auth.exists());

        // 白名单内 OpenClaw 会话允许安全删除
        assert!(delete_session_in(&home, &s1.to_string_lossy()).is_ok());
        assert!(!s1.exists());
        assert!(delete_session_in(&home, &s2.to_string_lossy()).is_ok());
        assert!(!s2.exists());

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn enforces_tail_window_256kb_line_skip_codex_dedup_kimi_parts_opencode_db_priority_and_cmd_safety(
    ) {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-sess-hardening-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let codex_dir = home.join(".codex").join("sessions").join("2027").join("02");
        let claude_dir = home.join(".claude").join("projects").join("huge");
        let kimi_dir = home.join(".kimi").join("sessions").join("kimi-s1");
        let gemini_root = home.join(".gemini").join("tmp").join("gproj");
        let gemini_chats = gemini_root.join("chats");
        let oc_json_dir = home
            .join(".local")
            .join("share")
            .join("opencode")
            .join("storage")
            .join("session")
            .join("p1");
        let oc_db_path = home
            .join(".local")
            .join("share")
            .join("opencode")
            .join("opencode.db");
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::create_dir_all(&kimi_dir).unwrap();
        std::fs::create_dir_all(&gemini_chats).unwrap();
        std::fs::create_dir_all(&oc_json_dir).unwrap();
        std::fs::create_dir_all(oc_db_path.parent().unwrap()).unwrap();

        // 1) 超大 JSONL 文件（22,500 行 + >300KB 单行 Base64 截图行）尾部精准读出最新 200 条
        let huge_path = claude_dir.join("huge.jsonl");
        {
            use std::io::Write;
            let mut f = File::create(&huge_path).unwrap();
            writeln!(
                f,
                r#"{{"sessionId":"huge-1","cwd":"/repo/huge-proj","role":"user","content":"Initial prompt Ж"}}"#
            )
            .unwrap();
            let b64 = "A".repeat(310 * 1024);
            writeln!(f, r#"{{"role":"user","content":"{b64}"}}"#).unwrap();
            for i in 0..22_500usize {
                writeln!(f, r#"{{"role":"user","content":"turn-{i:05}"}}"#).unwrap();
            }
        }
        let detail_huge = read_session_detail_in(&home, &huge_path.to_string_lossy()).unwrap();
        let huge_msgs = detail_huge["messages"].as_array().unwrap();
        assert_eq!(huge_msgs.len(), 200);
        assert_eq!(huge_msgs[0]["text"], "turn-22300");
        assert_eq!(huge_msgs[199]["text"], "turn-22499");

        // 2) Codex response_item + event_msg 镜像不重复计数，且允许注入 sessionId 不生成 resumeCmd
        let cx_file = codex_dir.join("cx.jsonl");
        std::fs::write(
            &cx_file,
            [
                r#"{"type":"session_meta","payload":{"id":"cx;rm -rf /","cwd":"/repo/cx"}}"#,
                r#"{"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"Codex Q1"}]}}"#,
                r#"{"type":"event_msg","payload":{"type":"user_message","message":"Codex Q1"}}"#,
                r#"{"type":"response_item","payload":{"role":"assistant","content":[{"type":"output_text","text":"Codex A1"}]}}"#,
                r#"{"type":"event_msg","payload":{"type":"agent_message","message":"Codex A1"}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let cx_list = list_sessions_in(&home, Some("codex"), None, 10);
        assert_eq!(cx_list["sessions"][0]["messageCount"], 2);
        assert_eq!(cx_list["sessions"][0]["resumeCmd"], "");

        // 3) Kimi wire.jsonl ContentPart 助手回复解析与流式片段合并
        let kimi_wire = kimi_dir.join("wire.jsonl");
        let kimi_state = kimi_dir.join("state.json");
        std::fs::write(&kimi_state, r#"{"token":"secret"}"#).unwrap();
        std::fs::write(
            &kimi_wire,
            [
                r#"{"message":{"type":"TurnBegin","payload":{"user_input":"你好 Kimi"}}}"#,
                r#"{"message":{"type":"ContentPart","payload":{"type":"text","text":"你"}}}"#,
                r#"{"message":{"type":"ContentPart","payload":{"type":"text","text":"好，世界"}}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let kimi_detail = read_session_detail_in(&home, &kimi_wire.to_string_lossy()).unwrap();
        let kimi_msgs = kimi_detail["messages"].as_array().unwrap();
        assert_eq!(kimi_msgs.len(), 2);
        assert_eq!(kimi_msgs[0]["role"], "user");
        assert_eq!(kimi_msgs[0]["text"], "你好 Kimi");
        assert_eq!(kimi_msgs[1]["role"], "assistant");
        assert_eq!(kimi_msgs[1]["text"], "你好，世界");

        // 4) 收紧删除白名单：拒绝 Gemini chats 以外的 JSON 与 Kimi state.json
        let gemini_oauth = gemini_root.join("oauth_creds.json");
        let gemini_chat = gemini_chats.join("chat-1.json");
        std::fs::write(&gemini_oauth, r#"{"refresh_token":"sec"}"#).unwrap();
        std::fs::write(
            &gemini_chat,
            r#"{"sessionId":"gem-1","messages":[{"role":"user","content":"Hi"}]}"#,
        )
        .unwrap();
        assert!(delete_session_in(&home, &gemini_oauth.to_string_lossy()).is_err());
        assert!(gemini_oauth.exists());
        assert!(delete_session_in(&home, &kimi_state.to_string_lossy()).is_err());
        assert!(kimi_state.exists());
        assert!(delete_session_in(&home, &gemini_chat.to_string_lossy()).is_ok());
        assert!(!gemini_chat.exists());

        // 5) OpenCode 优先采用 opencode.db 真实消息（支持 part 拆分表）而非 storage/session/*.json 空壳
        std::fs::write(
            oc_json_dir.join("oc-1.json"),
            r#"{"id":"oc-1","title":"Shell Title","directory":"/repo/oc","time":{"updated":1700000000000}}"#,
        )
        .unwrap();
        {
            let conn = Connection::open(&oc_db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER);
                 CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
                 CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
                 INSERT INTO session VALUES ('oc-1', 'DB Title', '/repo/oc', 1700000000555);
                 INSERT INTO message VALUES ('m1', 'oc-1', 1, '{\"role\":\"user\"}');
                 INSERT INTO part VALUES ('p1', 'm1', 1, '{\"type\":\"text\",\"text\":\"来自 part 表的消息\"}');",
            )
            .unwrap();
        }
        let oc_list = list_sessions_in(&home, Some("opencode"), None, 10);
        let oc_arr = oc_list["sessions"].as_array().unwrap();
        assert_eq!(oc_arr.len(), 1);
        let oc_fp = oc_arr[0]["filePath"].as_str().unwrap();
        assert!(oc_fp.starts_with("sqlite://"));
        assert!(oc_arr[0]["updatedAt"].as_str().unwrap().contains(".555Z"));
        let oc_detail = read_session_detail_in(&home, oc_fp).unwrap();
        assert_eq!(oc_detail["messages"][0]["text"], "来自 part 表的消息");

        // 6) Unicode 大小写搜索与 pi 路径引号安全性
        let uni_res = list_sessions_in(&home, Some("claude-code"), Some("ж"), 10);
        assert_eq!(uni_res["count"], 1);
        assert_eq!(
            resume_cmd_for("pi", "pi-1", Path::new("/tmp/a\"; rm -rf /")),
            if cfg!(windows) {
                ""
            } else {
                "pi --session '/tmp/a\"; rm -rf /'"
            }
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn rolls_up_session_usage_incrementally_and_builds_structured_turns() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-m6-rust-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw_dir = home.join(".openclaw");
        let claude_dir = home.join(".claude").join("projects").join("proj-rust");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        std::fs::create_dir_all(&claude_dir).unwrap();

        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        let fp = claude_dir.join("turn-demo.jsonl");
        std::fs::write(
            &fp,
            [
                serde_json::json!({
                    "sessionId": "r-1",
                    "cwd": "/repo/proj-rust",
                    "timestamp": format!("{today}T08:00:00Z"),
                    "message": { "role": "user", "content": "Patch src/app.rs" }
                })
                .to_string(),
                serde_json::json!({
                    "sessionId": "r-1",
                    "timestamp": format!("{today}T08:00:02Z"),
                    "message": {
                        "id": "m-stream-1",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [
                            { "type": "thinking", "thinking": "Inspecting module..." },
                            { "type": "tool_use", "id": "tu-1", "name": "edit_file", "input": { "file_path": "src/app.rs" } }
                        ],
                        "usage": { "input_tokens": 500, "output_tokens": 20 }
                    }
                })
                .to_string(),
                serde_json::json!({
                    "sessionId": "r-1",
                    "timestamp": format!("{today}T08:00:04Z"),
                    "message": {
                        "id": "m-stream-1",
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "content": [{ "type": "text", "text": "Done patching." }],
                        "usage": { "input_tokens": 500, "output_tokens": 110, "cache_read_input_tokens": 80 }
                    }
                })
                .to_string(),
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();

        let conn = crate::commands::switch::db::open_db_at(&openclaw_dir).unwrap();
        let res1 = refresh_session_usage_rollup_in(&conn, &home, false).unwrap();
        assert_eq!(res1["updatedFiles"], 1);
        assert_eq!(res1["skippedFiles"], 0);

        let res2 = refresh_session_usage_rollup_in(&conn, &home, false).unwrap();
        assert_eq!(res2["updatedFiles"], 0);
        assert_eq!(res2["skippedFiles"], 1);

        let q =
            crate::commands::switch::db::query_usage_rollup_conn(&conn, 7, "auto", None).unwrap();
        assert_eq!(q["resolvedSource"], "sessions");
        assert_eq!(q["summary"]["inputTokens"], 500);
        assert_eq!(q["summary"]["outputTokens"], 110);
        assert_eq!(q["summary"]["cacheReadTokens"], 80);
        assert!(!q["byProject"].as_array().unwrap().is_empty());

        let detail = read_session_detail_in(&home, &fp.to_string_lossy()).unwrap();
        let turns = detail["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0]["touchedFiles"][0], "src/app.rs");

        let _ = std::fs::remove_dir_all(&home);
    }
}
