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
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", &["claude-code"], false),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", &["claude-code"], false),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", &["claude-code"], false),
        ("CLAUDE_CODE_OAUTH_TOKEN", &["claude-code"], true),
        ("CLAUDE_CODE_USE_BEDROCK", &["claude-code"], false),
        ("CLAUDE_CODE_USE_VERTEX", &["claude-code"], false),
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
        (
            "HTTP_PROXY",
            &["claude-code", "codex", "gemini-cli", "openclaw"],
            false,
        ),
        (
            "HTTPS_PROXY",
            &["claude-code", "codex", "gemini-cli", "openclaw"],
            false,
        ),
        (
            "ALL_PROXY",
            &["claude-code", "codex", "gemini-cli", "openclaw"],
            false,
        ),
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
        // PowerShell $PROFILE 路径（Windows / 跨平台 pwsh）
        home_dir
            .join("Documents")
            .join("PowerShell")
            .join("Microsoft.PowerShell_profile.ps1"),
        home_dir
            .join("Documents")
            .join("PowerShell")
            .join("profile.ps1"),
        home_dir
            .join("Documents")
            .join("WindowsPowerShell")
            .join("Microsoft.PowerShell_profile.ps1"),
        home_dir
            .join("Documents")
            .join("WindowsPowerShell")
            .join("profile.ps1"),
        home_dir
            .join(".config")
            .join("powershell")
            .join("Microsoft.PowerShell_profile.ps1"),
    ]
}

fn mask_env_value(var_name: &str, val: &str, is_secret: bool) -> String {
    let trimmed = val.trim().trim_matches('"').trim_matches('\'');
    if is_secret {
        return api_key_mask(trimmed);
    }
    if var_name.ends_with("_PROXY") {
        if let (Some(scheme_idx), Some(at_idx)) = (trimmed.find("://"), trimmed.rfind('@')) {
            if at_idx > scheme_idx + 3 {
                let redacted = format!("{}***{}", &trimmed[..scheme_idx + 3], &trimmed[at_idx..]);
                return redacted.chars().take(80).collect();
            }
        }
    }
    trimmed.chars().take(80).collect()
}

fn parse_ps_quoted_arg(raw: &str) -> (&str, &str) {
    let t = raw.trim_start();
    if let Some(after_q) = t.strip_prefix('\'').or_else(|| t.strip_prefix('"')) {
        let q = t.chars().next().unwrap();
        if let Some(end) = after_q.find(q) {
            return (&after_q[..end], &after_q[end + 1..]);
        }
    }
    ("", "")
}

fn parse_shell_assignment(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    // PowerShell: $env:KEY = "VAL"
    if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("$env:") {
        let rest = &trimmed[5..];
        let (k, v) = rest.split_once('=')?;
        let key = k.trim();
        let val = v.trim();
        if !key.is_empty()
            && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            && !val.eq_ignore_ascii_case("$null")
            && val != "\"\""
            && val != "''"
        {
            return Some((key.to_string(), val.to_string()));
        }
        return None;
    }
    // PowerShell: [Environment]::SetEnvironmentVariable('KEY', 'VAL', ...)
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("::setenvironmentvariable(") {
        if let Some(open_idx) = trimmed.find('(') {
            let args = &trimmed[open_idx + 1..];
            let (key, rest1) = parse_ps_quoted_arg(args);
            let after_comma = rest1.trim_start().strip_prefix(',').unwrap_or("");
            let (val, _) = parse_ps_quoted_arg(after_comma);
            if !key.is_empty() && !val.is_empty() {
                return Some((key.to_string(), val.to_string()));
            }
        }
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

#[cfg(target_os = "windows")]
fn scan_windows_registry_env(items: &mut Vec<EnvConflictItem>) {
    use std::os::windows::process::CommandExt;
    for (subkey, source, suggestion_tpl) in [
        (
            r"HKCU\Environment",
            "win-registry-user",
            "可在 系统设置 -> 用户环境变量 中移除该项，或执行 [Environment]::SetEnvironmentVariable('{VAR}', $null, 'User')",
        ),
        (
            r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            "win-registry-system",
            "可在 系统设置 -> 系统环境变量 中移除该项",
        ),
    ] {
        let mut cmd = std::process::Command::new("reg.exe");
        cmd.args(["query", subkey]).creation_flags(0x08000000);
        let Ok(out) = cmd.output() else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with("HKEY_") {
                continue;
            }
            let parts: Vec<&str> = trimmed.splitn(3, "    ").filter(|p| !p.trim().is_empty()).collect();
            if parts.len() < 3 {
                continue;
            }
            let raw_name = parts[0].trim();
            let raw_val = parts[2].trim();
            if raw_val.is_empty() {
                continue;
            }
            if let Some((canonical_name, apps, is_secret)) = watched_vars()
                .iter()
                .find(|(w, _, _)| w.eq_ignore_ascii_case(raw_name))
            {
                items.push(EnvConflictItem {
                    var_name: (*canonical_name).to_string(),
                    masked_value: mask_env_value(canonical_name, raw_val, *is_secret),
                    source: source.into(),
                    file_path: subkey.into(),
                    line_number: 0,
                    affected_apps: apps.iter().map(|s| s.to_string()).collect(),
                    can_auto_comment: false,
                    suggestion: suggestion_tpl.replace("{VAR}", canonical_name),
                });
            }
        }
    }
}

pub fn scan_env_conflicts_in(home_dir: &Path, include_process_env: bool) -> Value {
    let mut items: Vec<EnvConflictItem> = Vec::new();
    let mut seen_rc: HashSet<String> = HashSet::new();

    // 1. 扫描 Shell 与 PowerShell $PROFILE 配置文件（可定位精确文件与行号，支持一键注释隔离）
    for rc_path in known_shell_rc_paths(home_dir) {
        if !rc_path.is_file() {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&rc_path) else {
            continue;
        };
        let path_str = rc_path.to_string_lossy().into_owned();
        let is_ps = rc_path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("ps1"));
        for (idx, line) in content.lines().enumerate() {
            let Some((k, raw_v)) = parse_shell_assignment(line) else {
                continue;
            };
            if let Some((canonical, apps, is_secret)) = watched_vars().iter().find(|(w, _, _)| {
                if is_ps {
                    w.eq_ignore_ascii_case(&k)
                } else {
                    *w == k
                }
            }) {
                let dedup = format!("{path_str}:{}:{canonical}", idx + 1);
                if !seen_rc.insert(dedup) {
                    continue;
                }
                items.push(EnvConflictItem {
                    var_name: (*canonical).to_string(),
                    masked_value: mask_env_value(canonical, &raw_v, *is_secret),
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

    // 2. 扫描当前系统/进程环境变量与 Windows 注册表持久化变量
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
                    masked_value: mask_env_value(var_name, trimmed, *is_secret),
                    source: "process-env".into(),
                    file_path: String::new(),
                    line_number: 0,
                    affected_apps: apps.iter().map(|s| s.to_string()).collect(),
                    can_auto_comment: false,
                    suggestion: unset_hint,
                });
            }
        }
        #[cfg(target_os = "windows")]
        scan_windows_registry_env(&mut items);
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
    if !line
        .to_ascii_lowercase()
        .contains(&var_name.to_ascii_lowercase())
    {
        return Err(format!(
            "第 {line_number} 行已不包含变量 {var_name}，请刷新后重试"
        ));
    }
    let trim_start = line.trim_start();
    if !trim_start.starts_with('#') && !trim_start.starts_with(": #") {
        let lower_target = target_canon.to_string_lossy().to_ascii_lowercase();
        let is_posix_shell = !lower_target.ends_with(".ps1") && !lower_target.ends_with(".fish");
        if is_posix_shell {
            // POSIX shell 在 if/then/fi 等控制块内不允许空语句体，替换为 `: #` 空操作指令以保持语法闭合
            let mut single_if_replaced = None;
            if let Some(then_idx) = line.find("; then ") {
                let after_then_idx = then_idx + "; then ".len();
                let before_stmt = &line[..after_then_idx];
                let stmt = &line[after_then_idx..];
                let has_inline_fi = stmt.trim_end().ends_with("; fi");
                if before_stmt.trim_start().starts_with("if ")
                    && stmt.trim_start().starts_with("export ")
                    && !has_inline_fi
                {
                    single_if_replaced = Some(format!(
                        "{before_stmt}: # [disabled by ClawPanel] {stmt}"
                    ));
                }
            }
            if let Some(replaced) = single_if_replaced {
                lines[idx] = replaced;
            } else {
                let indent = &line[..line.len() - trim_start.len()];
                lines[idx] = format!("{indent}: # [disabled by ClawPanel] {trim_start}");
            }
        } else {
            lines[idx] = format!("# [disabled by ClawPanel] {line}");
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::open_db_at;

    #[test]
    fn scans_powershell_profile_proxy_and_comments_safely() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-env-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw = home.join(".openclaw");
        let ps_dir = home.join("Documents").join("PowerShell");
        std::fs::create_dir_all(&openclaw).unwrap();
        std::fs::create_dir_all(&ps_dir).unwrap();
        let conn = open_db_at(&openclaw).unwrap();

        let ps_file = ps_dir.join("Microsoft.PowerShell_profile.ps1");
        std::fs::write(
            &ps_file,
            "$env:anthropic_api_key = \"sk-ant-secret-9999\"\n[Environment]::SetEnvironmentVariable('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-tok-8888', 'User')\n$env:HTTP_PROXY = \"http://alice:pass123@127.0.0.1:7890\"\n",
        )
        .unwrap();

        let scan = scan_env_conflicts_in(&home, false);
        let list = scan["conflicts"].as_array().unwrap();
        assert_eq!(list.len(), 3);
        let proxy = list.iter().find(|c| c["varName"] == "HTTP_PROXY").unwrap();
        assert!(!proxy["maskedValue"].as_str().unwrap().contains("pass123"));
        assert!(proxy["maskedValue"]
            .as_str()
            .unwrap()
            .contains("http://***@127.0.0.1:7890"));

        let res = comment_shell_env_line_in(
            &conn,
            &home,
            &openclaw,
            &ps_file.to_string_lossy(),
            1,
            "ANTHROPIC_API_KEY",
        )
        .unwrap();
        assert_eq!(res["ok"], true);
        let updated = std::fs::read_to_string(&ps_file).unwrap();
        assert!(updated.starts_with("# [disabled by ClawPanel] $env:anthropic_api_key"));

        // POSIX shell rc 文件（如 .zshrc）在 if/then/fi 块内使用 `: #` 空操作保持语法闭合
        let zshrc = home.join(".zshrc");
        std::fs::write(
            &zshrc,
            "if [ -z \"$KEEP\" ]; then\n  export OPENAI_API_KEY=\"sk-posix-test-1234\"\nfi\n",
        )
        .unwrap();
        let res_posix = comment_shell_env_line_in(
            &conn,
            &home,
            &openclaw,
            &zshrc.to_string_lossy(),
            2,
            "OPENAI_API_KEY",
        )
        .unwrap();
        assert_eq!(res_posix["ok"], true);
        let zshrc_after = std::fs::read_to_string(&zshrc).unwrap();
        assert!(zshrc_after.contains(": # [disabled by ClawPanel] export OPENAI_API_KEY"));

        let _ = std::fs::remove_dir_all(&home);
    }
}
