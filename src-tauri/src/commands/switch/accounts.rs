//! Milestone 5：官方多账号中心（Claude / ChatGPT Codex / Gemini CLI / GitHub Copilot / xAI 多槽位快照切换）
//!
//! 安全边界：
//! - 凭证快照仅保存在本地 SQLite WAL 中，前端列表仅返回脱敏摘要，永不回传明文 Token；
//! - 每次切换账号覆盖本机凭据文件前，强制生成 SHA-256 原子快照，支持一键回滚。

use super::db::{
    api_key_mask, delete_official_account_conn, get_official_account_conn,
    list_official_accounts_conn, set_active_official_account_conn, upsert_official_account_conn,
    OfficialAccountRecord,
};
use super::snapshot::{capture_snapshot, write_text_atomic};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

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

pub fn supported_services() -> Value {
    json!([
        { "id": "claude", "name": "Claude Code 官方账号", "hint": "~/.claude/.credentials.json" },
        { "id": "codex", "name": "ChatGPT / Codex 官方账号", "hint": "~/.codex/auth.json" },
        { "id": "gemini", "name": "Google Gemini CLI 账号", "hint": "~/.gemini/oauth_creds.json" },
        { "id": "copilot", "name": "GitHub Copilot CLI 账号", "hint": "~/.copilot/config.json" },
        { "id": "xai", "name": "xAI Grok 官方账号", "hint": "~/.grok/auth.json" }
    ])
}

pub fn service_credential_path(service: &str, home_dir: &Path) -> Result<PathBuf, String> {
    match service {
        "claude" => Ok(home_dir.join(".claude").join(".credentials.json")),
        "codex" => {
            if let Ok(ch) = std::env::var("CODEX_HOME") {
                let t = ch.trim();
                if !t.is_empty() {
                    return Ok(PathBuf::from(t).join("auth.json"));
                }
            }
            Ok(home_dir.join(".codex").join("auth.json"))
        }
        "gemini" => Ok(home_dir.join(".gemini").join("oauth_creds.json")),
        "copilot" => {
            let primary = home_dir.join(".copilot").join("config.json");
            let alt = home_dir
                .join(".config")
                .join("github-copilot")
                .join("hosts.json");
            if primary.is_file() || !alt.is_file() {
                Ok(primary)
            } else {
                Ok(alt)
            }
        }
        "xai" => Ok(home_dir.join(".grok").join("auth.json")),
        other => Err(format!("不支持的官方账号服务类型: {other}")),
    }
}

fn summarize_credential_json(doc: &Value) -> (String, String) {
    let handle = doc
        .get("email")
        .or_else(|| doc.pointer("/tokens/account_id"))
        .or_else(|| doc.pointer("/account/email"))
        .or_else(|| doc.get("user"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let token_raw = doc
        .get("OPENAI_API_KEY")
        .or_else(|| doc.pointer("/tokens/access_token"))
        .or_else(|| doc.pointer("/claudeAiOauth/accessToken"))
        .or_else(|| doc.get("access_token"))
        .or_else(|| doc.get("token"))
        .or_else(|| doc.get("apiKey"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mask = if !token_raw.is_empty() {
        api_key_mask(token_raw)
    } else if doc.is_object() && !doc.as_object().unwrap().is_empty() {
        "已捕获凭证文件".into()
    } else {
        "未配置凭证".into()
    };
    (handle, mask)
}

fn sanitize_account(rec: &OfficialAccountRecord) -> Value {
    let (_, mask) = summarize_credential_json(&rec.snapshot_json);
    json!({
        "id": rec.id,
        "service": rec.service,
        "label": rec.label,
        "handle": rec.handle,
        "credentialPath": rec.credential_path,
        "credentialMask": mask,
        "isActive": rec.is_active,
        "notes": rec.notes,
        "updatedAt": rec.updated_at,
    })
}

pub fn list_accounts_in(
    conn: &Connection,
    home_dir: &Path,
    service: Option<&str>,
) -> Result<Value, String> {
    let rows = list_official_accounts_conn(conn, service)?;
    let accounts: Vec<Value> = rows.iter().map(sanitize_account).collect();
    let mut live_status = serde_json::Map::new();
    for svc in ["claude", "codex", "gemini", "copilot", "xai"] {
        if let Ok(p) = service_credential_path(svc, home_dir) {
            let exists = p.is_file();
            let (handle, mask) = if exists {
                let raw = std::fs::read_to_string(&p).unwrap_or_default();
                let doc: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                summarize_credential_json(&doc)
            } else {
                (String::new(), String::new())
            };
            live_status.insert(
                svc.into(),
                json!({
                    "exists": exists,
                    "path": p.to_string_lossy(),
                    "handle": handle,
                    "mask": mask,
                }),
            );
        }
    }
    Ok(json!({
        "services": supported_services(),
        "accounts": accounts,
        "live": Value::Object(live_status),
    }))
}

pub fn capture_current_account_in(
    conn: &Connection,
    home_dir: &Path,
    service: &str,
    label: &str,
    notes: &str,
) -> Result<Value, String> {
    let cred_path = service_credential_path(service, home_dir)?;
    if !cred_path.is_file() {
        return Err(format!(
            "未检测到 {} 当前登录凭证文件：{}",
            service,
            cred_path.display()
        ));
    }
    let raw = std::fs::read_to_string(&cred_path).map_err(|e| format!("读取凭证文件失败: {e}"))?;
    let doc: Value =
        serde_json::from_str(&raw).map_err(|e| format!("凭证文件不是合法 JSON: {e}"))?;
    let (detected_handle, _) = summarize_credential_json(&doc);
    let clean_label = if label.trim().is_empty() {
        if !detected_handle.is_empty() {
            detected_handle.clone()
        } else {
            format!("{service}-{}", chrono::Utc::now().format("%m%d-%H%M"))
        }
    } else {
        label.trim().to_string()
    };
    let id = format!("acc-{}-{}", service, chrono::Utc::now().timestamp_millis());
    let rec = OfficialAccountRecord {
        id: id.clone(),
        service: service.to_string(),
        label: clean_label,
        handle: detected_handle,
        credential_path: cred_path.to_string_lossy().into_owned(),
        snapshot_json: doc,
        is_active: true,
        notes: notes.trim().to_string(),
        updated_at: String::new(),
    };
    upsert_official_account_conn(conn, &rec)?;
    set_active_official_account_conn(conn, service, &id)?;
    Ok(json!({ "ok": true, "account": sanitize_account(&rec) }))
}

pub fn save_account_in(
    conn: &Connection,
    home_dir: &Path,
    payload: &Value,
) -> Result<Value, String> {
    let service = payload
        .get("service")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let cred_path = service_credential_path(service, home_dir)?;
    let existing = payload
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .and_then(|id| get_official_account_conn(conn, id).ok().flatten());
    let id = existing
        .as_ref()
        .map(|e| e.id.clone())
        .unwrap_or_else(|| format!("acc-{service}-{}", chrono::Utc::now().timestamp_millis()));
    let label = payload
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if label.is_empty() {
        return Err("账号名称不能为空".into());
    }
    let notes = payload
        .get("notes")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let snapshot_json = if let Some(raw_json) = payload
        .get("credentialJson")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        serde_json::from_str::<Value>(raw_json)
            .map_err(|e| format!("粘贴的凭证 JSON 格式无效: {e}"))?
    } else if let Some(tok) = payload
        .get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match service {
            "codex" => json!({ "OPENAI_API_KEY": tok }),
            "xai" => json!({ "apiKey": tok }),
            _ => json!({ "token": tok }),
        }
    } else if let Some(ex) = existing.as_ref() {
        ex.snapshot_json.clone()
    } else {
        return Err("请先捕获当前登录，或填写 Token / 凭证 JSON".into());
    };

    let (detected_handle, _) = summarize_credential_json(&snapshot_json);
    let handle = payload
        .get("handle")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(detected_handle);

    let rec = OfficialAccountRecord {
        id,
        service: service.to_string(),
        label,
        handle,
        credential_path: cred_path.to_string_lossy().into_owned(),
        snapshot_json,
        is_active: existing.as_ref().is_some_and(|e| e.is_active),
        notes,
        updated_at: String::new(),
    };
    upsert_official_account_conn(conn, &rec)?;
    Ok(json!({ "ok": true, "account": sanitize_account(&rec) }))
}

pub fn activate_account_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    id: &str,
) -> Result<Value, String> {
    let rec =
        get_official_account_conn(conn, id)?.ok_or_else(|| format!("未找到官方账号槽位: {id}"))?;
    let target = if rec.credential_path.trim().is_empty() {
        service_credential_path(&rec.service, home_dir)?
    } else {
        PathBuf::from(&rec.credential_path)
    };
    let snap = capture_snapshot(
        conn,
        openclaw_dir,
        &format!("account-{}", rec.service),
        &target,
        &format!("切换官方账号至「{}」前自动快照", rec.label),
    )?;
    let content = format!(
        "{}\n",
        serde_json::to_string_pretty(&rec.snapshot_json).map_err(|e| e.to_string())?
    );
    write_text_atomic(&target, &content, true)?;
    set_active_official_account_conn(conn, &rec.service, &rec.id)?;
    Ok(json!({
        "ok": true,
        "snapshotId": snap.id,
        "targetPath": target.to_string_lossy(),
        "account": sanitize_account(&OfficialAccountRecord { is_active: true, ..rec }),
    }))
}

pub fn delete_account_in(conn: &Connection, id: &str) -> Result<Value, String> {
    let deleted = delete_official_account_conn(conn, id)?;
    Ok(json!({ "deleted": deleted }))
}

pub fn list_accounts(conn: &Connection, service: Option<&str>) -> Result<Value, String> {
    list_accounts_in(conn, &default_home_dir(), service)
}

pub fn capture_current_account(
    conn: &Connection,
    service: &str,
    label: &str,
    notes: &str,
) -> Result<Value, String> {
    capture_current_account_in(conn, &default_home_dir(), service, label, notes)
}

pub fn save_account(conn: &Connection, payload: &Value) -> Result<Value, String> {
    save_account_in(conn, &default_home_dir(), payload)
}

pub fn activate_account(conn: &Connection, id: &str) -> Result<Value, String> {
    activate_account_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        id,
    )
}
