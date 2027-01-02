//! Milestone 5：官方多账号中心（Claude / ChatGPT Codex / Gemini CLI / GitHub Copilot / xAI 多槽位快照切换）
//!
//! 安全边界：
//! - 凭证快照仅保存在本地 SQLite WAL 中，前端列表仅返回脱敏摘要，永不回传明文 Token；
//! - 每次切换账号覆盖本机凭据文件前，强制生成 SHA-256 原子快照，支持一键回滚。

use super::db::{
    api_key_mask, delete_official_account_conn, get_official_account_conn,
    list_official_accounts_conn, set_active_official_account_conn,
    update_official_account_meta_conn, upsert_official_account_conn, OfficialAccountRecord,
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
        { "id": "xai", "name": "xAI Grok 官方账号", "hint": "~/.grok/auth.json" },
        { "id": "qoder", "name": "阿里 Qoder CLI 账号", "hint": "~/.qoder/auth.json" },
        { "id": "zcode", "name": "ZCode CLI 官方账号", "hint": "~/.zcode/auth.json" }
    ])
}

pub fn service_credential_path(service: &str, home_dir: &Path) -> Result<PathBuf, String> {
    match service {
        "claude" => {
            if let Ok(cd) = std::env::var("CLAUDE_CONFIG_DIR") {
                let t = cd.trim();
                if !t.is_empty() {
                    let dir = if t == "~" {
                        home_dir.to_path_buf()
                    } else if let Some(rest) =
                        t.strip_prefix("~/").or_else(|| t.strip_prefix("~\\"))
                    {
                        home_dir.join(rest)
                    } else {
                        PathBuf::from(t)
                    };
                    return Ok(dir.join(".credentials.json"));
                }
            }
            Ok(home_dir.join(".claude").join(".credentials.json"))
        }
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
        "qoder" => {
            let intl = home_dir.join(".qoder").join("auth.json");
            let cn = home_dir.join(".qoder-cn").join("auth.json");
            if intl.is_file() || !cn.is_file() {
                Ok(intl)
            } else {
                Ok(cn)
            }
        }
        "zcode" => Ok(home_dir.join(".zcode").join("auth.json")),
        other => Err(format!("不支持的官方账号服务类型: {other}")),
    }
}

fn read_claude_keychain_macos() -> Option<Value> {
    #[cfg(target_os = "macos")]
    {
        for service_name in ["Claude Code-credentials", "Claude Code"] {
            if let Ok(out) = std::process::Command::new("security")
                .args(["find-generic-password", "-s", service_name, "-w"])
                .output()
            {
                if out.status.success() {
                    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        if val.is_object() {
                            return Some(val);
                        }
                    }
                }
            }
        }
    }
    None
}

fn write_claude_keychain_macos(doc: &Value) -> (bool, Option<String>) {
    #[cfg(target_os = "macos")]
    {
        let Ok(payload) = serde_json::to_string(doc) else {
            return (false, Some("序列化 Claude Keychain 凭据失败".into()));
        };
        let account_name = std::env::var("USER")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "claude".into());
        for service_name in ["Claude Code-credentials", "Claude Code"] {
            let exists = std::process::Command::new("security")
                .args(["find-generic-password", "-s", service_name])
                .output()
                .is_ok_and(|o| o.status.success());
            if !exists {
                continue;
            }
            match std::process::Command::new("security")
                .args([
                    "add-generic-password",
                    "-U",
                    "-s",
                    service_name,
                    "-a",
                    &account_name,
                    "-w",
                    &payload,
                ])
                .output()
            {
                Ok(out) if out.status.success() => return (true, None),
                Ok(out) => {
                    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return (
                        false,
                        Some(format!(
                            "已写入磁盘凭证文件，但同步更新 macOS Keychain ({service_name}) 失败，请确认钥匙串权限或只读限制: {msg}"
                        )),
                    );
                }
                Err(e) => {
                    return (
                        false,
                        Some(format!(
                            "已写入磁盘凭证文件，但无法调用 security 更新 macOS Keychain ({service_name}): {e}"
                        )),
                    );
                }
            }
        }
        (false, None)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = doc;
        (false, None)
    }
}

fn read_live_credential_doc(service: &str, cred_path: &Path) -> Option<Value> {
    if cred_path.is_file() {
        let raw = std::fs::read_to_string(cred_path).ok()?;
        let parsed: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
        if parsed.is_object() {
            return Some(parsed);
        }
    }
    if service == "claude" {
        return read_claude_keychain_macos();
    }
    None
}

fn summarize_credential_json(doc: &Value) -> (String, String) {
    let handle = doc
        .get("email")
        .or_else(|| doc.pointer("/tokens/account_id"))
        .or_else(|| doc.pointer("/account/email"))
        .or_else(|| doc.pointer("/claudeAiOauth/email"))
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
        .or_else(|| doc.get("oauth_token"))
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

pub(crate) fn sanitize_account(rec: &OfficialAccountRecord) -> Value {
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
        "planTier": rec.plan_tier,
        "tags": rec.tags,
        "quota": rec.quota,
        "quotaUpdatedAt": rec.quota_updated_at,
        "pinned": rec.pinned,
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
    for svc in [
        "claude", "codex", "gemini", "copilot", "xai", "qoder", "zcode",
    ] {
        if let Ok(p) = service_credential_path(svc, home_dir) {
            let live_doc = read_live_credential_doc(svc, &p);
            let exists = p.is_file() || live_doc.is_some();
            let (handle, mask) = if let Some(doc) = live_doc {
                summarize_credential_json(&doc)
            } else if exists {
                (String::new(), "已存在（非 JSON）".to_string())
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
    let doc = if cred_path.is_file() {
        let raw =
            std::fs::read_to_string(&cred_path).map_err(|e| format!("读取凭证文件失败: {e}"))?;
        serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("凭证文件不是合法 JSON: {e}"))?
    } else if service == "claude" {
        read_claude_keychain_macos().ok_or_else(|| {
            format!(
                "未检测到 {} 当前登录凭证文件或 macOS Keychain 凭证：{}",
                service,
                cred_path.display()
            )
        })?
    } else {
        return Err(format!(
            "未检测到 {} 当前登录凭证文件：{}",
            service,
            cred_path.display()
        ));
    };

    let (detected_handle, _) = summarize_credential_json(&doc);
    // 按 (service, 非空 handle | 凭证内容相等) 对既有槽位去重覆盖，避免重复捕获堆积相同账号
    let existing_rows = list_official_accounts_conn(conn, Some(service)).unwrap_or_default();
    let matched = existing_rows.into_iter().find(|r| {
        (!detected_handle.is_empty() && r.handle == detected_handle) || r.snapshot_json == doc
    });
    let clean_label = if !label.trim().is_empty() {
        label.trim().to_string()
    } else if let Some(prev) = matched.as_ref().filter(|p| !p.label.trim().is_empty()) {
        prev.label.clone()
    } else if !detected_handle.is_empty() {
        detected_handle.clone()
    } else {
        format!("{service}-{}", chrono::Utc::now().format("%m%d-%H%M"))
    };
    let id = matched.as_ref().map(|m| m.id.clone()).unwrap_or_else(|| {
        format!(
            "acc-{}-{}-{:04x}",
            service,
            chrono::Utc::now().timestamp_millis(),
            rand::random::<u16>()
        )
    });
    let clean_notes = if !notes.trim().is_empty() {
        notes.trim().to_string()
    } else {
        matched
            .as_ref()
            .map(|m| m.notes.clone())
            .unwrap_or_default()
    };
    let matched_ref = matched.as_ref();
    let rec = OfficialAccountRecord {
        id: id.clone(),
        service: service.to_string(),
        label: clean_label,
        handle: detected_handle,
        credential_path: cred_path.to_string_lossy().into_owned(),
        snapshot_json: doc,
        is_active: true,
        notes: clean_notes,
        plan_tier: matched_ref.map(|m| m.plan_tier.clone()).unwrap_or_default(),
        tags: matched_ref.map(|m| m.tags.clone()).unwrap_or_default(),
        quota: matched_ref
            .map(|m| m.quota.clone())
            .unwrap_or_else(|| json!({})),
        quota_updated_at: matched_ref
            .map(|m| m.quota_updated_at.clone())
            .unwrap_or_default(),
        pinned: matched_ref.is_some_and(|m| m.pinned),
        updated_at: String::new(),
    };
    upsert_official_account_conn(conn, &rec)?;
    set_active_official_account_conn(conn, service, &id)?;
    let saved = get_official_account_conn(conn, &id)?.unwrap_or(rec);
    Ok(json!({ "ok": true, "account": sanitize_account(&saved) }))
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
    let id = existing.as_ref().map(|e| e.id.clone()).unwrap_or_else(|| {
        format!(
            "acc-{service}-{}-{:04x}",
            chrono::Utc::now().timestamp_millis(),
            rand::random::<u16>()
        )
    });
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
        let parsed = serde_json::from_str::<Value>(raw_json)
            .map_err(|e| format!("粘贴的凭证 JSON 格式无效: {e}"))?;
        if !parsed.is_object() {
            return Err("粘贴的凭证 JSON 必须是 JSON 对象".into());
        }
        parsed
    } else if let Some(tok) = payload
        .get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match service {
            "codex" => json!({ "OPENAI_API_KEY": tok }),
            "xai" => json!({ "apiKey": tok }),
            "claude" => json!({ "claudeAiOauth": { "accessToken": tok } }),
            "gemini" => json!({ "access_token": tok, "token_type": "Bearer" }),
            "copilot" => json!({ "oauth_token": tok }),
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

    let plan_tier = payload
        .get("planTier")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .or_else(|| existing.as_ref().map(|e| e.plan_tier.clone()))
        .unwrap_or_default();
    let tags = payload
        .get("tags")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .collect()
        })
        .or_else(|| existing.as_ref().map(|e| e.tags.clone()))
        .unwrap_or_default();
    let pinned = payload
        .get("pinned")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| existing.as_ref().is_some_and(|e| e.pinned));

    let rec = OfficialAccountRecord {
        id: id.clone(),
        service: service.to_string(),
        label,
        handle,
        credential_path: cred_path.to_string_lossy().into_owned(),
        snapshot_json,
        is_active: existing.as_ref().is_some_and(|e| e.is_active),
        notes,
        plan_tier,
        tags,
        quota: existing
            .as_ref()
            .map(|e| e.quota.clone())
            .unwrap_or_else(|| json!({})),
        quota_updated_at: existing
            .as_ref()
            .map(|e| e.quota_updated_at.clone())
            .unwrap_or_default(),
        pinned,
        updated_at: String::new(),
    };
    upsert_official_account_conn(conn, &rec)?;
    let saved = get_official_account_conn(conn, &id)?.unwrap_or(rec);
    Ok(json!({ "ok": true, "account": sanitize_account(&saved) }))
}

pub fn activate_account_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    id: &str,
) -> Result<Value, String> {
    let rec =
        get_official_account_conn(conn, id)?.ok_or_else(|| format!("未找到官方账号槽位: {id}"))?;
    let target = service_credential_path(&rec.service, home_dir)?;
    // 切换覆盖磁盘凭据前，将磁盘最新轮换的 OAuth refresh_token 等字段回写至当前激活槽位
    if let Ok(rows) = list_official_accounts_conn(conn, Some(&rec.service)) {
        if let Some(mut active_slot) = rows.into_iter().find(|r| r.is_active && r.id != rec.id) {
            if let Some(live_doc) = read_live_credential_doc(&rec.service, &target) {
                if live_doc.as_object().is_some_and(|o| !o.is_empty())
                    && live_doc != active_slot.snapshot_json
                {
                    let (new_handle, _) = summarize_credential_json(&live_doc);
                    if !new_handle.is_empty() {
                        active_slot.handle = new_handle;
                    }
                    active_slot.credential_path = target.to_string_lossy().into_owned();
                    active_slot.snapshot_json = live_doc;
                    let _ = upsert_official_account_conn(conn, &active_slot);
                }
            }
        }
    }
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
    let (keychain_synced, keychain_warning) = if rec.service == "claude" {
        write_claude_keychain_macos(&rec.snapshot_json)
    } else {
        (false, None)
    };
    set_active_official_account_conn(conn, &rec.service, &rec.id)?;
    let mut out = json!({
        "ok": true,
        "snapshotId": snap.id,
        "targetPath": target.to_string_lossy(),
        "keychainSynced": keychain_synced,
        "account": sanitize_account(&OfficialAccountRecord {
            credential_path: target.to_string_lossy().into_owned(),
            is_active: true,
            ..rec
        }),
    });
    if let Some(warn) = keychain_warning {
        out["keychainWarning"] = json!(warn);
    }
    Ok(out)
}

pub fn update_account_meta_in(conn: &Connection, payload: &Value) -> Result<Value, String> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if id.is_empty() {
        return Err("账号槽位 ID 不能为空".into());
    }
    let label = payload.get("label").and_then(Value::as_str);
    let plan_tier = payload.get("planTier").and_then(Value::as_str);
    let tags: Option<Vec<String>> = payload.get("tags").and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(|v| {
                v.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .collect()
    });
    let pinned = payload.get("pinned").and_then(Value::as_bool);
    let notes = payload.get("notes").and_then(Value::as_str);
    let updated = update_official_account_meta_conn(
        conn,
        id,
        label,
        plan_tier,
        tags.as_deref(),
        pinned,
        notes,
    )?
    .ok_or_else(|| format!("未找到官方账号槽位: {id}"))?;
    Ok(json!({ "ok": true, "account": sanitize_account(&updated) }))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::open_db_at;

    #[test]
    fn syncs_back_active_refresh_token_dedups_and_uses_correct_token_schemas() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-acc-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw = home.join(".openclaw");
        let codex_dir = home.join(".codex");
        std::fs::create_dir_all(&openclaw).unwrap();
        std::fs::create_dir_all(&codex_dir).unwrap();
        let conn = open_db_at(&openclaw).unwrap();
        let auth_path = codex_dir.join("auth.json");
        std::fs::write(
            &auth_path,
            r#"{"tokens":{"access_token":"acc-1","refresh_token":"rt-v1","account_id":"user@a.com"}}"#,
        )
        .unwrap();

        let cap1 = capture_current_account_in(&conn, &home, "codex", "Slot A", "").unwrap();
        let id_a = cap1["account"]["id"].as_str().unwrap().to_string();
        // 再次捕获相同账号应去重更新而非新建槽位
        let cap2 = capture_current_account_in(&conn, &home, "codex", "", "").unwrap();
        assert_eq!(cap2["account"]["id"], id_a);
        assert_eq!(
            list_official_accounts_conn(&conn, Some("codex"))
                .unwrap()
                .len(),
            1
        );

        // 模拟 CLI 在磁盘轮换了 refresh_token
        std::fs::write(
            &auth_path,
            r#"{"tokens":{"access_token":"acc-2","refresh_token":"rt-rotated","account_id":"user@a.com"}}"#,
        )
        .unwrap();

        let slot_b = save_account_in(
            &conn,
            &home,
            &json!({"service":"codex","label":"Slot B","token":"sk-b"}),
        )
        .unwrap();
        let id_b = slot_b["account"]["id"].as_str().unwrap().to_string();
        activate_account_in(&conn, &home, &openclaw, &id_b).unwrap();

        // Slot A 必须已同步写回最新轮换的 rt-rotated
        let rec_a = get_official_account_conn(&conn, &id_a).unwrap().unwrap();
        assert_eq!(rec_a.snapshot_json["tokens"]["refresh_token"], "rt-rotated");

        // 验证手动 Token schema（claude / gemini / copilot）
        let cc = save_account_in(
            &conn,
            &home,
            &json!({"service":"claude","label":"Claude","token":"sk-claude"}),
        )
        .unwrap();
        let cc_rec = get_official_account_conn(&conn, cc["account"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            cc_rec.snapshot_json["claudeAiOauth"]["accessToken"],
            "sk-claude"
        );

        let gm = save_account_in(
            &conn,
            &home,
            &json!({"service":"gemini","label":"Gemini","token":"ya29.gem"}),
        )
        .unwrap();
        let gm_rec = get_official_account_conn(&conn, gm["account"]["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(gm_rec.snapshot_json["access_token"], "ya29.gem");
        assert_eq!(gm_rec.snapshot_json["token_type"], "Bearer");

        // 非对象 credentialJson 拒绝 & 非 JSON live.mask 对等 Node
        assert!(save_account_in(
            &conn,
            &home,
            &json!({"service":"codex","label":"Arr","credentialJson":"[1,2,3]"})
        )
        .is_err());
        std::fs::write(&auth_path, "not-valid-json").unwrap();
        let listed = list_accounts_in(&conn, &home, Some("codex")).unwrap();
        assert_eq!(listed["live"]["codex"]["mask"], "已存在（非 JSON）");

        let _ = std::fs::remove_dir_all(&home);
    }
}
