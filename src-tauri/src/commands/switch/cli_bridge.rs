//! ClawPanel CLI 与 Stdio MCP 一键集成桥接（Rust 桌面端）
//!
//! 与 Node 端 `scripts/switch/cli-bridge.js` 保持完整数据结构与安全默认（`cli_allow_writes = false`）一致。

use super::adapters::find_binary_in;
use super::db::{get_mcp_server_conn, get_meta_json_conn, open_default_db, set_meta_json_conn};
use super::mcp::save_mcp_server_in;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const DEFAULT_CLI_APPS: &[&str] = &["claude-code", "codex", "antigravity"];

fn default_home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(up) = std::env::var("USERPROFILE") {
            let t = up.trim();
            if !t.is_empty() {
                return PathBuf::from(t);
            }
        }
    }
    dirs::home_dir().unwrap_or_default()
}

pub fn resolve_cli_script_path() -> PathBuf {
    if let Ok(cwd) = std::env::current_dir() {
        let cand = cwd.join("scripts").join("clawpanel-cli.mjs");
        if cand.is_file() {
            return cand;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for rel in [
                "scripts/clawpanel-cli.mjs",
                "../scripts/clawpanel-cli.mjs",
                "../../scripts/clawpanel-cli.mjs",
                "../Resources/scripts/clawpanel-cli.mjs",
            ] {
                let p = dir.join(rel);
                if p.is_file() {
                    return p;
                }
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")))
        .join("scripts")
        .join("clawpanel-cli.mjs")
}

pub fn get_cli_integration_status_in(conn: &Connection, home_dir: &Path) -> Result<Value, String> {
    let cli_path = resolve_cli_script_path();
    let cli_str = cli_path.to_string_lossy().into_owned();
    let cli_exists = cli_path.is_file();
    let node_path = find_binary_in("node", home_dir).unwrap_or_default();
    let cli_allow_writes = get_meta_json_conn(conn, "cli_allow_writes")?
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let existing = get_mcp_server_conn(conn, "clawpanel")?;
    let registered_apps: Vec<String> = existing
        .as_ref()
        .map(|s| s.enabled_apps.clone())
        .unwrap_or_default();

    let mcp_snippet = serde_json::to_string_pretty(&json!({
        "mcpServers": {
            "clawpanel": {
                "command": "node",
                "args": [cli_str, "mcp"],
            }
        }
    }))
    .unwrap_or_else(|_| "{}".into());

    Ok(json!({
        "cliPath": cli_str,
        "cliExists": cli_exists,
        "nodeAvailable": !node_path.is_empty(),
        "nodePath": node_path,
        "cliAllowWrites": cli_allow_writes,
        "registeredMcpId": "clawpanel",
        "mcpRegistered": existing.is_some(),
        "registeredApps": registered_apps,
        "supportedApps": ["claude-code", "codex", "gemini-cli", "antigravity", "opencode", "grok-build", "zed"],
        "cliCommandSnippet": format!("node \"{cli_str}\" status --json"),
        "mcpConfigSnippet": mcp_snippet,
    }))
}

pub fn get_cli_integration_status() -> Result<Value, String> {
    let conn = open_default_db()?;
    get_cli_integration_status_in(&conn, &default_home_dir())
}

pub fn install_cli_integration_in(
    conn: &Connection,
    app_ids: Option<Vec<String>>,
    allow_writes: Option<bool>,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    if let Some(aw) = allow_writes {
        set_meta_json_conn(conn, "cli_allow_writes", &json!(aw))?;
    }
    let existing = get_mcp_server_conn(conn, "clawpanel")?;
    let next_apps: Vec<String> = match app_ids {
        Some(list) if !list.is_empty() => list
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        _ => existing
            .map(|e| e.enabled_apps)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_CLI_APPS.iter().map(|s| (*s).to_string()).collect()),
    };

    let cli_str = resolve_cli_script_path().to_string_lossy().into_owned();
    let payload = json!({
        "id": "clawpanel",
        "name": "ClawPanel Control MCP",
        "transport": "stdio",
        "command": "node",
        "args": [cli_str, "mcp"],
        "env": {},
        "enabledApps": next_apps,
        "description": "ClawPanel 本地 CLI 与控制中心只读/授权写入 MCP 服务",
        "tags": ["clawpanel", "mcp"],
    });
    let sync_res = save_mcp_server_in(conn, &payload, true, home_dir, openclaw_dir)?;
    let status = get_cli_integration_status_in(conn, home_dir)?;
    Ok(json!({
        "ok": true,
        "status": status,
        "sync": sync_res.get("sync").cloned().unwrap_or(Value::Null),
        "warnings": sync_res.get("warnings").cloned().unwrap_or_else(|| json!([])),
    }))
}

pub fn install_cli_integration(
    app_ids: Option<Vec<String>>,
    allow_writes: Option<bool>,
) -> Result<Value, String> {
    let conn = open_default_db()?;
    install_cli_integration_in(
        &conn,
        app_ids,
        allow_writes,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::open_db_at;

    #[test]
    fn defaults_cli_writes_false_and_installs_mcp_with_snapshot() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-clibridge-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let home = root.join("home");
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();
        let conn = open_db_at(&openclaw).unwrap();

        let st = get_cli_integration_status_in(&conn, &home).unwrap();
        assert_eq!(st["cliAllowWrites"], false);
        assert_eq!(st["mcpRegistered"], false);

        let inst = install_cli_integration_in(
            &conn,
            Some(vec!["claude-code".into()]),
            Some(true),
            &home,
            &openclaw,
        )
        .unwrap();
        assert_eq!(inst["ok"], true);
        assert_eq!(inst["status"]["cliAllowWrites"], true);
        assert_eq!(inst["status"]["mcpRegistered"], true);
        assert!(home.join(".claude.json").is_file());

        let _ = std::fs::remove_dir_all(&root);
    }
}
