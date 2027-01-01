//! 跨工具统一会话浏览器与一键 Resume（Rust 桌面端）
//!
//! 只读扫描主流 Coding CLI 的真实本地会话文件：
//! - Claude Code：`~/.claude/projects/<project>/*.jsonl`（`claude --resume <id>`）
//! - Codex / ChatGPT Desktop：`~/.codex/sessions/**/*.jsonl`（`codex resume <id>`）
//! - Gemini CLI：`~/.gemini/tmp/*/chats/*.json`（`gemini --resume <id>`）
//!
//! 安全不变量：所有详情读取与清理操作均严格校验 canonical 路径落在已知会话根目录下。

use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

const MAX_SCAN_JSONL_LINES: usize = 5_000;
const MAX_DETAIL_SCAN_LINES: usize = 20_000;
const MAX_DETAIL_MESSAGES: usize = 200;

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
    let clean = cwd.trim();
    if !clean.is_empty() {
        if let Some(name) = Path::new(clean)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
        {
            return name.to_string();
        }
        return clean.to_string();
    }
    fallback.to_string()
}

fn resume_cmd_for(app_id: &str, session_id: &str, file_path: &Path) -> String {
    match app_id {
        "claude-code" => format!("claude --resume {session_id}"),
        "codex" => format!("codex resume {session_id}"),
        "gemini-cli" => format!("gemini --resume {session_id}"),
        "opencode" => format!("opencode -s {session_id}"),
        "hermes" => format!("hermes --resume {session_id}"),
        "pi" => format!("pi --session \"{}\"", file_path.to_string_lossy()),
        "oh-my-pi" => format!("omp --session \"{}\"", file_path.to_string_lossy()),
        "qwen-code" => format!("qwen --resume {session_id}"),
        "kimi-code" => format!("kimi --session {session_id}"),
        "openclaw" => "openclaw".into(),
        _ => format!("{app_id} --resume {session_id}"),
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
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default()
}

fn extract_text_snippet(val: &Value) -> String {
    match val {
        Value::String(s) => s.trim().to_string(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|b| {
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
        _ => String::new(),
    }
}

fn extract_jsonl_role_and_text(v: &Value) -> Option<(String, String)> {
    let top_type = v.get("type").and_then(Value::as_str).unwrap_or("");
    // Codex event_msg（user_message / agent_message）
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
                return Some(("user".into(), msg));
            }
            if ev_type == "agent_message" {
                return Some(("assistant".into(), msg));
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
                return Some((p_role.into(), txt));
            }
        }
        return None;
    }
    // Kimi wire.jsonl TurnBegin
    if top_type == "TurnBegin" {
        let txt = v
            .pointer("/payload/user_input")
            .or_else(|| v.pointer("/message/content"))
            .map(extract_text_snippet)
            .unwrap_or_default();
        if !txt.is_empty() {
            return Some(("user".into(), txt));
        }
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
        Some((role.to_string(), text))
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

fn summarize_jsonl_session(
    app_id: &str,
    app_name: &str,
    file_path: &Path,
    mtime: u64,
    bytes: u64,
) -> Option<CliSessionSummary> {
    let file = File::open(file_path).ok()?;
    let reader = BufReader::new(file);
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
    let mut msg_count = 0usize;

    for line in reader.lines().take(MAX_SCAN_JSONL_LINES).flatten() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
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
        if let Some((role, txt)) = extract_jsonl_role_and_text(&v) {
            msg_count += 1;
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

    if title.is_empty() {
        title = if !automation_title.is_empty() {
            automation_title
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
                .filter_map(|m| m.get("content").map(extract_text_snippet))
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
        resume_cmd: format!("opencode -s {session_id}"),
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
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, COALESCE(title, ''), COALESCE(directory, ''), COALESCE(time_updated, 0) FROM session ORDER BY time_updated DESC LIMIT 200",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3).unwrap_or(0),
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
                        message_count: 0,
                        updated_at: ms_to_iso(updated_ms),
                        updated_ms,
                        file_path: format!("sqlite://{db_str}#{}", row.0),
                        resume_cmd: format!("opencode -s {}", row.0),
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
                        resume_cmd: format!("hermes --resume {}", row.0),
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

    candidates.sort_by_key(|a| std::cmp::Reverse(a.4));
    let cap = limit.clamp(1, 200);
    let q_low = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    // 先对全量有序候选流执行搜索过滤，再截断返回 cap 条，避免关键词匹配不到早期会话
    let mut sessions = Vec::new();
    let mut seen_ids: HashSet<(String, String)> = HashSet::new();
    for (app_id, app_name, kind, p, mtime, bytes) in candidates {
        let item = match kind {
            RootKind::Gemini | RootKind::QwenGemini => {
                summarize_chat_json_session(app_id, app_name, &p, mtime, bytes)
            }
            RootKind::OpenCodeJson => summarize_opencode_json_session(&p, mtime, bytes),
            _ => summarize_jsonl_session(app_id, app_name, &p, mtime, bytes),
        };
        let Some(s) = item else { continue };
        if let Some(ref q) = q_low {
            let hay = format!(
                "{} {} {} {} {}",
                s.title, s.project, s.cwd, s.id, s.app_name
            )
            .to_ascii_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        seen_ids.insert((s.app_id.clone(), s.id.clone()));
        sessions.push(s);
        if sessions.len() >= cap && db_items.is_empty() {
            break;
        }
    }

    for s in db_items {
        if !seen_ids.insert((s.app_id.clone(), s.id.clone())) {
            continue;
        }
        if let Some(ref q) = q_low {
            let hay = format!(
                "{} {} {} {} {}",
                s.title, s.project, s.cwd, s.id, s.app_name
            )
            .to_ascii_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        sessions.push(s);
    }

    sessions.sort_by_key(|a| std::cmp::Reverse(a.updated_ms));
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
            if kind == RootKind::OpenClawAgents
                && !canon
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "sessions")
            {
                return false;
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
    let (db_raw, sid) = rest
        .split_once('#')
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
            "SELECT COALESCE(role, 'message'), COALESCE(content, '') FROM messages WHERE session_id = ?1 ORDER BY rowid ASC LIMIT 200",
        ) {
            if let Ok(rows) = stmt.query_map([sid], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for (role, text) in rows.flatten() {
                    if !text.trim().is_empty() {
                        messages.push(
                            json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }),
                        );
                    }
                }
            }
        }
    } else if allowed.0 == "opencode" {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT COALESCE(data, '') FROM message WHERE session_id = ?1 ORDER BY time_created ASC LIMIT 200",
        ) {
            if let Ok(rows) = stmt.query_map([sid], |r| r.get::<_, String>(0)) {
                for raw in rows.flatten() {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                        let role = v.get("role").and_then(Value::as_str).unwrap_or("message");
                        let text = v
                            .get("content")
                            .or_else(|| v.get("text"))
                            .map(extract_text_snippet)
                            .unwrap_or_default();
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

pub fn read_session_detail_in(home_dir: &Path, file_path: &str) -> Result<Value, String> {
    if file_path.starts_with("sqlite://") {
        return read_sqlite_session_detail(home_dir, file_path);
    }
    let canon = validate_session_file_in(home_dir, file_path)?;
    let mut messages = Vec::new();
    if canon
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("json"))
    {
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
                    .map(extract_text_snippet)
                    .unwrap_or_default();
                if !text.is_empty() {
                    messages.push(json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }));
                }
            }
        }
    } else {
        let file = File::open(&canon).map_err(|e| e.to_string())?;
        let reader = BufReader::new(file);
        for line in reader.lines().take(MAX_DETAIL_SCAN_LINES).flatten() {
            let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            let Some((role, text)) = extract_jsonl_role_and_text(&v) else {
                continue;
            };
            messages
                .push(json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }));
        }
        if messages.len() > MAX_DETAIL_MESSAGES {
            messages = messages.split_off(messages.len() - MAX_DETAIL_MESSAGES);
        }
    }
    Ok(json!({ "filePath": canon.to_string_lossy(), "messages": messages }))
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
}
