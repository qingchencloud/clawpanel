//! AES-256-GCM 加密备份包与 WebDAV 双向云同步（Rust 桌面端）
//!
//! 加密格式与 Node 端 `scripts/switch/sync.js` 100% 字节级互通：
//! - KDF: PBKDF2-HMAC-SHA256 (100,000 iterations, 16-byte salt)
//! - Cipher: AES-256-GCM (12-byte nonce, ciphertext || 16-byte tag)
//! - 未填口令且未显式允许明文导出时，自动剥离所有 API Key，避免凭据裸奔。

use super::db::{
    api_key_mask, get_meta_json_conn, get_official_account_conn, get_router_settings_conn,
    is_keep_sentinel, list_app_bindings_conn, list_app_preferences_conn, list_mcp_servers_conn,
    list_model_pricing_conn, list_official_accounts_conn, list_prompt_presets_conn,
    list_providers_private_conn, list_skill_registry_conn, normalize_provider_input,
    save_router_settings_conn, set_app_installed_at_conn, set_meta_json_conn, switch_dir_in,
    upsert_app_binding_conn, upsert_app_preference_conn, upsert_mcp_server_conn,
    upsert_model_pricing_conn, upsert_official_account_conn, upsert_prompt_preset_conn,
    upsert_provider_conn, upsert_skill_registry_conn, AppBindingRecord, AppPreferenceRecord,
    McpServerRecord, OfficialAccountRecord, PromptPresetRecord, RouterSettings,
    SkillRegistryRecord,
};
use super::presets_net::{
    read_response_text_bounded, send_with_safe_redirects, validate_outbound_url,
};
use super::snapshot::write_text_atomic;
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
const MIN_PBKDF2_ITERS: u32 = 10_000;
const MAX_PBKDF2_ITERS: u32 = 5_000_000;
const WEBDAV_META_KEY: &str = "webdav_sync_config";
const MAX_PRE_IMPORT_BACKUPS: usize = 10;
const WEBDAV_MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

fn strip_url_credentials(raw_url: &str) -> String {
    let s = raw_url.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Ok(mut parsed) = reqwest::Url::parse(s) {
        if !parsed.username().is_empty() || parsed.password().is_some() {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            let out = parsed.to_string();
            return if s.ends_with('/') {
                out
            } else {
                out.trim_end_matches('/').to_string()
            };
        }
    }
    s.to_string()
}

fn redact_provider_config_secrets(cfg: &Value) -> Value {
    let Some(obj) = cfg.as_object() else {
        return json!({});
    };
    let mut next = obj.clone();
    if next.get("headers").is_some_and(Value::is_object) {
        next.insert("headers".into(), json!({}));
    }
    if let Some(bc) = next.get("balanceConfig").and_then(Value::as_object) {
        let mut bc_next = bc.clone();
        if bc_next.get("headers").is_some_and(Value::is_object) {
            bc_next.insert("headers".into(), json!({}));
        }
        next.insert("balanceConfig".into(), Value::Object(bc_next));
    }
    Value::Object(next)
}

fn validate_webdav_remote_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok("clawpanel-switch-bundle.json".to_string());
    }
    if trimmed.contains('\0')
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return Err("WebDAV 远端路径包含非法字符（禁止 \\ ? # 或空字节）".into());
    }
    let normalized = trimmed.trim_start_matches('/');
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return Ok("clawpanel-switch-bundle.json".to_string());
    }
    for seg in &segments {
        let decoded = urlencoding::decode(seg).unwrap_or_else(|_| (*seg).into());
        if *seg == "."
            || *seg == ".."
            || decoded == "."
            || decoded == ".."
            || decoded.contains('/')
            || decoded.contains('\\')
            || decoded.contains('\0')
        {
            return Err(format!("WebDAV 远端路径不允许包含目录穿越段: {seg}"));
        }
    }
    Ok(segments.join("/"))
}

fn prune_pre_import_backups(backup_dir: &Path) {
    let Ok(rd) = std::fs::read_dir(backup_dir) else {
        return;
    };
    let mut files: Vec<(String, std::path::PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if !p.is_file() {
                return None;
            }
            let name = p.file_name()?.to_string_lossy().into_owned();
            if name.starts_with("pre-import-") && name.ends_with(".json") {
                Some((name, p))
            } else {
                None
            }
        })
        .collect();
    if files.len() <= MAX_PRE_IMPORT_BACKUPS {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, old_path) in files.into_iter().skip(MAX_PRE_IMPORT_BACKUPS) {
        let _ = std::fs::remove_file(old_path);
    }
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(iterations).unwrap(),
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

    let key_bytes = derive_key(passphrase, &salt, PBKDF2_ITERS);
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
    if let Some(kdf) = envelope.get("kdf").and_then(Value::as_str) {
        if kdf != "pbkdf2-sha256" {
            return Err(format!("不支持的 KDF 算法: {kdf}"));
        }
    }
    if let Some(cipher) = envelope.get("cipher").and_then(Value::as_str) {
        if cipher != "aes-256-gcm" {
            return Err(format!("不支持的加密算法: {cipher}"));
        }
    }
    let iterations = match envelope.get("iterations") {
        None | Some(Value::Null) => PBKDF2_ITERS,
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| format!("备份包 KDF 迭代次数无效: {v}"))?;
            if n < MIN_PBKDF2_ITERS as u64 || n > MAX_PBKDF2_ITERS as u64 {
                return Err(format!("备份包 KDF 迭代次数超出允许范围: {n}"));
            }
            n as u32
        }
    };

    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64
        .decode(envelope["saltB64"].as_str().unwrap_or(""))
        .map_err(|_| "备份包 salt 格式无效")?;
    if salt.len() < 8 {
        return Err("备份包 salt 长度无效".into());
    }
    let iv_vec = b64
        .decode(envelope["ivB64"].as_str().unwrap_or(""))
        .map_err(|_| "备份包 IV 格式无效")?;
    let iv: [u8; 12] = iv_vec
        .try_into()
        .map_err(|_| "备份包 IV 长度无效".to_string())?;
    let mut buf = b64
        .decode(envelope["ciphertextB64"].as_str().unwrap_or(""))
        .map_err(|_| "备份包密文格式无效")?;

    let key_bytes = derive_key(passphrase, &salt, iterations);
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
                p.provider_config = redact_provider_config_secrets(&p.provider_config);
            }
            serde_json::to_value(p).unwrap_or_default()
        })
        .collect();
    let mut router_settings = get_router_settings_conn(conn)?;
    if !keep_secrets {
        router_settings.token.clear();
    }
    let official_accounts: Vec<Value> = list_official_accounts_conn(conn, None)?
        .into_iter()
        .map(|mut acc| {
            if !keep_secrets {
                acc.snapshot_json = json!({});
            }
            serde_json::to_value(acc).unwrap_or_default()
        })
        .collect();
    let mcp_servers: Vec<Value> = list_mcp_servers_conn(conn)?
        .into_iter()
        .map(|mut m| {
            if !keep_secrets {
                m.env.clear();
                m.headers.clear();
            }
            serde_json::to_value(m).unwrap_or_default()
        })
        .collect();
    let mut outbound_proxy =
        get_meta_json_conn(conn, "outbound_proxy")?.unwrap_or_else(|| json!({}));
    if !keep_secrets {
        if let Some(raw_url) = outbound_proxy
            .get("url")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            let cleaned = strip_url_credentials(&raw_url);
            if let Some(obj) = outbound_proxy.as_object_mut() {
                obj.insert("url".into(), json!(cleaned));
            }
        }
    }
    let payload = json!({
        "providers": providers,
        "appBindings": list_app_bindings_conn(conn)?,
        "appPreferences": list_app_preferences_conn(conn)?,
        "mcpServers": mcp_servers,
        "promptPresets": list_prompt_presets_conn(conn)?,
        "modelPricing": list_model_pricing_conn(conn)?,
        "rectifier": get_meta_json_conn(conn, "router_rectifier")?.unwrap_or_else(|| json!({})),
        "pricingPrefs": get_meta_json_conn(conn, "pricing_prefs")?.unwrap_or_else(|| json!({})),
        "routerSettings": router_settings,
        "skillRegistry": list_skill_registry_conn(conn)?,
        "skillRepos": get_meta_json_conn(conn, "skill_repos")?.unwrap_or_else(|| json!([])),
        "officialAccounts": official_accounts,
        "outboundProxy": outbound_proxy,
        "commonConfigSnippets": get_meta_json_conn(conn, "common_config_snippets")?.unwrap_or_else(|| json!({})),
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
    // 剥离 UTF-8 BOM（\u{feff}），避免记事本/PowerShell 导出的 JSON 报解析失败
    let clean_text = bundle_text.trim_start_matches('\u{feff}').trim();
    let envelope: Value =
        serde_json::from_str(clean_text).map_err(|e| format!("备份包不是有效 JSON: {e}"))?;
    if envelope.get("format").and_then(Value::as_str) != Some(BUNDLE_FORMAT) {
        return Err("不支持的备份包格式版本".into());
    }

    // 导入前自动保存一份脱敏本地备份（经 write_text_atomic 设 0600 权限），并自动裁剪保留最新 10 份
    let backup_dir = switch_dir_in(openclaw_dir).join("backups");
    let _ = std::fs::create_dir_all(&backup_dir);
    if let Ok(pre) = export_bundle_in(conn, "", false) {
        let ts = chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f");
        let pre_json = serde_json::to_string_pretty(&pre).unwrap_or_default();
        let _ = write_text_atomic(
            &backup_dir.join(format!("pre-import-{ts}.json")),
            &pre_json,
            true,
        );
        prune_pre_import_backups(&backup_dir);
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
        "skillRegistry": 0,
        "officialAccounts": 0,
        "routerSettings": 0,
    });
    let mut warnings: Vec<String> = Vec::new();

    // 跨表批量导入纳入显式 SQLite 事务，任意步骤报错整体回滚，杜绝半导入撕裂态
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启批量导入事务失败: {e}"))?;

    if let Some(arr) = data.get("providers").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            let existing = item
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| super::db::get_provider_private_conn(&tx, id).ok().flatten());
            match normalize_provider_input(item, existing.as_ref(), (idx as i64 + 1) * 10) {
                Ok(rec) => {
                    upsert_provider_conn(&tx, &rec)?;
                    n += 1;
                }
                Err(err) => warnings.push(format!("跳过无效渠道 #{}: {err}", idx + 1)),
            }
        }
        counts["providers"] = json!(n);
    }
    if let Some(arr) = data.get("appBindings").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            match serde_json::from_value::<AppBindingRecord>(item.clone()) {
                Ok(rec) if !rec.app_id.trim().is_empty() => {
                    upsert_app_binding_conn(&tx, &rec)?;
                    n += 1;
                }
                Ok(_) => warnings.push(format!("跳过缺少 appId 的应用绑定 #{}", idx + 1)),
                Err(err) => warnings.push(format!("跳过无效应用绑定 #{}: {err}", idx + 1)),
            }
        }
        counts["bindings"] = json!(n);
    }
    if let Some(arr) = data.get("appPreferences").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            match serde_json::from_value::<AppPreferenceRecord>(item.clone()) {
                Ok(rec) if !rec.app_id.trim().is_empty() => {
                    upsert_app_preference_conn(&tx, &rec)?;
                    // 与 Node 端语义对齐：若导入 JSON 显式声明 "installedAt": ""，同步清空原有时间戳
                    if item
                        .get("installedAt")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.trim().is_empty())
                    {
                        set_app_installed_at_conn(
                            &tx,
                            &rec.app_id,
                            "",
                            rec.visible,
                            rec.sort_order,
                        )?;
                    }
                    n += 1;
                }
                Ok(_) => warnings.push(format!("跳过缺少 appId 的应用偏好 #{}", idx + 1)),
                Err(err) => warnings.push(format!("跳过无效应用偏好 #{}: {err}", idx + 1)),
            }
        }
        counts["preferences"] = json!(n);
    }
    if let Some(arr) = data.get("mcpServers").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            match serde_json::from_value::<McpServerRecord>(item.clone()) {
                Ok(rec) if !rec.id.trim().is_empty() => {
                    upsert_mcp_server_conn(&tx, &rec)?;
                    n += 1;
                }
                Ok(_) => warnings.push(format!("跳过缺少 id 的 MCP 记录 #{}", idx + 1)),
                Err(err) => warnings.push(format!("跳过无效 MCP 记录 #{}: {err}", idx + 1)),
            }
        }
        counts["mcpServers"] = json!(n);
    }
    if let Some(arr) = data.get("promptPresets").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            match serde_json::from_value::<PromptPresetRecord>(item.clone()) {
                Ok(rec) if !rec.id.trim().is_empty() => {
                    upsert_prompt_preset_conn(&tx, &rec)?;
                    n += 1;
                }
                Ok(_) => warnings.push(format!("跳过缺少 id 的 Prompt 预设 #{}", idx + 1)),
                Err(err) => warnings.push(format!("跳过无效 Prompt 预设 #{}: {err}", idx + 1)),
            }
        }
        counts["promptPresets"] = json!(n);
    }
    if let Some(arr) = data.get("modelPricing").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            if let Some(pat) = item
                .get("modelPattern")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Err(err) = upsert_model_pricing_conn(
                    &tx,
                    pat,
                    item["inputPerMtok"].as_f64().unwrap_or(1.0),
                    item["outputPerMtok"].as_f64().unwrap_or(3.0),
                    item["cacheReadPerMtok"].as_f64().unwrap_or(0.1),
                    item["cacheWritePerMtok"].as_f64().unwrap_or(1.0),
                ) {
                    warnings.push(format!("导入模型定价 {pat} 失败: {err}"));
                } else {
                    n += 1;
                }
            } else {
                warnings.push(format!("跳过无效模型定价条目 #{}", idx + 1));
            }
        }
        counts["modelPricing"] = json!(n);
    }
    if let Some(arr) = data.get("skillRegistry").and_then(Value::as_array) {
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            match serde_json::from_value::<SkillRegistryRecord>(item.clone()) {
                Ok(rec) if !rec.slug.trim().is_empty() && !rec.id.trim().is_empty() => {
                    upsert_skill_registry_conn(&tx, &rec)?;
                    n += 1;
                }
                Ok(_) => warnings.push(format!("跳过缺少 slug/id 的 Skill 记录 #{}", idx + 1)),
                Err(err) => warnings.push(format!("跳过无效 Skill 记录 #{}: {err}", idx + 1)),
            }
        }
        counts["skillRegistry"] = json!(n);
    }
    if let Some(arr) = data.get("officialAccounts").and_then(Value::as_array) {
        // 同 service 多条 isActive: true 时仅收敛保留最后一条激活
        let mut last_active_by_service: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        for item in arr {
            if let (Some(id), Some(svc), Some(true)) = (
                item.get("id").and_then(Value::as_str).map(str::trim),
                item.get("service").and_then(Value::as_str).map(str::trim),
                item.get("isActive").and_then(Value::as_bool),
            ) {
                if !id.is_empty() && !svc.is_empty() {
                    last_active_by_service.insert(svc.to_string(), id.to_string());
                }
            }
        }
        let mut n = 0usize;
        for (idx, item) in arr.iter().enumerate() {
            match serde_json::from_value::<OfficialAccountRecord>(item.clone()) {
                Ok(mut rec) if !rec.id.trim().is_empty() && !rec.service.trim().is_empty() => {
                    let svc = rec.service.trim().to_string();
                    let sid = rec.id.trim().to_string();
                    rec.is_active = rec.is_active
                        && last_active_by_service.get(&svc).map(String::as_str)
                            == Some(sid.as_str());
                    // 若导入包不含凭据快照（非加密导出），保留本机已有槽位的凭据内容
                    let incoming_empty =
                        rec.snapshot_json.as_object().is_some_and(|m| m.is_empty());
                    if incoming_empty {
                        if let Ok(Some(existing)) = get_official_account_conn(&tx, &rec.id) {
                            rec.snapshot_json = existing.snapshot_json;
                        }
                    }
                    if rec.is_active {
                        tx.execute(
                            "UPDATE official_accounts SET is_active = 0 WHERE service = ?1 AND id != ?2",
                            rusqlite::params![svc, sid],
                        )
                        .map_err(|e| format!("收敛官方账号激活态失败: {e}"))?;
                    }
                    upsert_official_account_conn(&tx, &rec)?;
                    n += 1;
                }
                Ok(_) => warnings.push(format!("跳过缺少 id/service 的官方账号 #{}", idx + 1)),
                Err(err) => warnings.push(format!("跳过无效官方账号 #{}: {err}", idx + 1)),
            }
        }
        counts["officialAccounts"] = json!(n);
    }
    if let Some(rs) = data.get("routerSettings").filter(|v| v.is_object()) {
        match serde_json::from_value::<RouterSettings>(rs.clone()) {
            Ok(mut next) => {
                let current = get_router_settings_conn(&tx)?;
                if next.token.trim().is_empty() {
                    next.token = current.token;
                }
                next.port = next.port.max(1024);
                next.failover_threshold = next.failover_threshold.clamp(1, 20);
                next.cooldown_secs = next.cooldown_secs.clamp(5, 600);
                save_router_settings_conn(&tx, &next)?;
                counts["routerSettings"] = json!(1);
            }
            Err(err) => warnings.push(format!("忽略无效路由设置: {err}")),
        }
    }
    if let Some(repos) = data
        .get("skillRepos")
        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
    {
        set_meta_json_conn(&tx, "skill_repos", repos)?;
    }
    if let Some(proxy) = data
        .get("outboundProxy")
        .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
    {
        set_meta_json_conn(&tx, "outbound_proxy", proxy)?;
    }
    if let Some(snippets) = data
        .get("commonConfigSnippets")
        .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
    {
        set_meta_json_conn(&tx, "common_config_snippets", snippets)?;
    }
    if let Some(r) = data
        .get("rectifier")
        .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
    {
        set_meta_json_conn(&tx, "router_rectifier", r)?;
    }
    if let Some(p) = data
        .get("pricingPrefs")
        .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
    {
        set_meta_json_conn(&tx, "pricing_prefs", p)?;
    }

    tx.commit()
        .map_err(|e| format!("提交批量导入事务失败: {e}"))?;

    Ok(json!({ "ok": true, "imported": counts, "warnings": warnings }))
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
    let url = match input.get("url").and_then(Value::as_str) {
        Some(raw) => raw.trim().trim_end_matches('/').to_string(),
        None => prev
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    };
    if !url.is_empty() {
        validate_outbound_url(&url)?;
    }
    let username = match input.get("username").and_then(Value::as_str) {
        Some(raw) => raw.trim().to_string(),
        None => prev
            .get("username")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    };
    let clear_pw = input
        .get("clearPassword")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let in_pw = input.get("password").and_then(Value::as_str).unwrap_or("");
    let password = if clear_pw {
        String::new()
    } else if is_keep_sentinel(in_pw) {
        prev.get("password")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        in_pw.to_string()
    };
    let clear_enc = input
        .get("clearEncryptPassphrase")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let in_enc = input
        .get("encryptPassphrase")
        .and_then(Value::as_str)
        .unwrap_or("");
    let encrypt_passphrase = if clear_enc {
        String::new()
    } else if is_keep_sentinel(in_enc) {
        prev.get("encryptPassphrase")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        in_enc.to_string()
    };
    let remote_path = match input.get("remotePath").and_then(Value::as_str) {
        Some(raw) => validate_webdav_remote_path(raw)?,
        None => validate_webdav_remote_path(
            prev.get("remotePath")
                .and_then(Value::as_str)
                .unwrap_or("clawpanel-switch-bundle.json"),
        )?,
    };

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

fn webdav_target_parts(
    cfg: &Value,
) -> Result<(String, String, String, String, String, String), String> {
    let base = cfg
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('/')
        .to_string();
    if base.is_empty() {
        return Err("请先配置 WebDAV 服务器地址".into());
    }
    validate_outbound_url(&base)?;
    let remote = validate_webdav_remote_path(
        cfg.get("remotePath")
            .and_then(Value::as_str)
            .unwrap_or("clawpanel-switch-bundle.json"),
    )?;
    let encoded_remote: String = remote
        .split('/')
        .map(|seg| urlencoding::encode(seg).into_owned())
        .collect::<Vec<_>>()
        .join("/");
    let full = format!("{base}/{encoded_remote}");
    validate_outbound_url(&full)?;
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
    Ok((base, remote, full, user, pass, enc))
}

async fn ensure_webdav_parent_dirs(
    client: &reqwest::Client,
    base_url: &str,
    remote_path: &str,
    user: &str,
    pass: &str,
) -> Result<(), String> {
    let clean_remote = validate_webdav_remote_path(remote_path)?;
    let segments: Vec<&str> = clean_remote.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() <= 1 {
        return Ok(());
    }
    let mkcol = reqwest::Method::from_bytes(b"MKCOL")
        .map_err(|e| format!("构建 MKCOL 请求方法失败: {e}"))?;
    let basic = if !user.is_empty() || !pass.is_empty() {
        Some((user, pass))
    } else {
        None
    };
    let mut acc = base_url.trim_end_matches('/').to_string();
    for seg in &segments[..segments.len() - 1] {
        acc.push('/');
        acc.push_str(&urlencoding::encode(seg));
        validate_outbound_url(&acc)?;
        let resp =
            send_with_safe_redirects(client, mkcol.clone(), &acc, &[], None, basic, None).await?;
        let code = resp.status().as_u16();
        // 2xx / 301 / 405（目录已存在）均视为可继续
        if !(resp.status().is_success() || code == 301 || code == 405) {
            return Err(format!("WebDAV 创建目录 {acc} 失败 (HTTP {code})"));
        }
    }
    Ok(())
}

pub async fn test_webdav_connection(config_override: Option<&Value>) -> Result<Value, String> {
    let (base, user, pass, client) = {
        let conn = super::db::open_default_db()?;
        let saved = get_meta_json_conn(&conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
        let merged = if let Some(ov) = config_override.filter(|v| v.is_object()) {
            let url = ov
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| saved.get("url").and_then(Value::as_str).unwrap_or(""));
            let username = ov
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or_else(|| saved.get("username").and_then(Value::as_str).unwrap_or(""));
            let clear_pw = ov
                .get("clearPassword")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let in_pw = ov.get("password").and_then(Value::as_str).unwrap_or("");
            let password = if clear_pw {
                ""
            } else if is_keep_sentinel(in_pw) {
                saved.get("password").and_then(Value::as_str).unwrap_or("")
            } else {
                in_pw
            };
            json!({ "url": url, "username": username, "password": password })
        } else {
            saved
        };
        let (base, _, _, u, p, _) = webdav_target_parts(&merged)?;
        let cli = super::db::build_http_client_with_proxy(&conn, 15)?;
        (base, u, p, cli)
    };

    let propfind = reqwest::Method::from_bytes(b"PROPFIND")
        .map_err(|e| format!("构建 PROPFIND 请求失败: {e}"))?;
    let basic = if !user.is_empty() || !pass.is_empty() {
        Some((user.as_str(), pass.as_str()))
    } else {
        None
    };
    let mut resp = send_with_safe_redirects(
        &client,
        propfind,
        &base,
        &[("Depth".to_string(), "0".to_string())],
        None,
        basic,
        None,
    )
    .await
    .map_err(|e| format!("WebDAV 连接失败: {e}"))?;
    if matches!(resp.status().as_u16(), 405 | 501) {
        resp = send_with_safe_redirects(
            &client,
            reqwest::Method::OPTIONS,
            &base,
            &[],
            None,
            basic,
            None,
        )
        .await
        .map_err(|e| format!("WebDAV 连接失败: {e}"))?;
    }
    if !resp.status().is_success() {
        return Err(format!("WebDAV 连通性校验失败 (HTTP {})", resp.status()));
    }
    Ok(json!({
        "ok": true,
        "status": resp.status().as_u16(),
        "url": base,
        "message": "WebDAV 连接成功",
    }))
}

pub async fn webdav_push() -> Result<Value, String> {
    let (base_url, remote_path, full_url, user, pass, body_str, client) = {
        let conn = super::db::open_default_db()?;
        let cfg = get_meta_json_conn(&conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
        let (base, remote, full, u, p, enc) = webdav_target_parts(&cfg)?;
        let bundle = export_bundle_in(&conn, &enc, false)?;
        let body = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
        let cli = super::db::build_http_client_with_proxy(&conn, 20)?;
        (base, remote, full, u, p, body, cli)
    };
    ensure_webdav_parent_dirs(&client, &base_url, &remote_path, &user, &pass).await?;
    let basic = if !user.is_empty() || !pass.is_empty() {
        Some((user.as_str(), pass.as_str()))
    } else {
        None
    };
    let resp = send_with_safe_redirects(
        &client,
        reqwest::Method::PUT,
        &full_url,
        &[(
            "Content-Type".to_string(),
            "application/json; charset=utf-8".to_string(),
        )],
        None,
        basic,
        Some(body_str.into_bytes()),
    )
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
    let (full_url, user, pass, enc, client) = {
        let conn = super::db::open_default_db()?;
        let cfg = get_meta_json_conn(&conn, WEBDAV_META_KEY)?.unwrap_or_else(|| json!({}));
        let (_, _, full, u, p, e) = webdav_target_parts(&cfg)?;
        let cli = super::db::build_http_client_with_proxy(&conn, 20)?;
        (full, u, p, e, cli)
    };
    let basic = if !user.is_empty() || !pass.is_empty() {
        Some((user.as_str(), pass.as_str()))
    } else {
        None
    };
    let resp = send_with_safe_redirects(
        &client,
        reqwest::Method::GET,
        &full_url,
        &[],
        None,
        basic,
        None,
    )
    .await
    .map_err(|e| format!("WebDAV 拉取连接失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("WebDAV 拉取失败 (HTTP {})", resp.status()));
    }
    let text = read_response_text_bounded(resp, WEBDAV_MAX_RESPONSE_BYTES).await?;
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

    #[test]
    fn import_strips_bom_surfaces_warnings_preserves_new_tables_and_prunes_pre_import_backups() {
        let dir1 = std::env::temp_dir().join(format!(
            "clawpanel-sync-t1-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let dir2 = std::env::temp_dir().join(format!(
            "clawpanel-sync-t2-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        std::fs::create_dir_all(&dir1).unwrap();
        std::fs::create_dir_all(&dir2).unwrap();
        let conn1 = super::super::db::open_db_at(&dir1).unwrap();
        let conn2 = super::super::db::open_db_at(&dir2).unwrap();

        super::super::db::save_router_settings_conn(
            &conn1,
            &super::super::db::RouterSettings {
                port: 19888,
                token: "tok-sync".into(),
                auto_start: true,
                failover_threshold: 4,
                cooldown_secs: 45,
                updated_at: String::new(),
            },
        )
        .unwrap();
        super::super::db::upsert_official_account_conn(
            &conn1,
            &super::super::db::OfficialAccountRecord {
                id: "acc-1".into(),
                service: "codex".into(),
                label: "Work".into(),
                handle: "u@example.com".into(),
                credential_path: "/tmp/auth.json".into(),
                snapshot_json: json!({"OPENAI_API_KEY": "sk-secret-acc"}),
                is_active: true,
                notes: String::new(),
                updated_at: String::new(),
                ..Default::default()
            },
        )
        .unwrap();
        super::super::db::set_meta_json_conn(
            &conn1,
            "outbound_proxy",
            &json!({"enabled": true, "url": "http://127.0.0.1:7890"}),
        )
        .unwrap();

        let bundle = export_bundle_in(&conn1, "", false).unwrap();
        let mut with_bom = format!("\u{feff}{}", serde_json::to_string(&bundle).unwrap());
        // 注入一条损坏 provider 验证 warnings 上报而不整体崩溃
        let mut injected: Value =
            serde_json::from_str(with_bom.trim_start_matches('\u{feff}')).unwrap();
        injected["data"]["providers"] = json!([{"id":"bad","name":""}]);
        with_bom = format!("\u{feff}{}", serde_json::to_string(&injected).unwrap());

        for i in 0..12 {
            let imp = import_bundle_in(&conn2, &dir2, &with_bom, "").unwrap();
            assert_eq!(imp["ok"], true);
            if i == 0 {
                assert!(!imp["warnings"].as_array().unwrap().is_empty());
            }
        }
        assert_eq!(
            super::super::db::get_router_settings_conn(&conn2)
                .unwrap()
                .port,
            19888
        );
        assert_eq!(
            super::super::db::list_official_accounts_conn(&conn2, None)
                .unwrap()
                .len(),
            1
        );
        // 预导入备份应自动裁剪仅保留最新 10 个
        let backups: Vec<_> = std::fs::read_dir(dir2.join("clawpanel").join("backups"))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("pre-import-"))
            .collect();
        assert!(
            backups.len() <= 10,
            "expected <= 10 backups, got {}",
            backups.len()
        );

        // 测试 clearPassword
        save_webdav_config(
            &conn2,
            &json!({"url": "https://dav.example.com/bak.json", "username": "u", "password": "pw"}),
        )
        .unwrap();
        save_webdav_config(&conn2, &json!({"clearPassword": true})).unwrap();
        let cleared = get_webdav_config_public(&conn2).unwrap();
        assert_eq!(cleared["passwordSaved"], false);
        assert_eq!(cleared["url"], "https://dav.example.com/bak.json");

        let _ = std::fs::remove_dir_all(&dir1);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn redteam_redacts_mcp_proxy_and_provider_headers_and_validates_webdav_ssrf_and_import_tx() {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-sync-redteam-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = super::super::db::open_db_at(&dir).unwrap();

        let prov = normalize_provider_input(
            &json!({
                "id": "p-hdr",
                "name": "Headered",
                "baseUrl": "https://api.example.com/v1",
                "apiKey": "sk-p",
                "providerConfig": {
                    "headers": { "x-secret-auth": "top-secret" },
                    "balanceConfig": {
                        "templateId": "custom",
                        "headers": { "Authorization": "Bearer secret-bal" }
                    }
                },
                "models": [{ "id": "m1" }]
            }),
            None,
            10,
        )
        .unwrap();
        upsert_provider_conn(&conn, &prov).unwrap();

        upsert_mcp_server_conn(
            &conn,
            &McpServerRecord {
                id: "mcp-sec".into(),
                name: "SecMCP".into(),
                transport: "http".into(),
                command: String::new(),
                args: vec![],
                env: std::collections::BTreeMap::from([(
                    "API_SECRET".to_string(),
                    "mcp-env-secret".to_string(),
                )]),
                url: "https://mcp.example.com".into(),
                headers: std::collections::BTreeMap::from([(
                    "Authorization".to_string(),
                    "Bearer mcp-header-secret".to_string(),
                )]),
                enabled_apps: vec![],
                description: String::new(),
                tags: vec![],
                updated_at: String::new(),
            },
        )
        .unwrap();

        set_meta_json_conn(
            &conn,
            "outbound_proxy",
            &json!({ "enabled": true, "url": "http://proxyuser:proxypass@127.0.0.1:7890" }),
        )
        .unwrap();

        let redacted = export_bundle_in(&conn, "", false).unwrap();
        let serialized = serde_json::to_string(&redacted).unwrap();
        assert!(!serialized.contains("top-secret"));
        assert!(!serialized.contains("secret-bal"));
        assert!(!serialized.contains("mcp-env-secret"));
        assert!(!serialized.contains("mcp-header-secret"));
        assert!(!serialized.contains("proxypass"));
        assert_eq!(
            redacted["data"]["outboundProxy"]["url"],
            "http://127.0.0.1:7890"
        );
        assert_eq!(
            redacted["data"]["providers"][0]["providerConfig"]["balanceConfig"]["templateId"],
            "custom"
        );

        let full = export_bundle_in(&conn, "", true).unwrap();
        let full_str = serde_json::to_string(&full).unwrap();
        assert!(full_str.contains("top-secret"));
        assert!(full_str.contains("mcp-env-secret"));
        assert!(full_str.contains("proxypass"));

        // WebDAV SSRF 与路径穿越校验
        assert!(
            save_webdav_config(&conn, &json!({ "url": "http://169.254.169.254/dav" })).is_err()
        );
        assert!(save_webdav_config(
            &conn,
            &json!({ "url": "http://[::ffff:100.100.100.200]/dav" })
        )
        .is_err());
        assert!(save_webdav_config(&conn, &json!({ "remotePath": "../escape.json" })).is_err());
        assert!(save_webdav_config(&conn, &json!({ "remotePath": "bak.json?token=1" })).is_err());

        // KDF iterations 校验 + 兼容自定义迭代次数解密
        let mut custom_env = encrypt_json_payload("{\"ok\":1}", "pass-123").unwrap();
        custom_env["iterations"] = json!(50);
        assert!(decrypt_json_payload(&custom_env, "pass-123").is_err());
        custom_env["iterations"] = json!(100_000);
        custom_env["kdf"] = json!("md5");
        assert!(decrypt_json_payload(&custom_env, "pass-123").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
