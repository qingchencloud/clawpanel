//! Milestone 5：跨平台一键终端启动器（支持 Windows Terminal / PowerShell / CMD / iTerm2 / Warp / WezTerm / Alacritty / Kitty / Linux 终端）

use super::db::{get_meta_json_conn, set_meta_json_conn};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;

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

pub fn open_terminal(
    conn: &Connection,
    terminal_id: Option<&str>,
    command: Option<&str>,
    cwd: Option<&str>,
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
    let work_dir = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).is_dir())
        .map(str::to_string)
        .unwrap_or_else(|| default_home_dir().to_string_lossy().into_owned());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let encode_pwsh_command = |script: &str| -> String {
            use base64::{engine::general_purpose::STANDARD, Engine as _};
            let mut bytes = Vec::with_capacity(script.len() * 2);
            for unit in script.encode_utf16() {
                bytes.extend_from_slice(&unit.to_le_bytes());
            }
            STANDARD.encode(bytes)
        };
        let escape_wt_arg = |s: &str| -> String { s.replace(';', r"\;") };
        let escape_cmd_arg = |s: &str| -> String {
            let mut out = String::with_capacity(s.len());
            for ch in s.chars() {
                if matches!(ch, '^' | '&' | '|' | '<' | '>') {
                    out.push('^');
                }
                out.push(ch);
            }
            out
        };

        let mut proc = match chosen.as_str() {
            "wt" => {
                let mut c = Command::new("wt.exe");
                c.arg("-d").arg(escape_wt_arg(&work_dir));
                if !run_cmd.is_empty() {
                    let shell = if has_command("pwsh.exe") {
                        "pwsh.exe"
                    } else {
                        "powershell.exe"
                    };
                    c.arg(shell)
                        .arg("-NoExit")
                        .arg("-EncodedCommand")
                        .arg(encode_pwsh_command(run_cmd));
                }
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
            "pwsh" => {
                let mut c = Command::new("cmd.exe");
                c.args(["/C", "start", "", "/D", &work_dir, "pwsh.exe", "-NoExit"]);
                if !run_cmd.is_empty() {
                    c.arg("-EncodedCommand").arg(encode_pwsh_command(run_cmd));
                }
                c.current_dir(&work_dir);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
            "powershell" => {
                let mut c = Command::new("cmd.exe");
                c.args([
                    "/C",
                    "start",
                    "",
                    "/D",
                    &work_dir,
                    "powershell.exe",
                    "-NoExit",
                ]);
                if !run_cmd.is_empty() {
                    c.arg("-EncodedCommand").arg(encode_pwsh_command(run_cmd));
                }
                c.current_dir(&work_dir);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
            _ => {
                let mut c = Command::new("cmd.exe");
                if run_cmd.is_empty() {
                    c.args(["/C", "start", "", "/D", &work_dir, "cmd.exe"]);
                } else {
                    c.args([
                        "/C",
                        "start",
                        "",
                        "/D",
                        &work_dir,
                        "cmd.exe",
                        "/K",
                        &escape_cmd_arg(run_cmd),
                    ]);
                }
                c.current_dir(&work_dir);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
        };
        proc.spawn().map_err(|e| format!("启动终端失败: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        let full_shell = if run_cmd.is_empty() {
            format!("cd {}", shell_quote(&work_dir))
        } else {
            format!("cd {} && {}", shell_quote(&work_dir), run_cmd)
        };
        match chosen.as_str() {
            "iterm2" => {
                let script = format!(
                    "tell application \"iTerm\" to create window with default profile command \"{}\"",
                    full_shell.replace('\\', "\\\\").replace('"', "\\\"")
                );
                Command::new("osascript")
                    .arg("-e")
                    .arg(script)
                    .spawn()
                    .map_err(|e| format!("启动 iTerm2 失败: {e}"))?;
            }
            "wezterm" => {
                let mut c = Command::new("open");
                c.args(["-a", "WezTerm", "--args", "start", "--cwd", &work_dir]);
                if !run_cmd.is_empty() {
                    c.args(["--", "/bin/sh", "-lc", run_cmd]);
                }
                c.spawn().map_err(|e| format!("启动 WezTerm 失败: {e}"))?;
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
                if !run_cmd.is_empty() {
                    c.args(["-e", "/bin/sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                c.spawn().map_err(|e| format!("启动 Alacritty 失败: {e}"))?;
            }
            "kitty" => {
                let mut c = Command::new("open");
                c.args(["-a", "kitty", "--args", "--directory", &work_dir]);
                if !run_cmd.is_empty() {
                    c.args(["/bin/sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                c.spawn().map_err(|e| format!("启动 Kitty 失败: {e}"))?;
            }
            "warp" => {
                if !run_cmd.is_empty() {
                    let launch_dir = default_home_dir()
                        .join(".warp")
                        .join("launch_configurations");
                    let _ = std::fs::create_dir_all(&launch_dir);
                    let yaml_path = launch_dir.join("clawpanel_session.yaml");
                    let yaml = format!(
                        "---\nname: ClawPanel Session\nwindows:\n  - tabs:\n      - layout:\n          cwd: {}\n          commands:\n            - exec: {}\n",
                        serde_json::to_string(&work_dir).unwrap_or_else(|_| format!("\"{work_dir}\"")),
                        serde_json::to_string(run_cmd).unwrap_or_else(|_| format!("\"{run_cmd}\"")),
                    );
                    if std::fs::write(&yaml_path, yaml).is_ok()
                        && Command::new("open")
                            .arg("warp://launch/clawpanel_session")
                            .spawn()
                            .is_ok()
                    {
                        // 已通过 Warp Launch Configuration 启动并执行命令
                    } else {
                        Command::new("open")
                            .args(["-a", "Warp", &work_dir])
                            .spawn()
                            .map_err(|e| format!("启动 Warp 失败: {e}"))?;
                    }
                } else {
                    Command::new("open")
                        .args(["-a", "Warp", &work_dir])
                        .spawn()
                        .map_err(|e| format!("启动 Warp 失败: {e}"))?;
                }
            }
            _ => {
                let script = format!(
                    "tell application \"Terminal\" to do script \"{}\"",
                    full_shell.replace('\\', "\\\\").replace('"', "\\\"")
                );
                Command::new("osascript")
                    .arg("-e")
                    .arg(script)
                    .spawn()
                    .map_err(|e| format!("启动 macOS Terminal 失败: {e}"))?;
            }
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut c = match chosen.as_str() {
            "gnome-terminal" => {
                let mut x = Command::new("gnome-terminal");
                x.arg("--working-directory").arg(&work_dir);
                if !run_cmd.is_empty() {
                    x.args(["--", "sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
            "konsole" => {
                let mut x = Command::new("konsole");
                x.arg("--workdir").arg(&work_dir);
                if !run_cmd.is_empty() {
                    x.args(["-e", "sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
            "wezterm" => {
                let mut x = Command::new("wezterm");
                x.args(["start", "--cwd", &work_dir]);
                if !run_cmd.is_empty() {
                    x.args(["--", "sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
            "xfce4-terminal" => {
                let mut x = Command::new("xfce4-terminal");
                x.arg(format!("--working-directory={work_dir}"));
                if !run_cmd.is_empty() {
                    x.args(["-x", "sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
            "alacritty" => {
                let mut x = Command::new("alacritty");
                x.args(["--working-directory", &work_dir]);
                if !run_cmd.is_empty() {
                    x.args(["-e", "sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
            "kitty" => {
                let mut x = Command::new("kitty");
                x.args(["--directory", &work_dir]);
                if !run_cmd.is_empty() {
                    x.args(["sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
            other => {
                let mut x = Command::new(other);
                x.current_dir(&work_dir);
                if !run_cmd.is_empty() {
                    x.args(["-e", "sh", "-lc", &format!("{run_cmd}; exec $SHELL")]);
                }
                x
            }
        };
        c.spawn().map_err(|e| format!("启动 Linux 终端失败: {e}"))?;
    }

    Ok(json!({
        "ok": true,
        "terminal": chosen,
        "cwd": work_dir,
        "command": run_cmd,
    }))
}

#[cfg(target_os = "macos")]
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
}
