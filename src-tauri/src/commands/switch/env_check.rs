//! 环境变量冲突扫描与安全修复（Rust 桌面端）
//!
//! 专治「在面板切了渠道/代理，但终端里 Claude Code / Codex / Gemini CLI 却不生效」的头号隐形元凶：
//! - 扫描当前进程环境变量与常见 Shell 配置文件（`.zshrc` / `.bashrc` / `.bash_profile` / `.profile` / `config.fish`）；
//! - 自动脱敏密钥值，绝不回传明文 Key；
//! - 对 Shell 文件内的冲突行提供一键「快照备份 + 注释隔离」（随时可通过快照页一键恢复）。

use super::db::api_key_mask;
use super::snapshot::{capture_snapshot, write_text_atomic};
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvConflictItem {
    pub var_name: String,
    pub masked_value: String,
    pub source: String,
    pub file_path: String,
    pub line_number: usize,
    pub affected_apps: Vec<String>,
    pub can_auto_comment: bool,
    pub suggestion: String,
}

fn watched_vars() -> &'static [(&'static str, &'static [&'static str], bool)] {
    &[
        (
            "ANTHROPIC_BASE_URL",
            &["claude-code", "minimax-code"],
            false,
        ),
        ("ANTHROPIC_AUTH_TOKEN", &["claude-code"], true),
        (
            "ANTHROPIC_API_KEY",
            &["claude-code", "hermes", "minimax-code"],
            true,
        ),
        ("ANTHROPIC_MODEL", &["claude-code"], false),
        (
            "OPENAI_BASE_URL",
            &["codex", "chatgpt", "qwen-code", "hermes"],
            false,
        ),
        (
            "OPENAI_API_KEY",
            &["codex", "chatgpt", "qwen-code", "hermes"],
            true,
        ),
        ("OPENAI_MODEL", &["qwen-code", "codex"], false),
        ("GOOGLE_GEMINI_BASE_URL", &["gemini-cli"], false),
        ("GEMINI_API_KEY", &["gemini-cli"], true),
        ("GEMINI_MODEL", &["gemini-cli"], false),
        ("GOOGLE_API_KEY", &["gemini-cli", "hermes"], true),
    ]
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

fn known_shell_rc_paths(home_dir: &Path) -> Vec<PathBuf> {
    vec![
        home_dir.join(".zshrc"),
        home_dir.join(".zprofile"),
        home_dir.join(".zshenv"),
        home_dir.join(".bashrc"),
        home_dir.join(".bash_profile"),
        home_dir.join(".profile"),
        home_dir.join(".config").join("fish").join("config.fish"),
    ]
}

fn mask_env_value(val: &str, is_secret: bool) -> String {
    let trimmed = val.trim().trim_matches('"').trim_matches('\'');
    if is_secret {
        api_key_mask(trimmed)
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn parse_shell_assignment(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    // fish: set -gx KEY VAL
    if let Some(rest) = trimmed.strip_prefix("set ") {
        let parts: Vec<&str> = rest.split_whitespace().collect();
        let non_flags: Vec<&str> = parts.into_iter().filter(|p| !p.starts_with('-')).collect();
        if non_flags.len() >= 2 {
            return Some((non_flags[0].to_string(), non_flags[1..].join(" ")));
        }
        return None;
    }
    let body = trimmed.strip_prefix("export ").unwrap_or(trimmed).trim();
    let (k, v) = body.split_once('=')?;
    let key = k.trim();
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some((key.to_string(), v.trim().to_string()))
}

pub fn scan_env_conflicts_in(home_dir: &Path, include_process_env: bool) -> Value {
    let mut items: Vec<EnvConflictItem> = Vec::new();
    let mut seen_rc: HashSet<String> = HashSet::new();

    // 1. 扫描 Shell 配置文件（可定位精确文件与行号，支持一键注释隔离）
    for rc_path in known_shell_rc_paths(home_dir) {
        if !rc_path.is_file() {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&rc_path) else {
            continue;
        };
        let path_str = rc_path.to_string_lossy().into_owned();
        for (idx, line) in content.lines().enumerate() {
            let Some((k, raw_v)) = parse_shell_assignment(line) else {
                continue;
            };
            if let Some((_, apps, is_secret)) = watched_vars().iter().find(|(w, _, _)| *w == k) {
                let dedup = format!("{path_str}:{}:{k}", idx + 1);
                if !seen_rc.insert(dedup) {
                    continue;
                }
                items.push(EnvConflictItem {
                    var_name: k.clone(),
                    masked_value: mask_env_value(&raw_v, *is_secret),
                    source: "shell-rc".into(),
                    file_path: path_str.clone(),
                    line_number: idx + 1,
                    affected_apps: apps.iter().map(|s| s.to_string()).collect(),
                    can_auto_comment: true,
                    suggestion: format!(
                        "可在 {} 第 {} 行注释掉该变量并重启终端",
                        rc_path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("配置文件"),
                        idx + 1
                    ),
                });
            }
        }
    }

    // 2. 扫描当前系统/进程环境变量
    if include_process_env {
        for (var_name, apps, is_secret) in watched_vars() {
            if let Ok(val) = std::env::var(var_name) {
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let unset_hint = if cfg!(windows) {
                    format!("PowerShell 执行: [Environment]::SetEnvironmentVariable('{var_name}', $null, 'User')")
                } else {
                    format!("终端执行: unset {var_name}")
                };
                items.push(EnvConflictItem {
                    var_name: (*var_name).to_string(),
                    masked_value: mask_env_value(trimmed, *is_secret),
                    source: "process-env".into(),
                    file_path: String::new(),
                    line_number: 0,
                    affected_apps: apps.iter().map(|s| s.to_string()).collect(),
                    can_auto_comment: false,
                    suggestion: unset_hint,
                });
            }
        }
    }

    json!({
        "conflicts": items,
        "count": items.len(),
    })
}

pub fn comment_shell_env_line_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    file_path: &str,
    line_number: usize,
    var_name: &str,
) -> Result<Value, String> {
    if line_number == 0 {
        return Err("无效行号".into());
    }
    let target = PathBuf::from(file_path);
    let allowed = known_shell_rc_paths(home_dir);
    let target_canon = target
        .canonicalize()
        .map_err(|_| "目标文件不存在".to_string())?;
    let is_allowed = allowed
        .iter()
        .filter_map(|p| p.canonicalize().ok())
        .any(|p| p == target_canon);
    if !is_allowed {
        return Err("安全限制：仅允许注释用户主目录内已知 Shell 配置文件".into());
    }

    let raw =
        std::fs::read_to_string(&target_canon).map_err(|e| format!("读取配置文件失败: {e}"))?;
    let eol = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = raw
        .split('\n')
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect();
    if line_number > lines.len() {
        return Err("行号超出文件范围".into());
    }
    let idx = line_number - 1;
    let line = &lines[idx];
    if !line.contains(var_name) {
        return Err(format!(
            "第 {line_number} 行已不包含变量 {var_name}，请刷新后重试"
        ));
    }
    if !line.trim_start().starts_with('#') {
        lines[idx] = format!("# [disabled by ClawPanel] {line}");
    }
    let mut next = lines.join(eol);
    if raw.ends_with('\n') && !next.ends_with(eol) {
        next.push_str(eol);
    }

    let snap = capture_snapshot(
        conn,
        openclaw_dir,
        "env-check",
        &target_canon,
        &format!("env:comment:{var_name}"),
    )?;
    write_text_atomic(&target_canon, &next, false)?;
    Ok(json!({ "ok": true, "snapshot": snap }))
}

pub fn scan_env_conflicts() -> Value {
    scan_env_conflicts_in(&default_home_dir(), true)
}

pub fn comment_shell_env_line(
    conn: &Connection,
    file_path: &str,
    line_number: usize,
    var_name: &str,
) -> Result<Value, String> {
    comment_shell_env_line_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        file_path,
        line_number,
        var_name,
    )
}
