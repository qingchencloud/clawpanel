//! Milestone 5：跨平台一键终端启动器（支持 Windows Terminal / PowerShell / CMD / iTerm2 / Warp / WezTerm / Alacritty / Kitty / Linux 终端）

use super::db::{get_meta_json_conn, set_meta_json_conn};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(any(target_os = "windows", test))]
const DEFAULT_WINDOWS_POWERSHELL: &str =
    r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";

#[cfg(target_os = "windows")]
fn default_windows_powershell_path() -> String {
    if let Ok(root) = std::env::var("SystemRoot") {
        let trimmed = root.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
                .to_string_lossy()
                .into_owned();
        }
    }
    DEFAULT_WINDOWS_POWERSHELL.to_string()
}

/// 从 `where` 返回的多行候选中选择优先的 `.exe` 路径（优先真实安装目录而非 `\WindowsApps\`）
#[cfg(any(target_os = "windows", test))]
pub(crate) fn select_preferred_windows_exe<S: AsRef<str>>(lines: &[S]) -> Option<String> {
    let exe_matches: Vec<String> = lines
        .iter()
        .map(|s| s.as_ref().trim())
        .filter(|s| !s.is_empty() && s.to_ascii_lowercase().ends_with(".exe"))
        .map(str::to_string)
        .collect();
    if exe_matches.is_empty() {
        return None;
    }
    exe_matches
        .iter()
        .find(|p| !p.to_ascii_lowercase().contains(r"\windowsapps\"))
        .cloned()
        .or_else(|| exe_matches.into_iter().next())
}

#[cfg(target_os = "windows")]
fn resolve_windows_exe(bin: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new("where");
    cmd.arg(bin)
        .env("PATH", crate::commands::enhanced_path())
        .creation_flags(0x08000000);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let lines: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::to_string)
        .collect();
    select_preferred_windows_exe(&lines)
}

/// 解析 Windows PowerShell 真实可执行路径（优先 pwsh.exe 真实安装目录，回退 powershell.exe）
#[cfg(target_os = "windows")]
pub fn resolve_windows_powershell() -> String {
    resolve_windows_exe("pwsh.exe")
        .or_else(|| resolve_windows_exe("powershell.exe"))
        .unwrap_or_else(default_windows_powershell_path)
}

/// 转义 Windows Terminal 参数：剔除非根目录末尾反斜杠并转义 `;` 分号分隔符
#[cfg(any(target_os = "windows", test))]
pub(crate) fn escape_wt_arg(s: &str) -> String {
    let mut trimmed = s.trim();
    let is_drive_root = trimmed.len() >= 3
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
        && trimmed[2..].chars().all(|c| c == '\\' || c == '/');
    if is_drive_root {
        let drive = &trimmed[..2];
        return format!("{drive}\\");
    }
    if trimmed.len() > 1 {
        trimmed = trimmed.trim_end_matches(['\\', '/']);
    }
    trimmed.replace(';', r"\;")
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn encode_pwsh_command(script: &str) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    STANDARD.encode(bytes)
}

/// 构造 `wt.exe` 启动参数列表（显式使用 `new-tab` 与 `--` 分隔符，避免 `0x80070002` 解析错误）
#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_windows_terminal_args(
    work_dir: &str,
    run_cmd: &str,
    shell_exe: &str,
) -> Vec<String> {
    let mut args = vec!["new-tab".into(), "-d".into(), escape_wt_arg(work_dir)];
    let trimmed_cmd = run_cmd.trim();
    if !trimmed_cmd.is_empty() {
        let sh = if shell_exe.trim().is_empty() {
            DEFAULT_WINDOWS_POWERSHELL
        } else {
            shell_exe.trim()
        };
        args.push("--".into());
        // 对 shellExe 也执行分号转义，防止含 `;` 的路径被 wt.exe 拆分成多条子命令
        args.push(escape_wt_arg(sh));
        args.push("-NoExit".into());
        args.push("-EncodedCommand".into());
        args.push(encode_pwsh_command(trimmed_cmd));
    }
    args
}

/// 构造 Windows 无 `wt.exe` 时的直接进程启动参数（彻底去除 `cmd.exe /C start` 拼接层，配合 `CREATE_NEW_CONSOLE`）
#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_windows_direct_spawn_args(chosen: &str, run_cmd: &str) -> Vec<String> {
    let trimmed_cmd = run_cmd.trim();
    match chosen {
        "pwsh" | "powershell" => {
            let mut args = vec!["-NoExit".to_string()];
            if !trimmed_cmd.is_empty() {
                args.push("-EncodedCommand".into());
                args.push(encode_pwsh_command(trimmed_cmd));
            }
            args
        }
        _ => {
            if trimmed_cmd.is_empty() {
                Vec::new()
            } else {
                vec!["/K".into(), trimmed_cmd.to_string()]
            }
        }
    }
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

#[cfg(not(target_os = "macos"))]
fn has_command(bin: &str) -> bool {
    let finder = if cfg!(windows) { "where" } else { "which" };
    let mut cmd = Command::new(finder);
    cmd.arg(bin).env("PATH", crate::commands::enhanced_path());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.output().map(|o| o.status.success()).unwrap_or(false)
}

pub fn list_terminals(conn: &Connection) -> Result<Value, String> {
    let mut terminals: Vec<Value> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for (id, name, bin) in [
            ("wt", "Windows Terminal", "wt.exe"),
            ("pwsh", "PowerShell 7", "pwsh.exe"),
            ("powershell", "Windows PowerShell", "powershell.exe"),
            ("cmd", "命令提示符 (CMD)", "cmd.exe"),
        ] {
            if has_command(bin) {
                terminals.push(json!({ "id": id, "name": name, "bin": bin }));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        for (id, name, app_path) in [
            (
                "terminal",
                "macOS Terminal",
                "/System/Applications/Utilities/Terminal.app",
            ),
            ("iterm2", "iTerm2", "/Applications/iTerm.app"),
            ("warp", "Warp", "/Applications/Warp.app"),
            ("wezterm", "WezTerm", "/Applications/WezTerm.app"),
            ("alacritty", "Alacritty", "/Applications/Alacritty.app"),
            ("kitty", "Kitty", "/Applications/kitty.app"),
        ] {
            if Path::new(app_path).exists() || id == "terminal" {
                terminals.push(json!({ "id": id, "name": name, "bin": app_path }));
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for (id, name, bin) in [
            ("x-terminal-emulator", "系统默认终端", "x-terminal-emulator"),
            ("gnome-terminal", "GNOME Terminal", "gnome-terminal"),
            ("konsole", "Konsole", "konsole"),
            ("wezterm", "WezTerm", "wezterm"),
            ("alacritty", "Alacritty", "alacritty"),
            ("kitty", "Kitty", "kitty"),
            ("xfce4-terminal", "XFCE Terminal", "xfce4-terminal"),
            ("xterm", "XTerm", "xterm"),
        ] {
            if has_command(bin) {
                terminals.push(json!({ "id": id, "name": name, "bin": bin }));
            }
        }
    }

    let saved_pref = get_meta_json_conn(conn, "preferred_terminal")?
        .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty());
    let preferred = saved_pref
        .filter(|id| {
            terminals
                .iter()
                .any(|t| t["id"].as_str() == Some(id.as_str()))
        })
        .unwrap_or_else(|| {
            terminals
                .first()
                .and_then(|t| t["id"].as_str())
                .unwrap_or("")
                .to_string()
        });

    Ok(json!({
        "terminals": terminals,
        "preferred": preferred,
    }))
}

pub fn save_preferred_terminal(conn: &Connection, terminal_id: &str) -> Result<Value, String> {
    let tid = terminal_id.trim();
    if tid.is_empty() {
        return Err("首选终端 ID 不能为空".into());
    }
    let info = list_terminals(conn)?;
    let exists = info["terminals"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|t| t["id"].as_str() == Some(tid)));
    if !exists {
        return Err(format!("无效或未安装的终端标识: {tid}"));
    }
    set_meta_json_conn(conn, "preferred_terminal", &json!(tid))?;
    let mut updated = list_terminals(conn)?;
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("ok".into(), json!(true));
    }
    Ok(updated)
}

fn sanitize_terminal_env(extra_env: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    const BLOCKED: &[&str] = &[
        "PATH",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "DYLD_INSERT_LIBRARIES",
        "NODE_OPTIONS",
        "PYTHONPATH",
        "COMSPEC",
        "PATHEXT",
        "WINDIR",
        "SYSTEMROOT",
    ];
    let mut out = BTreeMap::new();
    for (raw_k, raw_v) in extra_env {
        let k = raw_k.trim();
        if k.is_empty() {
            continue;
        }
        let mut chars = k.chars();
        let valid_first = chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
        let valid_rest = chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !valid_first || !valid_rest {
            continue;
        }
        if BLOCKED.iter().any(|b| b.eq_ignore_ascii_case(k)) {
            continue;
        }
        let clean_v: String = raw_v
            .chars()
            .filter(|c| !matches!(c, '\0' | '\r' | '\n'))
            .collect();
        out.insert(k.to_string(), clean_v);
    }
    out
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_pwsh_env_prelude(env: &BTreeMap<String, String>, run_cmd: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (k, v) in env {
        let escaped = v.replace('\'', "''");
        parts.push(format!("$env:{k} = '{escaped}'"));
    }
    let cmd = run_cmd.trim();
    if !cmd.is_empty() {
        parts.push(cmd.to_string());
    }
    parts.join("; ")
}

#[cfg(any(not(target_os = "windows"), test))]
pub(crate) fn build_posix_env_prelude(env: &BTreeMap<String, String>, run_cmd: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (k, v) in env {
        let quoted = shell_quote(v);
        parts.push(format!("export {k}={quoted}"));
    }
    let cmd = run_cmd.trim();
    if !cmd.is_empty() {
        parts.push(cmd.to_string());
    }
    parts.join(" && ")
}

pub fn open_terminal(
    conn: &Connection,
    terminal_id: Option<&str>,
    command: Option<&str>,
    cwd: Option<&str>,
) -> Result<Value, String> {
    open_terminal_with_env(conn, terminal_id, command, cwd, &BTreeMap::new())
}

pub fn open_terminal_with_env(
    conn: &Connection,
    terminal_id: Option<&str>,
    command: Option<&str>,
    cwd: Option<&str>,
    extra_env: &BTreeMap<String, String>,
) -> Result<Value, String> {
    let info = list_terminals(conn)?;
    let chosen = terminal_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| info["preferred"].as_str().unwrap_or("").to_string());
    if chosen.is_empty() {
        return Err("当前环境未检测到可用的桌面终端程序".into());
    }
    if let Some(tid) = terminal_id.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = set_meta_json_conn(conn, "preferred_terminal", &json!(tid));
    }

    let run_cmd = command.unwrap_or("").trim();
    let sanitized_env = sanitize_terminal_env(extra_env);
    let work_dir = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).is_dir())
        .map(str::to_string)
        .unwrap_or_else(|| default_home_dir().to_string_lossy().into_owned());

    let spawned_pid: u32 = {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            const CREATE_NEW_CONSOLE: u32 = 0x00000010;
            let pwsh_script = build_pwsh_env_prelude(&sanitized_env, run_cmd);

            let mut proc = match chosen.as_str() {
                "wt" => {
                    let shell_exe = if pwsh_script.is_empty() {
                        String::new()
                    } else {
                        resolve_windows_powershell()
                    };
                    let args = build_windows_terminal_args(&work_dir, &pwsh_script, &shell_exe);
                    let mut c = Command::new("wt.exe");
                    c.args(&args);
                    c.envs(&sanitized_env);
                    c.creation_flags(CREATE_NO_WINDOW);
                    c
                }
                "pwsh" => {
                    let exe =
                        resolve_windows_exe("pwsh.exe").unwrap_or_else(resolve_windows_powershell);
                    let mut c = Command::new(&exe);
                    c.args(build_windows_direct_spawn_args("pwsh", &pwsh_script));
                    c.envs(&sanitized_env);
                    c.current_dir(&work_dir);
                    c.creation_flags(CREATE_NEW_CONSOLE);
                    c
                }
                "powershell" => {
                    let exe = resolve_windows_exe("powershell.exe")
                        .unwrap_or_else(default_windows_powershell_path);
                    let mut c = Command::new(&exe);
                    c.args(build_windows_direct_spawn_args("powershell", &pwsh_script));
                    c.envs(&sanitized_env);
                    c.current_dir(&work_dir);
                    c.creation_flags(CREATE_NEW_CONSOLE);
                    c
                }
                _ => {
                    let exe = resolve_windows_exe("cmd.exe").unwrap_or_else(|| "cmd.exe".into());
                    let mut c = Command::new(&exe);
                    c.args(build_windows_direct_spawn_args("cmd", run_cmd));
                    c.envs(&sanitized_env);
                    c.current_dir(&work_dir);
                    c.creation_flags(CREATE_NEW_CONSOLE);
                    c
                }
            };
            let child = proc.spawn().map_err(|e| format!("启动终端失败: {e}"))?;
            child.id()
        }

        #[cfg(target_os = "macos")]
        {
            let posix_script = build_posix_env_prelude(&sanitized_env, run_cmd);
            let full_shell = if posix_script.is_empty() {
                format!("cd {}", shell_quote(&work_dir))
            } else {
                format!("cd {} && {}", shell_quote(&work_dir), posix_script)
            };
            match chosen.as_str() {
                "iterm2" => {
                    let script = format!(
                        "tell application \"iTerm\" to create window with default profile command \"{}\"",
                        full_shell.replace('\\', "\\\\").replace('"', "\\\"")
                    );
                    let child = Command::new("osascript")
                        .arg("-e")
                        .arg(script)
                        .spawn()
                        .map_err(|e| format!("启动 iTerm2 失败: {e}"))?;
                    child.id()
                }
                "wezterm" => {
                    let mut c = Command::new("open");
                    c.args(["-a", "WezTerm", "--args", "start", "--cwd", &work_dir]);
                    if !posix_script.is_empty() {
                        c.args(["--", "/bin/sh", "-lc", &posix_script]);
                    }
                    c.envs(&sanitized_env);
                    let child = c.spawn().map_err(|e| format!("启动 WezTerm 失败: {e}"))?;
                    child.id()
                }
                "alacritty" => {
                    let mut c = Command::new("open");
                    c.args([
                        "-a",
                        "Alacritty",
                        "--args",
                        "--working-directory",
                        &work_dir,
                    ]);
                    if !posix_script.is_empty() {
                        c.args([
                            "-e",
                            "/bin/sh",
                            "-lc",
                            &format!("{posix_script}; exec $SHELL"),
                        ]);
                    }
                    c.envs(&sanitized_env);
                    let child = c.spawn().map_err(|e| format!("启动 Alacritty 失败: {e}"))?;
                    child.id()
                }
                "kitty" => {
                    let mut c = Command::new("open");
                    c.args(["-a", "kitty", "--args", "--directory", &work_dir]);
                    if !posix_script.is_empty() {
                        c.args(["/bin/sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    c.envs(&sanitized_env);
                    let child = c.spawn().map_err(|e| format!("启动 Kitty 失败: {e}"))?;
                    child.id()
                }
                "warp" => {
                    let launch_cmd = if !posix_script.is_empty() {
                        posix_script.as_str()
                    } else {
                        run_cmd
                    };
                    if !launch_cmd.is_empty() {
                        let launch_dir = default_home_dir()
                            .join(".warp")
                            .join("launch_configurations");
                        let _ = std::fs::create_dir_all(&launch_dir);
                        let yaml_path = launch_dir.join("clawpanel_session.yaml");
                        let yaml = format!(
                            "---\nname: ClawPanel Session\nwindows:\n  - tabs:\n      - layout:\n          cwd: {}\n          commands:\n            - exec: {}\n",
                            serde_json::to_string(&work_dir).unwrap_or_else(|_| format!("\"{work_dir}\"")),
                            serde_json::to_string(launch_cmd).unwrap_or_else(|_| format!("\"{launch_cmd}\"")),
                        );
                        if std::fs::write(&yaml_path, yaml).is_ok() {
                            if let Ok(child) = Command::new("open")
                                .arg("warp://launch/clawpanel_session")
                                .spawn()
                            {
                                child.id()
                            } else {
                                let child = Command::new("open")
                                    .args(["-a", "Warp", &work_dir])
                                    .envs(&sanitized_env)
                                    .spawn()
                                    .map_err(|e| format!("启动 Warp 失败: {e}"))?;
                                child.id()
                            }
                        } else {
                            let child = Command::new("open")
                                .args(["-a", "Warp", &work_dir])
                                .envs(&sanitized_env)
                                .spawn()
                                .map_err(|e| format!("启动 Warp 失败: {e}"))?;
                            child.id()
                        }
                    } else {
                        let child = Command::new("open")
                            .args(["-a", "Warp", &work_dir])
                            .envs(&sanitized_env)
                            .spawn()
                            .map_err(|e| format!("启动 Warp 失败: {e}"))?;
                        child.id()
                    }
                }
                _ => {
                    let script = format!(
                        "tell application \"Terminal\" to do script \"{}\"",
                        full_shell.replace('\\', "\\\\").replace('"', "\\\"")
                    );
                    let child = Command::new("osascript")
                        .arg("-e")
                        .arg(script)
                        .spawn()
                        .map_err(|e| format!("启动 macOS Terminal 失败: {e}"))?;
                    child.id()
                }
            }
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let posix_script = build_posix_env_prelude(&sanitized_env, run_cmd);
            let mut c = match chosen.as_str() {
                "gnome-terminal" => {
                    let mut x = Command::new("gnome-terminal");
                    x.arg("--working-directory").arg(&work_dir);
                    if !posix_script.is_empty() {
                        x.args(["--", "sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
                "konsole" => {
                    let mut x = Command::new("konsole");
                    x.arg("--workdir").arg(&work_dir);
                    if !posix_script.is_empty() {
                        x.args(["-e", "sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
                "wezterm" => {
                    let mut x = Command::new("wezterm");
                    x.args(["start", "--cwd", &work_dir]);
                    if !posix_script.is_empty() {
                        x.args(["--", "sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
                "xfce4-terminal" => {
                    let mut x = Command::new("xfce4-terminal");
                    x.arg(format!("--working-directory={work_dir}"));
                    if !posix_script.is_empty() {
                        x.args(["-x", "sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
                "alacritty" => {
                    let mut x = Command::new("alacritty");
                    x.args(["--working-directory", &work_dir]);
                    if !posix_script.is_empty() {
                        x.args(["-e", "sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
                "kitty" => {
                    let mut x = Command::new("kitty");
                    x.args(["--directory", &work_dir]);
                    if !posix_script.is_empty() {
                        x.args(["sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
                other => {
                    let mut x = Command::new(other);
                    x.current_dir(&work_dir);
                    if !posix_script.is_empty() {
                        x.args(["-e", "sh", "-lc", &format!("{posix_script}; exec $SHELL")]);
                    }
                    x
                }
            };
            c.envs(&sanitized_env);
            let child = c.spawn().map_err(|e| format!("启动 Linux 终端失败: {e}"))?;
            child.id()
        }
    };

    Ok(json!({
        "ok": true,
        "terminal": chosen,
        "cwd": work_dir,
        "command": run_cmd,
        "pid": spawned_pid,
    }))
}

#[cfg(any(not(target_os = "windows"), test))]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::open_db_at;

    #[test]
    fn saves_and_validates_preferred_terminal() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-term-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        std::fs::create_dir_all(&root).unwrap();
        let conn = open_db_at(&root).unwrap();

        let initial = list_terminals(&conn).unwrap();
        let first_id = initial["terminals"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|t| t["id"].as_str())
            .unwrap_or("")
            .to_string();
        if !first_id.is_empty() {
            let saved = save_preferred_terminal(&conn, &first_id).unwrap();
            assert_eq!(saved["ok"], true);
            assert_eq!(saved["preferred"], first_id);
        }
        assert!(save_preferred_terminal(&conn, "nonexistent-terminal-999").is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn builds_wt_args_escapes_trailing_slash_and_prefers_real_pwsh() {
        assert_eq!(escape_wt_arg(r"C:\Users\keh5\"), r"C:\Users\keh5");
        assert_eq!(escape_wt_arg(r"C:\"), r"C:\");
        assert_eq!(escape_wt_arg(r"C:\a;b\"), r"C:\a\;b");

        let picked = select_preferred_windows_exe(&[
            r"C:\Users\keh5\AppData\Local\Microsoft\WindowsApps\pwsh.exe",
            r"C:\Program Files\PowerShell\7\pwsh.exe",
        ]);
        assert_eq!(
            picked.as_deref(),
            Some(r"C:\Program Files\PowerShell\7\pwsh.exe")
        );

        let fallback = select_preferred_windows_exe(&[
            r"C:\Users\keh5\AppData\Local\Microsoft\WindowsApps\pwsh.exe",
        ]);
        assert_eq!(
            fallback.as_deref(),
            Some(r"C:\Users\keh5\AppData\Local\Microsoft\WindowsApps\pwsh.exe")
        );

        let dir_only = build_windows_terminal_args(r"C:\Users\keh5\", "", "");
        assert_eq!(dir_only, vec!["new-tab", "-d", r"C:\Users\keh5"]);

        let with_cmd = build_windows_terminal_args(
            r"C:\Users\keh5\.claude\",
            "claude",
            r"C:\Program Files\PowerShell\7\pwsh.exe",
        );
        assert_eq!(
            with_cmd[..6],
            [
                "new-tab",
                "-d",
                r"C:\Users\keh5\.claude",
                "--",
                r"C:\Program Files\PowerShell\7\pwsh.exe",
                "-NoExit"
            ]
        );
        assert_eq!(with_cmd[6], "-EncodedCommand");
        assert_eq!(with_cmd[7], encode_pwsh_command("claude"));

        // shellExe 含 `;` 时也必须转义；无 wt 回退直传参数绝不能出现 `cmd /C start`
        let wt_semicolon =
            build_windows_terminal_args(r"C:\work", "echo ok", r"C:\tools;bin\pwsh.exe");
        assert_eq!(wt_semicolon[4], r"C:\tools\;bin\pwsh.exe");

        let direct_pwsh = build_windows_direct_spawn_args("pwsh", "claude & dir");
        assert!(!direct_pwsh.iter().any(|a| a.eq_ignore_ascii_case("start")));
        assert_eq!(direct_pwsh[0], "-NoExit");
        assert_eq!(direct_pwsh[1], "-EncodedCommand");

        let direct_cmd = build_windows_direct_spawn_args("cmd", "echo hello");
        assert_eq!(direct_cmd, vec!["/K", "echo hello"]);
    }

    #[test]
    fn sanitizes_terminal_env_and_builds_preludes() {
        let mut raw = BTreeMap::new();
        raw.insert("CLAUDE_CONFIG_DIR".into(), "/tmp/o'neal".into());
        raw.insert("PATH".into(), "/evil".into());
        raw.insert("LD_PRELOAD".into(), "/evil.so".into());
        raw.insert("BAD=KEY".into(), "1".into());
        let safe = sanitize_terminal_env(&raw);
        assert_eq!(safe.len(), 1);
        assert_eq!(
            safe.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some("/tmp/o'neal")
        );

        let pwsh = build_pwsh_env_prelude(&safe, "claude");
        assert_eq!(pwsh, "$env:CLAUDE_CONFIG_DIR = '/tmp/o''neal'; claude");

        let posix = build_posix_env_prelude(&safe, "claude");
        assert_eq!(
            posix,
            "export CLAUDE_CONFIG_DIR='/tmp/o'\\''neal' && claude"
        );
    }
}
