//! AES-256-GCM 加密备份包与 WebDAV 双向云同步（Rust 桌面端）
//!
//! 加密格式与 Node 端 `scripts/switch/sync.js` 100% 字节级互通：
//! - KDF: PBKDF2-HMAC-SHA256 (100,000 iterations, 16-byte salt)
//! - Cipher: AES-256-GCM (12-byte nonce, ciphertext || 16-byte tag)
//! - 未填口令且未显式允许明文导出时，自动剥离所有 API Key，避免凭据裸奔。

use super::db::{
    api_key_mask, get_meta_json_conn, is_keep_sentinel, list_app_bindings_conn,
    list_app_preferences_conn, list_mcp_servers_conn, list_model_pricing_conn,
    list_prompt_presets_conn, list_providers_private_conn, normalize_provider_input,
    set_meta_json_conn, switch_dir_in, upsert_app_binding_conn, upsert_app_preference_conn,
    upsert_mcp_server_conn, upsert_model_pricing_conn, upsert_prompt_preset_conn,
    upsert_provider_conn, AppBindingRecord, AppPreferenceRecord, McpServerRecord,
    PromptPresetRecord,
};
use base64::Engine;
use rand::RngCore;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::pbkdf2;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::num::NonZeroU32;
use std::path::Path;

const BUNDLE_FORMAT: &str = "clawpanel-switch-bundle-v1";
const PBKDF2_ITERS: u32 = 100_000;
const WEBDAV_META_KEY: &str = "webdav_sync_config";

fn derive_key(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(PBKDF2_ITERS).unwrap(),
        salt,
        passphrase.as_bytes(),
        &mut key,
    );
    key
}

pub fn encrypt_json_payload(plain_json: &str, passphrase: &str) -> Result<Value, String> {
    let mut salt = [0u8; 16];
    let mut iv = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    rand::rngs::OsRng.fill_bytes(&mut iv);

    let key_bytes = derive_key(passphrase, &salt);
    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| "初始化 AES 密钥失败")?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(iv);
    let mut buf = plain_json.as_bytes().to_vec();
    key.seal_in_place_append_tag(nonce, Aad::empty(), &mut buf)
        .map_err(|_| "AES-256-GCM 加密失败")?;

    let b64 = base64::engine::general_purpose::STANDARD;
    Ok(json!({
        "format": BUNDLE_FORMAT,
        "encrypted": true,
        "kdf": "pbkdf2-sha256",
        "iterations": PBKDF2_ITERS,
        "cipher": "aes-256-gcm",
        "saltB64": b64.encode(salt),
        "ivB64": b64.encode(iv),
        "ciphertextB64": b64.encode(buf),
        "exportedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    }))
}

pub fn decrypt_json_payload(envelope: &Value, passphrase: &str) -> Result<Value, String> {
    if passphrase.is_empty() {
        return Err("该备份包已加密，请输入解密口令".into());
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64
        .decode(envelope["saltB64"].as_str().unwrap_or(""))
        .map_err(|_| "备份包 salt 格式无效")?;
    let iv_vec = b64
        .decode(envelope["ivB64"].as_str().unwrap_or(""))
        .map_err(|_| "备份包 IV 格式无效")?;
    let iv: [u8; 12] = iv_vec
        .try_into()
        .map_err(|_| "备份包 IV 长度无效".to_string())?;
    let mut buf = b64
        .decode(envelope["ciphertextB64"].as_str().unwrap_or(""))
        .map_err(|_| "备份包密文格式无效")?;

    let key_bytes = derive_key(passphrase, &salt);
    let unbound = UnboundKey::new(&AES_256_GCM, &key_bytes).map_err(|_| "初始化 AES 密钥失败")?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(iv);
    let plain = key
        .open_in_place(nonce, Aad::empty(), &mut buf)
        .map_err(|_| "解密失败：口令错误或备份文件已损坏")?;
    serde_json::from_slice::<Value>(plain).map_err(|e| format!("解析解密后的 JSON 失败: {e}"))
}

pub fn export_bundle_in(
    conn: &Connection,
    passphrase: &str,
    include_secrets: bool,
) -> Result<Value, String> {
    let keep_secrets = !passphrase.is_empty() || include_secrets;
    let providers: Vec<Value> = list_providers_private_conn(conn)?
        .into_iter()
        .map(|mut p| {
            if !keep_secrets {
                p.api_key.clear();
            }
            serde_json::to_value(p).unwrap_or_default()
        })
        .collect();
    let payload = json!({
        "providers": providers,
        "appBindings": list_app_bindings_conn(conn)?,
        "appPreferences": list_app_preferences_conn(conn)?,
        "mcpServers": list_mcp_servers_conn(conn)?,
        "promptPresets": list_prompt_presets_conn(conn)?,
        "modelPricing": list_model_pricing_conn(conn)?,
        "rectifier": get_meta_json_conn(conn, "router_rectifier")?.unwrap_or_else(|| json!({})),
        "pricingPrefs": get_meta_json_conn(conn, "pricing_prefs")?.unwrap_or_else(|| json!({})),
    });

    if !passphrase.is_empty() {
        let plain = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        encrypt_json_payload(&plain, passphrase)
    } else {
        Ok(json!({
            "format": BUNDLE_FORMAT,
            "encrypted": false,
            "includeSecrets": include_secrets,
            "exportedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "data": payload,
        }))
    }
}

pub fn import_bundle_in(
    conn: &Connection,
    openclaw_dir: &Path,
    bundle_text: &str,
    passphrase: &str,
) -> Result<Value, String> {
    let envelope: Value = serde_json::from_str(bundle_text.trim())
        .map_err(|e| format!("备份包不是有效 JSON: {e}"))?;
    if envelope.get("format").and_then(Value::as_str) != Some(BUNDLE_FORMAT) {
        return Err("不支持的备份包格式版本".into());
    }

    // 导入前自动保存一份本地安全备份，防误覆盖
    let backup_dir = switch_dir_in(openclaw_dir).join("backups");
    let _ = std::fs::create_dir_all(&backup_dir);
    if let Ok(pre) = export_bundle_in(conn, "", false) {
        let ts = chrono::Utc::now().format("%Y%m%d-%H%M%S");
        let _ = std::fs::write(
            backup_dir.join(format!("pre-import-{ts}.json")),
            serde_json::to_string_pretty(&pre).unwrap_or_default(),
        );
    }

    let data = if envelope.get("encrypted").and_then(Value::as_bool) == Some(true) {
        decrypt_json_payload(&envelope, passphrase)?
    } else {
        envelope
            .get("data")
            .cloned()
            .ok_or_else(|| "备份包缺少 data 字段".to_string())?
    };

    let mut counts = json!({
        "providers": 0,
        "bindings": 0,
        "preferences": 0,
        "mcpServers": 0,
        "promptPresets": 0,
        "modelPricing": 0,
    });

    if let Some(arr) = data.get("providers").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            let existing = item.get("id").and_then(Value::as_str).and_then(|id| {
                super::db::get_provider_private_conn(conn, id)
                    .ok()
                    .flatten()
            });
            if let Ok(rec) =
                normalize_provider_input(item, existing.as_ref(), (idx as i64 + 1) * 10)
            {
                upsert_provider_conn(conn, &rec)?;
                n += 1;
            }
        }
        counts["providers"] = json!(n);
    }
    if let Some(arr) = data.get("appBindings").and_then(Value::as_array) {
        let mut n = 0usize;
        for item in arr {
            if let Ok(rec) = serde_json::from_value::<AppBindingRecord>(item.clone()) {
                if !rec.app_id.trim().is_empty() {
                    upsert_app_binding_conn(conn, &rec)?;
                    n += 1;
                }
            }
        }
        counts["bindings"] = json!(n);
    }
    if let Some(arr) = data.get("appPreferences").and_then(Value::as_array) {
        let mut n = 0usize;
        for item in arr {
            if let Ok(rec) = serde_json::from_value::<AppPreferenceRecord>(item.clone()) {
                if !rec.app_id.trim().is_empty() {
                    upsert_app_preference_conn(conn, &rec)?;
                    n += 1;
                }
            }
        }
        counts["preferences"] = json!(n);
    }
    if let Some(arr) = data.get("mcpServers").and_then(Value::as_array) {
        let mut n = 0usize;
        for item in arr {
            if let Ok(rec) = serde_json::from_value::<McpServerRecord>(item.clone()) {
                if !rec.id.trim().is_empty() {
                    upsert_mcp_server_conn(conn, &rec)?;
                    n += 1;
                }
            }
        }
        counts["mcpServers"] = json!(n);
    }
    if let Some(arr) = data.get("promptPresets").and_then(Value::as_array) {
        let mut n = 0usize;
        for item in arr {
            if let Ok(rec) = serde_json::from_value::<PromptPresetRecord>(item.clone()) {
                if !rec.id.trim().is_empty() {
                    upsert_prompt_preset_conn(conn, &rec)?;
                    n += 1;
                }
            }
        }
        counts["promptPresets"] = json!(n);
    }
    if let Some(arr) = data.get("modelPricing").and_then(Value::as_array) {
        let mut n = 0usize;
        for item in arr {
            if let Some(pat) = item.get("modelPattern").and_then(Value::as_str) {
                let _ = upsert_model_pricing_conn(
                    conn,
                    pat,
                    item["inputPerMtok"].as_f64().unwrap_or(1.0),
                    item["outputPerMtok"].as_f64().unwrap_or(3.0),
                    item["cacheReadPerMtok"].as_f64().unwrap_or(0.1),
                    item["cacheWritePerMtok"].as_f64().unwrap_or(1.0),
                );
                n += 1;
            }
        }
        counts["modelPricing"] = json!(n);
    }
    if let Some(r) = data
        .get("rectifier")
        .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
    {
        set_meta_json_conn(conn, "router_rectifier", r)?;
    }
    if let Some(p) = data
        .get("pricingPrefs")
        .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
    {
        set_meta_json_conn(conn, "pricing_prefs", p)?;
    }

    Ok(json!({ "ok": true, "imported": counts }))
}

pub fn get_webdav_config_public(conn: &Connection) -> Result<Value, String> {
    let raw = get_meta_json_conn(conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
    let pw = raw.get("password").and_then(Value::as_str).unwrap_or("");
    let pass = raw
        .get("encryptPassphrase")
        .and_then(Value::as_str)
        .unwrap_or("");
    Ok(json!({
        "url": raw.get("url").and_then(Value::as_str).unwrap_or(""),
        "username": raw.get("username").and_then(Value::as_str).unwrap_or(""),
        "passwordSaved": !pw.is_empty(),
        "passwordMask": api_key_mask(pw),
        "remotePath": raw.get("remotePath").and_then(Value::as_str).unwrap_or("clawpanel-switch-bundle.json"),
        "encryptPassphraseSaved": !pass.is_empty(),
        "lastSyncAt": raw.get("lastSyncAt").and_then(Value::as_str).unwrap_or(""),
    }))
}

pub fn save_webdav_config(conn: &Connection, input: &Value) -> Result<Value, String> {
    let prev = get_meta_json_conn(conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
    let url = input
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('/')
        .to_string();
    if !url.is_empty() && !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("WebDAV 地址必须以 http:// 或 https:// 开头".into());
    }
    let username = input
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let in_pw = input.get("password").and_then(Value::as_str).unwrap_or("");
    let password = if is_keep_sentinel(in_pw) {
        prev.get("password")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        in_pw.to_string()
    };
    let in_enc = input
        .get("encryptPassphrase")
        .and_then(Value::as_str)
        .unwrap_or("");
    let encrypt_passphrase = if is_keep_sentinel(in_enc) {
        prev.get("encryptPassphrase")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        in_enc.to_string()
    };
    let remote_path = input
        .get("remotePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("clawpanel-switch-bundle.json")
        .trim_start_matches('/')
        .to_string();

    set_meta_json_conn(
        conn,
        WEBDAV_META_KEY,
        &json!({
            "url": url,
            "username": username,
            "password": password,
            "remotePath": remote_path,
            "encryptPassphrase": encrypt_passphrase,
            "lastSyncAt": prev.get("lastSyncAt").and_then(Value::as_str).unwrap_or(""),
        }),
    )?;
    get_webdav_config_public(conn)
}

fn webdav_target_url(cfg: &Value) -> Result<(String, String, String, String), String> {
    let base = cfg
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('/');
    if base.is_empty() {
        return Err("请先配置 WebDAV 服务器地址".into());
    }
    let remote = cfg
        .get("remotePath")
        .and_then(Value::as_str)
        .unwrap_or("clawpanel-switch-bundle.json")
        .trim_start_matches('/');
    let full = format!("{base}/{remote}");
    let user = cfg
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let pass = cfg
        .get("password")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let enc = cfg
        .get("encryptPassphrase")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Ok((full, user, pass, enc))
}

pub async fn webdav_push() -> Result<Value, String> {
    let (full_url, user, pass, body_str) = {
        let conn = super::db::open_default_db()?;
        let cfg = get_meta_json_conn(&conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
        let (full, u, p, enc) = webdav_target_url(&cfg)?;
        let bundle = export_bundle_in(&conn, &enc, false)?;
        let body = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
        (full, u, p, body)
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client
        .put(&full_url)
        .header("Content-Type", "application/json; charset=utf-8")
        .body(body_str);
    if !user.is_empty() || !pass.is_empty() {
        req = req.basic_auth(user, Some(pass));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("WebDAV 推送连接失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("WebDAV 推送失败 (HTTP {})", resp.status()));
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    if let Ok(conn) = super::db::open_default_db() {
        if let Ok(Some(mut cfg)) = get_meta_json_conn(&conn, WEBDAV_META_KEY) {
            cfg["lastSyncAt"] = json!(now);
            let _ = set_meta_json_conn(&conn, WEBDAV_META_KEY, &cfg);
        }
    }
    Ok(json!({ "ok": true, "url": full_url, "syncedAt": now }))
}

pub async fn webdav_pull() -> Result<Value, String> {
    let (full_url, user, pass, enc) = {
        let conn = super::db::open_default_db()?;
        let cfg = get_meta_json_conn(&conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
        webdav_target_url(&cfg)?
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client.get(&full_url);
    if !user.is_empty() || !pass.is_empty() {
        req = req.basic_auth(user, Some(pass));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("WebDAV 拉取连接失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("WebDAV 拉取失败 (HTTP {})", resp.status()));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取远端备份失败: {e}"))?;
    let conn = super::db::open_default_db()?;
    let res = import_bundle_in(&conn, &crate::commands::openclaw_dir(), &text, &enc)?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    if let Ok(Some(mut cfg)) = get_meta_json_conn(&conn, WEBDAV_META_KEY) {
        cfg["lastSyncAt"] = json!(now);
        let _ = set_meta_json_conn(&conn, WEBDAV_META_KEY, &cfg);
    }
    Ok(json!({ "ok": true, "syncedAt": now, "imported": res["imported"] }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_gcm_encrypted_bundle_roundtrip_and_wrong_passphrase_rejection() {
        let env = encrypt_json_payload("{\"hello\":\"clawpanel\"}", "s3cr3t-pass").unwrap();
        assert_eq!(env["encrypted"], true);
        let dec = decrypt_json_payload(&env, "s3cr3t-pass").unwrap();
        assert_eq!(dec["hello"], "clawpanel");
        assert!(decrypt_json_payload(&env, "wrong-pass").is_err());
    }
}
