//! 跨工具统一会话浏览器与一键 Resume（Rust 桌面端）
//!
//! 只读扫描主流 Coding CLI 的真实本地会话文件：
//! - Claude Code：`~/.claude/projects/<project>/*.jsonl`（`claude --resume <id>`）
//! - Codex / ChatGPT Desktop：`~/.codex/sessions/**/*.jsonl`（`codex resume <id>`）
//! - Gemini CLI：`~/.gemini/tmp/*/chats/*.json`（`gemini --resume <id>`）
//!
//! 安全不变量：所有详情读取与清理操作均严格校验 canonical 路径落在已知会话根目录下。

use serde::Serialize;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSessionSummary {
    pub id: String,
    pub app_id: String,
    pub app_name: String,
    pub project: String,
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

fn session_roots(home_dir: &Path) -> Vec<(&'static str, &'static str, PathBuf)> {
    let codex_dir = std::env::var("CODEX_HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir.join(".codex"));
    vec![
        (
            "claude-code",
            "Claude Code",
            home_dir.join(".claude").join("projects"),
        ),
        ("codex", "Codex / ChatGPT", codex_dir.join("sessions")),
        (
            "gemini-cli",
            "Gemini CLI",
            home_dir.join(".gemini").join("tmp"),
        ),
    ]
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
                    .and_then(Value::as_str)
            })
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .to_string(),
        _ => String::new(),
    }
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
    let project = file_path
        .parent()
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    let mut session_id = stem.clone();
    let mut title = String::new();
    let mut msg_count = 0usize;

    for line in reader.lines().take(120).flatten() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(sid) = v
            .get("sessionId")
            .or_else(|| v.pointer("/payload/id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            session_id = sid.to_string();
        }
        let role = v
            .get("type")
            .or_else(|| v.pointer("/message/role"))
            .or_else(|| v.pointer("/payload/role"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(role, "user" | "assistant" | "response_item") {
            msg_count += 1;
        }
        if title.is_empty()
            && (role == "user"
                || v.pointer("/payload/role").and_then(Value::as_str) == Some("user"))
        {
            let txt = v
                .pointer("/message/content")
                .or_else(|| v.pointer("/payload/content"))
                .or_else(|| v.get("content"))
                .map(extract_text_snippet)
                .unwrap_or_default();
            if !txt.is_empty() {
                title = txt.chars().take(120).collect();
            }
        }
    }

    if title.is_empty() {
        title = stem;
    }
    let resume_cmd = if app_id == "claude-code" {
        format!("claude --resume {session_id}")
    } else {
        format!("codex resume {session_id}")
    };
    Some(CliSessionSummary {
        id: session_id,
        app_id: app_id.into(),
        app_name: app_name.into(),
        project,
        title,
        message_count: msg_count,
        updated_at: ms_to_iso(mtime),
        updated_ms: mtime,
        file_path: file_path.to_string_lossy().into_owned(),
        resume_cmd,
        bytes,
    })
}

fn summarize_gemini_session(file_path: &Path, mtime: u64, bytes: u64) -> Option<CliSessionSummary> {
    let raw = std::fs::read_to_string(file_path).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let stem = file_path.file_stem()?.to_string_lossy().to_string();
    let session_id = v
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or(&stem)
        .to_string();
    let msgs = v.get("messages").and_then(Value::as_array);
    let msg_count = msgs.map(|a| a.len()).unwrap_or(0);
    let title = msgs
        .and_then(|arr| {
            arr.iter()
                .find(|m| m.get("type").and_then(Value::as_str) == Some("user"))
                .and_then(|m| m.get("content"))
                .map(extract_text_snippet)
        })
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect())
        .unwrap_or(stem);
    Some(CliSessionSummary {
        id: session_id.clone(),
        app_id: "gemini-cli".into(),
        app_name: "Gemini CLI".into(),
        project: file_path
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        title,
        message_count: msg_count,
        updated_at: ms_to_iso(mtime),
        updated_ms: mtime,
        file_path: file_path.to_string_lossy().into_owned(),
        resume_cmd: format!("gemini --resume {session_id}"),
        bytes,
    })
}

pub fn list_sessions_in(
    home_dir: &Path,
    app_filter: Option<&str>,
    query: Option<&str>,
    limit: usize,
) -> Value {
    let mut candidates: Vec<(&'static str, &'static str, PathBuf, u64, u64)> = Vec::new();
    let filter = app_filter.map(str::trim).filter(|s| !s.is_empty());

    for (app_id, app_name, root) in session_roots(home_dir) {
        if let Some(f) = filter {
            if f != app_id && !(f == "chatgpt" && app_id == "codex") {
                continue;
            }
        }
        if !root.is_dir() {
            continue;
        }
        let ext = if app_id == "gemini-cli" {
            "json"
        } else {
            "jsonl"
        };
        let mut files = Vec::new();
        collect_files(&root, ext, 5, &mut files);
        for (p, mtime, bytes) in files {
            if app_id == "gemini-cli"
                && !p
                    .parent()
                    .and_then(|d| d.file_name())
                    .is_some_and(|n| n == "chats")
            {
                continue;
            }
            candidates.push((app_id, app_name, p, mtime, bytes));
        }
    }

    // 先按修改时间降序裁剪，再读取正文摘要，确保万级会话仍毫秒级返回
    candidates.sort_by_key(|a| std::cmp::Reverse(a.3));
    let cap = limit.clamp(1, 200);
    let q_low = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());

    let mut sessions = Vec::new();
    for (app_id, app_name, p, mtime, bytes) in candidates.into_iter().take(cap * 3) {
        let item = if app_id == "gemini-cli" {
            summarize_gemini_session(&p, mtime, bytes)
        } else {
            summarize_jsonl_session(app_id, app_name, &p, mtime, bytes)
        };
        let Some(s) = item else { continue };
        if let Some(ref q) = q_low {
            let hay =
                format!("{} {} {} {}", s.title, s.project, s.id, s.app_name).to_ascii_lowercase();
            if !hay.contains(q) {
                continue;
            }
        }
        sessions.push(s);
        if sessions.len() >= cap {
            break;
        }
    }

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
    let ok_ext = canon
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("jsonl") || e.eq_ignore_ascii_case("json"));
    if !ok_ext {
        return Err("安全限制：仅允许访问 .jsonl / .json 会话文件".into());
    }
    let in_known_root = session_roots(home_dir)
        .into_iter()
        .filter_map(|(_, _, r)| r.canonicalize().ok())
        .any(|r| canon.starts_with(&r));
    if !in_known_root {
        return Err("安全限制：目标路径不在受支持的 CLI 会话目录内".into());
    }
    Ok(canon)
}

pub fn read_session_detail_in(home_dir: &Path, file_path: &str) -> Result<Value, String> {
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
            for m in arr.iter().take(80) {
                let role = m.get("type").and_then(Value::as_str).unwrap_or("message");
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
        for line in reader.lines().take(300).flatten() {
            let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            let role = v
                .pointer("/message/role")
                .or_else(|| v.pointer("/payload/role"))
                .or_else(|| v.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !matches!(role, "user" | "assistant") {
                continue;
            }
            let text = v
                .pointer("/message/content")
                .or_else(|| v.pointer("/payload/content"))
                .or_else(|| v.get("content"))
                .map(extract_text_snippet)
                .unwrap_or_default();
            if !text.is_empty() {
                messages.push(
                    json!({ "role": role, "text": text.chars().take(1500).collect::<String>() }),
                );
                if messages.len() >= 80 {
                    break;
                }
            }
        }
    }
    Ok(json!({ "filePath": canon.to_string_lossy(), "messages": messages }))
}

pub fn delete_session_in(home_dir: &Path, file_path: &str) -> Result<Value, String> {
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
