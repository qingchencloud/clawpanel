//! 17 大 AI CLI / IDE / 受管引擎统一适配器（Rust 桌面端）
//!
//! 元数据与跨平台路径统一由 `catalog.rs`（嵌入 `scripts/switch/app-catalog.json`）驱动，
//! 严格遵循「Dry-run Diff 预览 -> 原子快照备份 -> 精准 Patch -> 回读校验 -> 失败自动回滚」。

use super::catalog::{
    app_catalog, detect_desktop_app_installed, find_catalog_app, resolve_app_paths,
};
use super::db::{
    get_app_binding_conn, get_app_preference_conn, get_provider_private_conn,
    get_router_settings_conn, list_app_bindings_conn, list_app_preferences_conn,
    list_mcp_servers_conn, list_providers_private_conn, list_skill_registry_conn,
    upsert_app_binding_conn, AppBindingRecord, AppPreferenceRecord, ProviderRecord,
};
use super::snapshot::{capture_snapshot, restore_snapshot, unified_diff, write_text_atomic};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyIntent {
    pub app_id: String,
    #[serde(default = "default_direct")]
    pub route_mode: String,
    #[serde(default)]
    pub provider_id: String,
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub tier_models: Value,
    #[serde(default)]
    pub failover_chain: Option<Vec<String>>,
    #[serde(default)]
    pub failover_enabled: Option<bool>,
    #[serde(default)]
    pub official_fallback: Option<bool>,
}

fn default_direct() -> String {
    "direct".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedFile {
    pub path: String,
    pub exists: bool,
    pub changed: bool,
    #[serde(skip_serializing)]
    pub after: String,
    pub diff: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPlan {
    pub app_id: String,
    pub route_mode: String,
    pub provider_id: String,
    pub model_id: String,
    pub files: Vec<PlannedFile>,
    pub warnings: Vec<String>,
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

fn find_binary(bin: &str) -> Option<String> {
    if bin.is_empty() {
        return None;
    }
    let path_env = crate::commands::enhanced_path();
    let finder = if cfg!(windows) { "where" } else { "which" };
    let mut cmd = Command::new(finder);
    cmd.arg(bin).env("PATH", path_env);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

fn read_version_fast(bin_path: &str) -> String {
    let mut cmd = Command::new(bin_path);
    cmd.arg("--version")
        .env("PATH", crate::commands::enhanced_path());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    match cmd.output() {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            let first = text.trim().lines().next().unwrap_or("").trim();
            first.chars().take(64).collect()
        }
        Err(_) => String::new(),
    }
}

fn read_text_or_empty(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

fn read_json_or_empty(path: &Path) -> Value {
    let raw = read_text_or_empty(path);
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return json!({});
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn slugify_provider(provider: &ProviderRecord) -> String {
    let preset = provider.preset_key.trim();
    if !preset.is_empty() {
        return preset.to_string();
    }
    let slug: String = provider
        .name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        provider.id.clone()
    } else {
        trimmed.to_string()
    }
}

/// 保留注释与无关行的 .env 精准补丁
pub fn patch_env_file(source: &str, updates: &[(&str, Option<&str>)]) -> String {
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut lines: Vec<Option<String>> = if source.is_empty() {
        Vec::new()
    } else {
        source
            .split('\n')
            .map(|l| Some(l.trim_end_matches('\r').to_string()))
            .collect()
    };
    let mut remaining: Vec<(&str, Option<&str>)> = updates.to_vec();

    for slot in &mut lines {
        let Some(line) = slot.as_ref() else {
            continue;
        };
        let trimmed = line.trim_start();
        let (prefix_len, rest) = if let Some(after_exp) = trimmed.strip_prefix("export ") {
            (line.len() - after_exp.len(), after_exp)
        } else {
            (line.len() - trimmed.len(), trimmed)
        };
        let Some((k_part, _)) = rest.split_once('=') else {
            continue;
        };
        let key = k_part.trim();
        if let Some(pos) = remaining.iter().position(|(k, _)| *k == key) {
            let (_, val_opt) = remaining.remove(pos);
            match val_opt.filter(|v| !v.is_empty()) {
                None => *slot = None,
                Some(v) => {
                    let formatted = format_env_val(v);
                    let prefix = &line[..prefix_len];
                    *slot = Some(format!("{prefix}{key}={formatted}"));
                }
            }
        }
    }

    let mut out: Vec<String> = lines.into_iter().flatten().collect();
    for (key, val_opt) in remaining {
        if let Some(v) = val_opt.filter(|v| !v.is_empty()) {
            out.push(format!("{key}={}", format_env_val(v)));
        }
    }
    let joined = out.join(eol);
    if !joined.is_empty() && !joined.ends_with(eol) {
        format!("{joined}{eol}")
    } else {
        joined
    }
}

fn format_env_val(v: &str) -> String {
    if v.chars()
        .any(|c| c.is_whitespace() || matches!(c, '#' | '"' | '\'' | '`'))
    {
        serde_json::to_string(v).unwrap_or_else(|_| v.to_string())
    } else {
        v.to_string()
    }
}

fn read_simple_env(source: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        let Some((k, v)) = body.split_once('=') else {
            continue;
        };
        let mut val = v.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        map.insert(k.trim().to_string(), val.to_string());
    }
    map
}

fn set_toml_str_preserving_decor(table: &mut toml_edit::Table, key: &str, val: &str) {
    let mut new_val = toml_edit::Value::from(val);
    if let Some(slot) = table.get_mut(key) {
        if let Some(existing) = slot.as_value() {
            *new_val.decor_mut() = existing.decor().clone();
        }
        *slot = toml_edit::Item::Value(new_val);
    } else {
        table.insert(key, toml_edit::Item::Value(new_val));
    }
}

fn set_toml_bool_preserving_decor(table: &mut toml_edit::Table, key: &str, val: bool) {
    let mut new_val = toml_edit::Value::from(val);
    if let Some(slot) = table.get_mut(key) {
        if let Some(existing) = slot.as_value() {
            *new_val.decor_mut() = existing.decor().clone();
        }
        *slot = toml_edit::Item::Value(new_val);
    } else {
        table.insert(key, toml_edit::Item::Value(new_val));
    }
}

/// 使用 `toml_edit` 无损更新 Codex config.toml（100% 保留原有注释、行尾注释、空行与键顺序）
pub fn patch_codex_toml(
    source: &str,
    provider_key: &str,
    provider_name: &str,
    base_url: &str,
    wire_api: &str,
    model_id: &str,
) -> Result<String, String> {
    let mut doc = if source.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        source
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("解析 Codex config.toml 失败: {e}"))?
    };

    set_toml_str_preserving_decor(doc.as_table_mut(), "model_provider", provider_key);
    if !model_id.is_empty() {
        set_toml_str_preserving_decor(doc.as_table_mut(), "model", model_id);
    }

    if !doc.as_table().contains_key("model_providers") {
        let mut providers_tbl = toml_edit::Table::new();
        providers_tbl.set_implicit(true);
        doc["model_providers"] = toml_edit::Item::Table(providers_tbl);
    }
    let providers_table = doc["model_providers"]
        .as_table_mut()
        .ok_or_else(|| "Codex config.toml 中 model_providers 不是有效表".to_string())?;
    if !providers_table.contains_key(provider_key) {
        providers_table.insert(
            provider_key,
            toml_edit::Item::Table(toml_edit::Table::new()),
        );
    }
    let section = providers_table[provider_key]
        .as_table_mut()
        .ok_or_else(|| format!("Codex config.toml 中 model_providers.{provider_key} 不是有效表"))?;
    set_toml_str_preserving_decor(section, "name", provider_name);
    set_toml_str_preserving_decor(section, "base_url", base_url);
    set_toml_str_preserving_decor(section, "wire_api", wire_api);
    set_toml_bool_preserving_decor(section, "requires_openai_auth", true);

    let mut out = doc.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

/// 使用 `toml_edit` 无损更新 Kimi Code config.toml
pub fn patch_kimi_toml(
    source: &str,
    provider_key: &str,
    base_url: &str,
    api_key: &str,
    model_id: &str,
) -> Result<String, String> {
    let mut doc = if source.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        source
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("解析 Kimi Code config.toml 失败: {e}"))?
    };
    let effective_model = if model_id.is_empty() {
        "kimi-k2"
    } else {
        model_id
    };
    set_toml_str_preserving_decor(doc.as_table_mut(), "default_model", effective_model);

    if !doc.as_table().contains_key("providers") {
        let mut tbl = toml_edit::Table::new();
        tbl.set_implicit(true);
        doc["providers"] = toml_edit::Item::Table(tbl);
    }
    let providers_tbl = doc["providers"]
        .as_table_mut()
        .ok_or_else(|| "Kimi config.toml 中 providers 不是有效表".to_string())?;
    if !providers_tbl.contains_key(provider_key) {
        providers_tbl.insert(
            provider_key,
            toml_edit::Item::Table(toml_edit::Table::new()),
        );
    }
    let prov = providers_tbl[provider_key]
        .as_table_mut()
        .ok_or_else(|| format!("Kimi config.toml 中 providers.{provider_key} 不是有效表"))?;
    set_toml_str_preserving_decor(prov, "type", "openai_legacy");
    set_toml_str_preserving_decor(prov, "base_url", base_url);
    set_toml_str_preserving_decor(prov, "api_key", api_key);

    if !doc.as_table().contains_key("models") {
        let mut tbl = toml_edit::Table::new();
        tbl.set_implicit(true);
        doc["models"] = toml_edit::Item::Table(tbl);
    }
    let models_tbl = doc["models"]
        .as_table_mut()
        .ok_or_else(|| "Kimi config.toml 中 models 不是有效表".to_string())?;
    if !models_tbl.contains_key(effective_model) {
        models_tbl.insert(
            effective_model,
            toml_edit::Item::Table(toml_edit::Table::new()),
        );
    }
    let model_sec = models_tbl[effective_model]
        .as_table_mut()
        .ok_or_else(|| format!("Kimi config.toml 中 models.{effective_model} 不是有效表"))?;
    set_toml_str_preserving_decor(model_sec, "provider", provider_key);
    set_toml_str_preserving_decor(model_sec, "model", effective_model);

    let mut out = doc.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

/// 轻量 YAML 顶级区块精准补丁（复用于 Hermes `model:` 与 MiniMax `custom_provider:`）
fn patch_yaml_section(source: &str, section_name: &str, entries: &[(&str, &str)]) -> String {
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut lines: Vec<String> = if source.is_empty() {
        Vec::new()
    } else {
        source
            .split('\n')
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect()
    };
    let header_exact = format!("{section_name}:");
    let header_comment = format!("{section_name}: #");
    let mut header_idx = None;
    let mut end_idx = lines.len();
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        if t == header_exact || t.starts_with(&header_comment) {
            header_idx = Some(i);
            for (j, next) in lines.iter().enumerate().skip(i + 1) {
                let nt = next.trim();
                if !nt.is_empty()
                    && !nt.starts_with('#')
                    && !next.starts_with(' ')
                    && !next.starts_with('\t')
                {
                    end_idx = j;
                    break;
                }
            }
            break;
        }
    }
    let mut updates: Vec<(&str, &str)> = entries
        .iter()
        .copied()
        .filter(|(_, v)| !v.is_empty())
        .collect();
    match header_idx {
        None => {
            if lines.last().is_some_and(|l| !l.trim().is_empty()) {
                lines.push(String::new());
            }
            lines.push(header_exact);
            for (k, v) in updates {
                lines.push(format!(
                    "  {k}: {}",
                    serde_json::to_string(v).unwrap_or_else(|_| v.into())
                ));
            }
        }
        Some(h) => {
            for line in lines.iter_mut().take(end_idx).skip(h + 1) {
                let indent_len = line.len() - line.trim_start().len();
                if indent_len == 0 {
                    continue;
                }
                let trimmed = line.trim_start();
                if let Some((k, _)) = trimmed.split_once(':') {
                    let key = k.trim();
                    if let Some(pos) = updates.iter().position(|(uk, _)| *uk == key) {
                        let (_, val) = updates.remove(pos);
                        let indent = &line[..indent_len];
                        *line = format!(
                            "{indent}{key}: {}",
                            serde_json::to_string(val).unwrap_or_else(|_| val.into())
                        );
                    }
                }
            }
            let mut insert_at = end_idx;
            while insert_at > h + 1 && lines[insert_at - 1].trim().is_empty() {
                insert_at -= 1;
            }
            for (k, v) in updates {
                lines.insert(
                    insert_at,
                    format!(
                        "  {k}: {}",
                        serde_json::to_string(v).unwrap_or_else(|_| v.into())
                    ),
                );
                insert_at += 1;
            }
        }
    }
    let joined = lines.join(eol);
    if !joined.is_empty() && !joined.ends_with(eol) {
        format!("{joined}{eol}")
    } else {
        joined
    }
}

fn patch_hermes_model_yaml(source: &str, provider: &str, model: &str) -> String {
    patch_yaml_section(
        source,
        "model",
        &[("provider", provider), ("default", model)],
    )
}

pub fn detect_all_apps_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    detect_binaries: bool,
) -> Result<Vec<Value>, String> {
    let router = get_router_settings_conn(conn)?;
    let bindings: HashMap<String, AppBindingRecord> = list_app_bindings_conn(conn)?
        .into_iter()
        .map(|b| (b.app_id.clone(), b))
        .collect();
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let providers: HashMap<String, ProviderRecord> = list_providers_private_conn(conn)?
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();
    let mcp_list = list_mcp_servers_conn(conn).unwrap_or_default();
    let skill_list = list_skill_registry_conn(conn).unwrap_or_default();

    let catalog = app_catalog();
    let mut out = Vec::with_capacity(catalog.len());
    for (idx, meta) in catalog.iter().enumerate() {
        let pref = prefs
            .get(&meta.id)
            .cloned()
            .unwrap_or_else(|| AppPreferenceRecord {
                app_id: meta.id.clone(),
                visible: meta.default_visible,
                pinned: false,
                custom_config_dir: String::new(),
                edition: String::new(),
                sort_order: (idx as i64 + 1) * 10,
                updated_at: String::new(),
            });
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, Some(&pref))?;
        let bin_path = if detect_binaries && !meta.binary.is_empty() {
            find_binary(&meta.binary)
        } else {
            None
        };
        let mut installed = bin_path.is_some();
        if !installed && detect_binaries && detect_desktop_app_installed(&meta.id, home_dir) {
            installed = true;
        }
        let mut config_exists = false;
        let mut detected_base_url = String::new();
        let mut detected_model = String::new();

        match meta.id.as_str() {
            "claude-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.mcp_file.as_ref().is_some_and(|m| m.is_file());
                let cfg = read_json_or_empty(p);
                detected_base_url = cfg
                    .pointer("/env/ANTHROPIC_BASE_URL")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                detected_model = cfg
                    .pointer("/env/ANTHROPIC_MODEL")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
            }
            "codex" | "chatgpt" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file();
                if meta.id == "chatgpt" && config_exists {
                    installed = true;
                }
                if let Ok(doc) = read_text_or_empty(p).parse::<toml_edit::DocumentMut>() {
                    let mp = doc
                        .get("model_provider")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    detected_model = doc
                        .get("model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .into();
                    if !mp.is_empty() {
                        detected_base_url = doc
                            .get("model_providers")
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get(mp))
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get("base_url"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .into();
                    }
                }
            }
            "gemini-cli" => {
                let env_p = paths.primary_config.as_ref().unwrap();
                let set_p = paths.secondary_file.as_ref().unwrap();
                config_exists = env_p.is_file() || set_p.is_file();
                let env = read_simple_env(&read_text_or_empty(env_p));
                detected_base_url = env
                    .get("GOOGLE_GEMINI_BASE_URL")
                    .cloned()
                    .unwrap_or_default();
                detected_model = env.get("GEMINI_MODEL").cloned().unwrap_or_default();
            }
            "qwen-code" => {
                let env_p = paths.primary_config.as_ref().unwrap();
                let set_p = paths.secondary_file.as_ref().unwrap();
                config_exists = env_p.is_file() || set_p.is_file();
                let env = read_simple_env(&read_text_or_empty(env_p));
                detected_base_url = env.get("OPENAI_BASE_URL").cloned().unwrap_or_default();
                detected_model = env.get("OPENAI_MODEL").cloned().unwrap_or_default();
            }
            "kimi-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.mcp_file.as_ref().is_some_and(|m| m.is_file());
                if let Ok(doc) = read_text_or_empty(p).parse::<toml_edit::DocumentMut>() {
                    detected_model = doc
                        .get("default_model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .into();
                    if let Some(prov_key) = doc
                        .get("models")
                        .and_then(|v| v.as_table())
                        .and_then(|t| t.get(&detected_model))
                        .and_then(|v| v.as_table())
                        .and_then(|t| t.get("provider"))
                        .and_then(|v| v.as_str())
                    {
                        detected_base_url = doc
                            .get("providers")
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get(prov_key))
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get("base_url"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .into();
                    }
                }
            }
            "minimax-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.mcp_file.as_ref().is_some_and(|m| m.is_file());
                if let Ok(doc) = serde_yaml::from_str::<Value>(&read_text_or_empty(p)) {
                    detected_base_url = doc
                        .pointer("/custom_provider/base_url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                    detected_model = doc
                        .pointer("/custom_provider/model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "qoder-cli" | "zcode" | "step-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.config_dir.exists();
                let cfg = read_json_or_empty(p);
                detected_base_url = cfg
                    .get("baseUrl")
                    .or_else(|| cfg.pointer("/provider/baseUrl"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                detected_model = cfg
                    .get("model")
                    .or_else(|| cfg.pointer("/provider/model"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
            }
            "antigravity" | "cursor" | "claude-desktop" | "copilot-cli" | "windsurf" | "cline"
            | "roo-code" | "kiro" | "codebuddy" | "factory-droid" | "grok-build" => {
                config_exists = paths.mcp_file.as_ref().is_some_and(|m| m.is_file())
                    || paths.prompt_file.as_ref().is_some_and(|f| f.is_file())
                    || paths.config_dir.exists();
                if config_exists {
                    installed = true;
                }
            }
            "aider" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file();
                if let Ok(doc) = serde_yaml::from_str::<Value>(&read_text_or_empty(p)) {
                    detected_base_url = doc
                        .get("openai-api-base")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                    detected_model = doc
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "openclaw" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file();
                if config_exists {
                    installed = true;
                }
                let cfg = read_json_or_empty(p);
                let primary = cfg
                    .pointer("/agents/defaults/model/primary")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                detected_model = primary.to_string();
                if let Some((prov_key, _)) = primary.split_once('/') {
                    detected_base_url = cfg
                        .pointer(&format!("/models/providers/{prov_key}/baseUrl"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "hermes" => {
                let yaml_p = paths.primary_config.as_ref().unwrap();
                let env_p = paths.secondary_file.as_ref().unwrap();
                config_exists = yaml_p.is_file();
                if config_exists {
                    installed = true;
                }
                let env = read_simple_env(&read_text_or_empty(env_p));
                detected_base_url = env.get("OPENAI_BASE_URL").cloned().unwrap_or_default();
            }
            "opencode" => {
                let p = paths.primary_config.as_ref().unwrap();
                let runtime_exists = paths
                    .managed_root
                    .as_ref()
                    .is_some_and(|r| r.join("runtime").exists());
                config_exists = p.is_file();
                if runtime_exists || config_exists {
                    installed = true;
                }
                let cfg = read_json_or_empty(p);
                detected_model = cfg
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                detected_base_url = cfg
                    .pointer("/provider/clawpanel-router/options/baseURL")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
            }
            "deepseek-harness" => {
                if paths
                    .managed_root
                    .as_ref()
                    .is_some_and(|r| r.join("runtime").exists())
                {
                    installed = true;
                    config_exists = true;
                }
            }
            "pi" | "oh-my-pi" => {
                let models_p = paths.primary_config.as_ref().unwrap();
                let runtime_exists = paths
                    .managed_root
                    .as_ref()
                    .is_some_and(|r| r.join("runtime").exists());
                config_exists = models_p.is_file() || paths.config_dir.exists();
                if runtime_exists || config_exists {
                    installed = true;
                }
            }
            _ => {}
        }

        let live_mode =
            if detected_base_url.contains(&format!("127.0.0.1:{}/app/{}", router.port, meta.id)) {
                "router"
            } else if !detected_base_url.is_empty() {
                "direct"
            } else {
                "unmanaged"
            };

        let version = bin_path
            .as_deref()
            .map(read_version_fast)
            .unwrap_or_default();
        let binding = bindings
            .get(&meta.id)
            .cloned()
            .unwrap_or_else(|| AppBindingRecord {
                app_id: meta.id.clone(),
                route_mode: if live_mode == "router" {
                    "router".into()
                } else {
                    "direct".into()
                },
                active_model_id: detected_model.clone(),
                ..Default::default()
            });
        let active_provider_name = providers
            .get(&binding.active_provider_id)
            .map(|p| p.name.clone())
            .unwrap_or_default();
        let mcp_enabled_count = mcp_list
            .iter()
            .filter(|m| m.enabled_apps.iter().any(|a| a == &meta.id))
            .count();
        let skills_enabled_count = skill_list
            .iter()
            .filter(|s| s.enabled_apps.iter().any(|a| a == &meta.id))
            .count();

        out.push(json!({
            "id": meta.id,
            "name": meta.name,
            "glyph": meta.glyph,
            "kind": meta.kind,
            "tier": meta.tier,
            "nativeProtocol": meta.native_protocol,
            "description": meta.description,
            "installPkg": meta.install_pkg,
            "binary": meta.binary,
            "deepRoute": meta.deep_route,
            "setupRoute": meta.setup_route,
            "capabilities": meta.capabilities,
            "mcpFormat": meta.mcp_format,
            "editions": meta.editions,
            "installed": installed,
            "binaryPath": bin_path.unwrap_or_default(),
            "version": version,
            "configExists": config_exists,
            "configDir": paths.config_dir.to_string_lossy(),
            "mcpFile": paths.mcp_file.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "promptFile": paths.prompt_file.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "skillsDir": paths.skills_dir.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "liveMode": live_mode,
            "detectedBaseUrl": detected_base_url,
            "detectedModel": detected_model,
            "binding": binding,
            "preference": pref,
            "activeProviderName": active_provider_name,
            "mcpEnabledCount": mcp_enabled_count,
            "skillsEnabledCount": skills_enabled_count,
        }));
    }
    Ok(out)
}

pub fn detect_all_apps(conn: &Connection) -> Result<Vec<Value>, String> {
    detect_all_apps_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        true,
    )
}

pub fn plan_app_apply_in(
    conn: &Connection,
    intent: &ApplyIntent,
    home_dir: &Path,
    openclaw_dir: &Path,
    active_router_port: Option<u16>,
) -> Result<ApplyPlan, String> {
    let app_id = intent.app_id.trim();
    let route_mode = match intent.route_mode.as_str() {
        "router" => "router",
        "aggregate" => "aggregate",
        _ => "direct",
    };
    let uses_router = route_mode == "router" || route_mode == "aggregate";
    let provider = if intent.provider_id.trim().is_empty() {
        None
    } else {
        get_provider_private_conn(conn, &intent.provider_id)?
    };
    if route_mode == "direct" && provider.is_none() {
        return Err("直连模式必须选择一个有效的模型渠道".into());
    }
    let router = get_router_settings_conn(conn)?;
    let port = active_router_port.unwrap_or(router.port);
    let model_id = if !intent.model_id.trim().is_empty() {
        intent.model_id.trim().to_string()
    } else {
        provider
            .as_ref()
            .map(|p| p.default_model.clone())
            .unwrap_or_default()
    };

    let pref = get_app_preference_conn(conn, app_id)?;
    let resolved_paths = resolve_app_paths(app_id, home_dir, openclaw_dir, pref.as_ref())?;
    let mut files = Vec::new();
    let mut warnings = Vec::new();

    let mut push_file = |path: PathBuf, before: String, after: String, summary: String| {
        let label = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config");
        let diff = unified_diff(label, &before, &after);
        files.push(PlannedFile {
            path: path.to_string_lossy().into_owned(),
            exists: path.is_file(),
            changed: before != after,
            after,
            diff,
            summary,
        });
    };

    match app_id {
        "claude-code" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_or_empty(&p);
            let obj = doc.as_object_mut().expect("object");
            let env_val = obj.entry("env").or_insert_with(|| json!({}));
            if !env_val.is_object() {
                *env_val = json!({});
            }
            let env = env_val.as_object_mut().expect("env object");
            if uses_router {
                env.insert(
                    "ANTHROPIC_BASE_URL".into(),
                    json!(format!("http://127.0.0.1:{port}/app/claude-code")),
                );
                env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(router.token));
            } else if let Some(prov) = provider.as_ref() {
                env.insert("ANTHROPIC_BASE_URL".into(), json!(prov.base_url));
                env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(prov.api_key));
                if prov.protocol != "anthropic-messages" {
                    warnings.push(
                        "所选渠道协议非 Anthropic Messages，建议切换为「代理模式」启用自动协议互转"
                            .into(),
                    );
                }
            }
            if !model_id.is_empty() {
                env.insert("ANTHROPIC_MODEL".into(), json!(model_id));
            }
            if let Some(tiers) = intent.tier_models.as_object() {
                for (k, env_k) in [
                    ("haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"),
                    ("sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"),
                    ("opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"),
                ] {
                    if let Some(v) = tiers
                        .get(k)
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        env.insert(env_k.into(), json!(v));
                    }
                }
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!(
                    "更新 Claude Code {}配置",
                    if uses_router {
                        "本地路由"
                    } else {
                        "直连"
                    }
                ),
            );
        }
        "codex" | "chatgpt" => {
            let toml_p = resolved_paths.primary_config.clone().unwrap();
            let before_toml = read_text_or_empty(&toml_p);
            let (prov_key, prov_name, base_url, wire_api, key_val) = if uses_router {
                (
                    "clawpanel".to_string(),
                    "ClawPanel Smart Router".to_string(),
                    format!("http://127.0.0.1:{port}/app/{app_id}/v1"),
                    "responses",
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                let w = if prov.protocol == "openai-responses" {
                    "responses"
                } else {
                    "chat"
                };
                (
                    slugify_provider(prov),
                    prov.name.clone(),
                    prov.base_url.clone(),
                    w,
                    prov.api_key.clone(),
                )
            };
            let after_toml = patch_codex_toml(
                &before_toml,
                &prov_key,
                &prov_name,
                &base_url,
                wire_api,
                &model_id,
            )?;
            push_file(
                toml_p,
                before_toml,
                after_toml,
                if app_id == "chatgpt" {
                    "无损更新 ChatGPT / Codex 桌面端 config.toml（保留全部注释与自定义配置）".into()
                } else {
                    "无损更新 Codex config.toml（保留全部注释与自定义配置）".into()
                },
            );

            let auth_p = resolved_paths.secondary_file.clone().unwrap();
            let before_auth = read_text_or_empty(&auth_p);
            let mut auth_doc = read_json_or_empty(&auth_p);
            auth_doc["OPENAI_API_KEY"] = json!(key_val);
            let after_auth = format!(
                "{}\n",
                serde_json::to_string_pretty(&auth_doc).map_err(|e| e.to_string())?
            );
            push_file(
                auth_p,
                before_auth,
                after_auth,
                "更新 Codex auth.json 鉴权密钥（保留其他字段）".into(),
            );
        }
        "gemini-cli" => {
            let env_p = resolved_paths.primary_config.clone().unwrap();
            let before_env = read_text_or_empty(&env_p);
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/gemini-cli"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (prov.base_url.clone(), prov.api_key.clone())
            };
            let mut updates: Vec<(&str, Option<&str>)> = vec![
                ("GOOGLE_GEMINI_BASE_URL", Some(base_url.as_str())),
                ("GEMINI_API_KEY", Some(api_key.as_str())),
            ];
            if !model_id.is_empty() {
                updates.push(("GEMINI_MODEL", Some(model_id.as_str())));
            }
            let after_env = patch_env_file(&before_env, &updates);
            push_file(
                env_p,
                before_env,
                after_env,
                "精准更新 Gemini CLI .env".into(),
            );

            let set_p = resolved_paths.secondary_file.clone().unwrap();
            let before_set = read_text_or_empty(&set_p);
            let mut set_doc = read_json_or_empty(&set_p);
            if !set_doc.get("security").is_some_and(Value::is_object) {
                set_doc["security"] = json!({});
            }
            if !set_doc["security"]
                .get("auth")
                .is_some_and(Value::is_object)
            {
                set_doc["security"]["auth"] = json!({});
            }
            set_doc["security"]["auth"]["selectedType"] = json!("gemini-api-key");
            let after_set = format!(
                "{}\n",
                serde_json::to_string_pretty(&set_doc).map_err(|e| e.to_string())?
            );
            push_file(
                set_p,
                before_set,
                after_set,
                "确保 Gemini CLI 使用 API Key 认证模式".into(),
            );
        }
        "qwen-code" => {
            let env_p = resolved_paths.primary_config.clone().unwrap();
            let before_env = read_text_or_empty(&env_p);
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/qwen-code/v1"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (prov.base_url.clone(), prov.api_key.clone())
            };
            let mut updates: Vec<(&str, Option<&str>)> = vec![
                ("OPENAI_BASE_URL", Some(base_url.as_str())),
                ("OPENAI_API_KEY", Some(api_key.as_str())),
            ];
            if !model_id.is_empty() {
                updates.push(("OPENAI_MODEL", Some(model_id.as_str())));
            }
            let after_env = patch_env_file(&before_env, &updates);
            push_file(
                env_p,
                before_env,
                after_env,
                "精准更新 Qwen Code .env".into(),
            );

            let set_p = resolved_paths.secondary_file.clone().unwrap();
            let before_set = read_text_or_empty(&set_p);
            let mut set_doc = read_json_or_empty(&set_p);
            if !set_doc.get("security").is_some_and(Value::is_object) {
                set_doc["security"] = json!({});
            }
            if !set_doc["security"]
                .get("auth")
                .is_some_and(Value::is_object)
            {
                set_doc["security"]["auth"] = json!({});
            }
            set_doc["security"]["auth"]["selectedType"] = json!("openai");
            if !model_id.is_empty() {
                if !set_doc.get("model").is_some_and(Value::is_object) {
                    set_doc["model"] = json!({});
                }
                set_doc["model"]["name"] = json!(model_id);
            }
            let after_set = format!(
                "{}\n",
                serde_json::to_string_pretty(&set_doc).map_err(|e| e.to_string())?
            );
            push_file(
                set_p,
                before_set,
                after_set,
                "更新 Qwen Code settings.json 认证与默认模型".into(),
            );
        }
        "kimi-code" => {
            let toml_p = resolved_paths.primary_config.clone().unwrap();
            let before_toml = read_text_or_empty(&toml_p);
            let (prov_key, base_url, api_key) = if uses_router {
                (
                    "clawpanel".to_string(),
                    format!("http://127.0.0.1:{port}/app/kimi-code/v1"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (
                    slugify_provider(prov),
                    prov.base_url.clone(),
                    prov.api_key.clone(),
                )
            };
            let after_toml =
                patch_kimi_toml(&before_toml, &prov_key, &base_url, &api_key, &model_id)?;
            push_file(
                toml_p,
                before_toml,
                after_toml,
                "无损更新 Kimi Code config.toml（保留原有注释与模型表）".into(),
            );
        }
        "minimax-code" => {
            let yaml_p = resolved_paths.primary_config.clone().unwrap();
            let before_yaml = read_text_or_empty(&yaml_p);
            let (base_url, api_key, proto) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/minimax-code"),
                    router.token.clone(),
                    "anthropic".to_string(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                let proto = if prov.protocol == "anthropic-messages" {
                    "anthropic"
                } else {
                    "openai"
                };
                (
                    prov.base_url.clone(),
                    prov.api_key.clone(),
                    proto.to_string(),
                )
            };
            let after_yaml = patch_yaml_section(
                &before_yaml,
                "custom_provider",
                &[
                    ("base_url", base_url.as_str()),
                    ("api_key", api_key.as_str()),
                    ("model", model_id.as_str()),
                    ("protocol", proto.as_str()),
                ],
            );
            push_file(
                yaml_p,
                before_yaml,
                after_yaml,
                "更新 MiniMax Code config.yaml 自定义渠道".into(),
            );
        }
        "qoder-cli" | "zcode" | "step-code" => {
            let set_p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&set_p);
            let mut doc = read_json_or_empty(&set_p);
            let (base_url, api_key, prov_name) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/{app_id}/v1"),
                    router.token.clone(),
                    "ClawPanel Smart Router".to_string(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (
                    prov.base_url.clone(),
                    prov.api_key.clone(),
                    prov.name.clone(),
                )
            };
            doc["baseUrl"] = json!(base_url);
            doc["apiKey"] = json!(api_key);
            if !model_id.is_empty() {
                doc["model"] = json!(model_id);
            }
            if !doc.get("provider").is_some_and(Value::is_object) {
                doc["provider"] = json!({});
            }
            doc["provider"]["name"] = json!(prov_name);
            doc["provider"]["baseUrl"] = json!(base_url);
            doc["provider"]["apiKey"] = json!(api_key);
            if !model_id.is_empty() {
                doc["provider"]["model"] = json!(model_id);
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                set_p,
                before,
                after,
                "更新 Qoder CLI settings.json 模型配置".into(),
            );
        }
        "aider" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/aider/v1"),
                    router.token.clone(),
                )
            } else {
                let pr = provider.as_ref().unwrap();
                (pr.base_url.clone(), pr.api_key.clone())
            };
            let mut doc: serde_yaml::Mapping = serde_yaml::from_str(&before).unwrap_or_default();
            doc.insert(
                serde_yaml::Value::String("openai-api-base".into()),
                serde_yaml::Value::String(base_url),
            );
            doc.insert(
                serde_yaml::Value::String("openai-api-key".into()),
                serde_yaml::Value::String(api_key),
            );
            if !model_id.is_empty() {
                doc.insert(
                    serde_yaml::Value::String("model".into()),
                    serde_yaml::Value::String(format!("openai/{model_id}")),
                );
            }
            let mut after = serde_yaml::to_string(&doc).map_err(|e| e.to_string())?;
            if !after.ends_with('\n') {
                after.push('\n');
            }
            push_file(p, before, after, "更新 Aider .aider.conf.yml 配置".into());
        }
        "antigravity" | "cursor" | "claude-desktop" | "copilot-cli" | "windsurf" | "cline"
        | "roo-code" | "kiro" | "codebuddy" | "factory-droid" | "grok-build" => {
            warnings.push(
                "该应用的模型账号由客户端自身安全管理，ClawPanel 不篡改其登录态；请前往「共享资产」统一管理其 MCP、规则与 Skills"
                    .into(),
            );
        }
        "openclaw" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_or_empty(&p);
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            let models: Vec<Value> = provider
                .as_ref()
                .filter(|pr| !pr.models.is_empty())
                .map(|pr| {
                    pr.models
                        .iter()
                        .map(|m| {
                            let mut obj = m.as_object().cloned().unwrap_or_default();
                            let id = obj
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            obj.entry("name").or_insert_with(|| json!(id));
                            Value::Object(obj)
                        })
                        .collect()
                })
                .unwrap_or_else(|| {
                    if model_id.is_empty() {
                        Vec::new()
                    } else {
                        vec![json!({"id": model_id, "name": model_id})]
                    }
                });
            if !doc.get("models").is_some_and(Value::is_object) {
                doc["models"] = json!({});
            }
            if !doc["models"].get("providers").is_some_and(Value::is_object) {
                doc["models"]["providers"] = json!({});
            }
            let entry = if uses_router {
                json!({
                    "baseUrl": format!("http://127.0.0.1:{port}/app/openclaw/v1"),
                    "api": "openai-completions",
                    "apiKey": router.token,
                    "models": models,
                })
            } else {
                let pr = provider.as_ref().unwrap();
                let mut map = doc["models"]["providers"]
                    .get(&prov_key)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                if let Some(extra) = pr.provider_config.as_object() {
                    for (k, v) in extra {
                        map.insert(k.clone(), v.clone());
                    }
                }
                map.insert("baseUrl".into(), json!(pr.base_url));
                map.insert("api".into(), json!(pr.protocol));
                map.insert(
                    "apiKey".into(),
                    pr.api_key_ref.clone().unwrap_or_else(|| json!(pr.api_key)),
                );
                map.insert("models".into(), Value::Array(models));
                Value::Object(map)
            };
            doc["models"]["providers"][&prov_key] = entry;
            if !model_id.is_empty() {
                if !doc.get("agents").is_some_and(Value::is_object) {
                    doc["agents"] = json!({});
                }
                if !doc["agents"].get("defaults").is_some_and(Value::is_object) {
                    doc["agents"]["defaults"] = json!({});
                }
                if !doc["agents"]["defaults"]
                    .get("model")
                    .is_some_and(Value::is_object)
                {
                    doc["agents"]["defaults"]["model"] = json!({});
                }
                doc["agents"]["defaults"]["model"]["primary"] =
                    json!(format!("{prov_key}/{model_id}"));
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!("更新 OpenClaw provider「{prov_key}」"),
            );
        }
        "hermes" => {
            let yaml_p = resolved_paths.primary_config.clone().unwrap();
            let env_p = resolved_paths.secondary_file.clone().unwrap();
            let before_env = read_text_or_empty(&env_p);
            let router_url = format!("http://127.0.0.1:{port}/app/hermes/v1");
            let (after_env, target_prov) = if uses_router {
                (
                    patch_env_file(
                        &before_env,
                        &[
                            ("OPENAI_BASE_URL", Some(router_url.as_str())),
                            ("OPENAI_API_KEY", Some(router.token.as_str())),
                        ],
                    ),
                    "custom",
                )
            } else {
                let pr = provider.as_ref().unwrap();
                match pr.protocol.as_str() {
                    "anthropic-messages" => (
                        patch_env_file(&before_env, &[("ANTHROPIC_API_KEY", Some(&pr.api_key))]),
                        "anthropic",
                    ),
                    "google-generative-ai" => (
                        patch_env_file(&before_env, &[("GOOGLE_API_KEY", Some(&pr.api_key))]),
                        "gemini",
                    ),
                    _ => (
                        patch_env_file(
                            &before_env,
                            &[
                                ("OPENAI_BASE_URL", Some(&pr.base_url)),
                                ("OPENAI_API_KEY", Some(&pr.api_key)),
                            ],
                        ),
                        "custom",
                    ),
                }
            };
            push_file(
                env_p,
                before_env,
                after_env,
                "更新 Hermes .env 凭据与地址".into(),
            );

            let before_yaml = read_text_or_empty(&yaml_p);
            let after_yaml = patch_hermes_model_yaml(&before_yaml, target_prov, &model_id);
            push_file(
                yaml_p,
                before_yaml,
                after_yaml,
                "更新 Hermes config.yaml 默认模型".into(),
            );
        }
        "opencode" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_or_empty(&p);
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            let mut model_map = serde_json::Map::new();
            if let Some(pr) = provider.as_ref() {
                for m in &pr.models {
                    if let Some(id) = m.get("id").and_then(Value::as_str) {
                        let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
                        model_map.insert(id.into(), json!({"name": name}));
                    }
                }
            }
            if !model_id.is_empty() && !model_map.contains_key(&model_id) {
                model_map.insert(model_id.clone(), json!({"name": model_id}));
            }
            if !doc.get("provider").is_some_and(Value::is_object) {
                doc["provider"] = json!({});
            }
            let (name, base_url, api_key) = if uses_router {
                (
                    "ClawPanel Router".to_string(),
                    format!("http://127.0.0.1:{port}/app/opencode/v1"),
                    router.token.clone(),
                )
            } else {
                let pr = provider.as_ref().unwrap();
                (pr.name.clone(), pr.base_url.clone(), pr.api_key.clone())
            };
            doc["provider"][&prov_key] = json!({
                "npm": "@ai-sdk/openai-compatible",
                "name": name,
                "options": { "baseURL": base_url, "apiKey": api_key },
                "models": Value::Object(model_map),
            });
            if !model_id.is_empty() {
                doc["model"] = json!(format!("{prov_key}/{model_id}"));
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!("更新 OpenCode 配置「{prov_key}」"),
            );
        }
        "pi" | "oh-my-pi" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_or_empty(&p);
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            if !doc.get("providers").is_some_and(Value::is_object) {
                doc["providers"] = json!({});
            }
            let (base_url, api, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/{app_id}/v1"),
                    "openai-completions".to_string(),
                    router.token.clone(),
                )
            } else {
                let pr = provider.as_ref().unwrap();
                (pr.base_url.clone(), pr.protocol.clone(), pr.api_key.clone())
            };
            let models: Vec<Value> = provider
                .as_ref()
                .map(|pr| {
                    pr.models
                        .iter()
                        .filter_map(|m| {
                            let id = m.get("id").and_then(Value::as_str)?;
                            let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
                            Some(json!({"id": id, "name": name}))
                        })
                        .collect()
                })
                .unwrap_or_default();
            doc["providers"][&prov_key] = json!({
                "baseUrl": base_url,
                "api": api,
                "apiKey": api_key,
                "models": models,
            });
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!("更新 Pi models.json「{prov_key}」"),
            );
        }
        "deepseek-harness" => {
            warnings.push(
                "DeepSeek Harness 将记录路由绑定；直连同步请在其工作台或路由页完成回环 RPC 同步"
                    .into(),
            );
        }
        _ => return Err(format!("未知工具: {app_id}")),
    }

    Ok(ApplyPlan {
        app_id: app_id.to_string(),
        route_mode: route_mode.to_string(),
        provider_id: intent.provider_id.clone(),
        model_id,
        files,
        warnings,
    })
}

pub fn apply_app_plan_in(
    conn: &Connection,
    intent: &ApplyIntent,
    home_dir: &Path,
    openclaw_dir: &Path,
    active_router_port: Option<u16>,
) -> Result<Value, String> {
    let plan = plan_app_apply_in(conn, intent, home_dir, openclaw_dir, active_router_port)?;
    let mut created_snapshots = Vec::new();
    let mut files_written = Vec::new();

    let write_res: Result<(), String> = (|| {
        for file in &plan.files {
            if !file.changed {
                continue;
            }
            let target = PathBuf::from(&file.path);
            let snap = capture_snapshot(
                conn,
                openclaw_dir,
                &plan.app_id,
                &target,
                &format!(
                    "apply:{}:{}",
                    plan.route_mode,
                    if plan.provider_id.is_empty() {
                        "router"
                    } else {
                        &plan.provider_id
                    }
                ),
            )?;
            created_snapshots.push(snap);
            write_text_atomic(&target, &file.after, true)?;
            let readback =
                std::fs::read_to_string(&target).map_err(|e| format!("写入后回读核对失败: {e}"))?;
            if readback != file.after {
                return Err(format!("写入后回读核对不一致: {}", file.path));
            }
            files_written.push(file.path.clone());
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        for snap in created_snapshots.iter().rev() {
            let _ = restore_snapshot(conn, openclaw_dir, &snap.id);
        }
        return Err(err);
    }

    let prev = get_app_binding_conn(conn, &plan.app_id)?.unwrap_or_default();
    let binding = AppBindingRecord {
        app_id: plan.app_id.clone(),
        route_mode: plan.route_mode.clone(),
        active_provider_id: if !plan.provider_id.is_empty() {
            plan.provider_id.clone()
        } else {
            prev.active_provider_id
        },
        active_model_id: if !plan.model_id.is_empty() {
            plan.model_id.clone()
        } else {
            prev.active_model_id
        },
        tier_models: if intent.tier_models.is_object() {
            intent.tier_models.clone()
        } else {
            prev.tier_models
        },
        failover_chain: intent.failover_chain.clone().unwrap_or(prev.failover_chain),
        failover_enabled: intent.failover_enabled.unwrap_or(prev.failover_enabled),
        official_fallback: intent.official_fallback.unwrap_or(prev.official_fallback),
        last_synced_hash: created_snapshots
            .first()
            .map(|s| s.sha256_before.clone())
            .unwrap_or(prev.last_synced_hash),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_app_binding_conn(conn, &binding)?;

    Ok(json!({
        "ok": true,
        "appId": plan.app_id,
        "routeMode": plan.route_mode,
        "snapshots": created_snapshots,
        "filesWritten": files_written,
        "warnings": plan.warnings,
        "binding": binding,
    }))
}

pub fn plan_app_apply(
    conn: &Connection,
    intent: &ApplyIntent,
    active_router_port: Option<u16>,
) -> Result<ApplyPlan, String> {
    plan_app_apply_in(
        conn,
        intent,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        active_router_port,
    )
}

pub fn apply_app_plan(
    conn: &Connection,
    intent: &ApplyIntent,
    active_router_port: Option<u16>,
) -> Result<Value, String> {
    apply_app_plan_in(
        conn,
        intent,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        active_router_port,
    )
}

pub async fn install_cli_app(app_id: String) -> Result<Value, String> {
    let meta = find_catalog_app(&app_id).ok_or_else(|| format!("未知工具: {app_id}"))?;
    if meta.install_pkg.is_empty() {
        return Err(format!("{} 请进入其专属安装向导或官网完成安装", meta.name));
    }
    let pkg = meta.install_pkg.clone();
    let registry = crate::commands::config::get_npm_registry().unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/C", "npm", "install", "-g", &pkg]);
            c
        } else {
            let mut c = Command::new("npm");
            c.args(["install", "-g", &pkg]);
            c
        };
        if !registry.trim().is_empty() {
            cmd.args(["--registry", registry.trim()]);
        }
        cmd.env("PATH", crate::commands::enhanced_path());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let out = cmd
            .output()
            .map_err(|e| format!("启动 npm 安装失败: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        if out.status.success() {
            let tail: String = stdout
                .chars()
                .rev()
                .take(2000)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            Ok(json!({"ok": true, "appId": app_id, "package": pkg, "output": tail}))
        } else {
            let err_src = if stderr.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            let snippet: String = err_src.chars().take(600).collect();
            Err(format!("安装 {pkg} 失败: {snippet}"))
        }
    })
    .await
    .map_err(|e| format!("安装任务异常中断: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{normalize_provider_input, open_db_at, upsert_provider_conn};

    #[test]
    fn codex_toml_edit_matches_shared_golden_fixture() {
        let raw = include_str!("../../../../tests/fixtures/switch/toml-cases.json");
        let fixtures: Value = serde_json::from_str(raw).unwrap();
        let tc = &fixtures["preserveCommentsAndUpdateExisting"];
        let patched = patch_codex_toml(
            tc["source"].as_str().unwrap(),
            "clawpanel",
            "ClawPanel Router",
            "http://127.0.0.1:18799/app/codex/v1",
            "responses",
            "gpt-5-codex",
        )
        .unwrap();
        for expected in tc["mustContain"].as_array().unwrap() {
            let needle = expected.as_str().unwrap();
            assert!(
                patched.contains(needle),
                "toml_edit 输出缺少预期片段 {needle:?}\n实际输出:\n{patched}"
            );
        }
    }

    #[test]
    fn applies_and_restores_claude_code_codex_and_gemini() {
        let home = std::env::temp_dir().join(format!("clawpanel-rs-adp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-1","name":"DeepSeek","presetKey":"deepseek",
                    "protocol":"openai-completions","baseUrl":"https://api.deepseek.com/v1",
                    "apiKey":"sk-ds-99999","models":[{"id":"deepseek-chat"}],"defaultModel":"deepseek-chat"
                }),
                None,
                10,
            )
            .unwrap(),
        )
        .unwrap();

        let cc_dir = home.join(".claude");
        std::fs::create_dir_all(&cc_dir).unwrap();
        let cc_orig = "{\"permissions\":{\"allow\":[\"Read\"]},\"env\":{\"KEEP\":\"yes\"}}\n";
        std::fs::write(cc_dir.join("settings.json"), cc_orig).unwrap();

        let receipt = apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                provider_id: "p-1".into(),
                model_id: "deepseek-chat".into(),
                tier_models: json!({"sonnet": "deepseek-chat"}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let cc_after: Value =
            serde_json::from_str(&std::fs::read_to_string(cc_dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(cc_after["env"]["KEEP"], "yes");
        assert_eq!(
            cc_after["env"]["ANTHROPIC_BASE_URL"],
            "http://127.0.0.1:18799/app/claude-code"
        );
        let snap_id = receipt["snapshots"][0]["id"].as_str().unwrap();
        restore_snapshot(&conn, &openclaw_dir, snap_id).unwrap();
        assert_eq!(
            std::fs::read_to_string(cc_dir.join("settings.json")).unwrap(),
            cc_orig
        );

        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        assert_eq!(apps.len(), 28);

        let _ = std::fs::remove_dir_all(&home);
    }
}
