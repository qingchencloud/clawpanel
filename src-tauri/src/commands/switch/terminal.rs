//! Milestone 5：跨平台一键终端启动器（支持 Windows Terminal / PowerShell / CMD / iTerm2 / Warp / WezTerm / Alacritty / Kitty / Linux 终端）

use super::db::{get_meta_json_conn, set_meta_json_conn};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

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

    let preferred = get_meta_json_conn(conn, "preferred_terminal")?
        .and_then(|v| v.as_str().map(str::to_string))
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
        .unwrap_or_else(|| {
            dirs::home_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".into())
        });

    #[cfg(target_os = "windows")]
    {
        let mut proc = match chosen.as_str() {
            "wt" => {
                let mut c = Command::new("wt.exe");
                c.arg("-d").arg(&work_dir);
                if !run_cmd.is_empty() {
                    let shell = if has_command("pwsh.exe") {
                        "pwsh.exe"
                    } else {
                        "powershell.exe"
                    };
                    c.arg(shell).arg("-NoExit").arg("-Command").arg(run_cmd);
                }
                c
            }
            "pwsh" => {
                let mut c = Command::new("cmd.exe");
                c.args(["/C", "start", "PowerShell 7", "pwsh.exe", "-NoExit"]);
                if !run_cmd.is_empty() {
                    c.arg("-Command").arg(run_cmd);
                }
                c.current_dir(&work_dir);
                c
            }
            "powershell" => {
                let mut c = Command::new("cmd.exe");
                c.args(["/C", "start", "PowerShell", "powershell.exe", "-NoExit"]);
                if !run_cmd.is_empty() {
                    c.arg("-Command").arg(run_cmd);
                }
                c.current_dir(&work_dir);
                c
            }
            _ => {
                let mut c = Command::new("cmd.exe");
                if run_cmd.is_empty() {
                    c.args(["/C", "start", "cmd.exe"]);
                } else {
                    c.args(["/C", "start", "cmd.exe", "/K", run_cmd]);
                }
                c.current_dir(&work_dir);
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
            "warp" => {
                Command::new("open")
                    .args(["-a", "Warp", &work_dir])
                    .spawn()
                    .map_err(|e| format!("启动 Warp 失败: {e}"))?;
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
