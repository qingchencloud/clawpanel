//! DeepLink 安全解析与确认导入器（Rust 桌面端）
//!
//! 同时支持 `clawpanel://v1/import?...` 与 `ccswitch://v1/import?...`（接轨 New API / Sub2API 一键导入生态）。
//! 强制两段式安全流程：`parse_deeplink` 只返回脱敏预览，经用户弹窗确认后再调用 `apply_deeplink` 落盘。

use super::adapters::{apply_app_plan_in, ApplyIntent};
use super::catalog::find_catalog_app;
use super::db::{
    api_key_mask, get_app_binding_conn, list_providers_private_conn, normalize_provider_input,
    upsert_app_binding_conn, upsert_provider_conn, AppBindingRecord,
};
use super::mcp::{normalize_mcp_input, save_mcp_server};
use super::prompts::save_prompt_preset;
use super::skills_hub::{create_custom_skill_in, install_repo_skill, CustomSkillInput};
use base64::Engine;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

fn parse_query_params(raw_query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in raw_query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = urlencoding::decode(&k.replace('+', "%20"))
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| k.to_string());
        let val = urlencoding::decode(&v.replace('+', "%20"))
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| v.to_string());
        map.insert(key, val);
    }
    map
}

fn decode_b64_utf8(raw: &str, field_name: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    // URLSearchParams/query 解码可能把未转义的 '+' 变为空格，优先尝试兼容还原
    let plus_restored = trimmed.replace(' ', "+");
    let candidates = [trimmed, plus_restored.as_str()];
    for cand in candidates {
        for engine in [
            &base64::engine::general_purpose::STANDARD,
            &base64::engine::general_purpose::STANDARD_NO_PAD,
            &base64::engine::general_purpose::URL_SAFE,
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        ] {
            if let Ok(bytes) = engine.decode(cand) {
                return String::from_utf8(bytes)
                    .map_err(|_| format!("{field_name} 不是有效 UTF-8"));
            }
        }
    }
    Err(format!("{field_name} 解码失败"))
}

fn parse_json_object_param(
    q: &HashMap<String, String>,
    key: &str,
    b64_key: &str,
) -> Result<Option<Value>, String> {
    let raw_str = if let Some(b64) = q.get(b64_key).filter(|s| !s.trim().is_empty()) {
        decode_b64_utf8(b64, b64_key)?
    } else if let Some(raw) = q.get(key).filter(|s| !s.trim().is_empty()) {
        raw.trim().to_string()
    } else {
        return Ok(None);
    };
    let val: Value =
        serde_json::from_str(&raw_str).map_err(|e| format!("{key} 参数 JSON 格式无效: {e}"))?;
    if !val.is_object() {
        return Err(format!("{key} 参数必须是 JSON 对象"));
    }
    Ok(Some(val))
}

fn normalize_app_hint_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for item in split_csv(raw) {
        let low = item.to_ascii_lowercase();
        let mapped = match low.as_str() {
            "claude" | "claudecode" | "claude_code" => "claude-code",
            "gemini" | "geminicli" | "gemini_cli" => "gemini-cli",
            "qwen" | "qwencode" | "qwen_code" => "qwen-code",
            "kimi" | "kimicode" | "kimi_code" => "kimi-code",
            "minimax" | "minimaxcode" | "minimax_code" => "minimax-code",
            "qoder" | "qodercli" | "qoder_cli" => "qoder-cli",
            "stepcode" | "step_code" => "step-code",
            "roo" | "roocode" | "roo_code" => "roo-code",
            "copilot" | "copilotcli" | "copilot_cli" => "copilot-cli",
            "claudedesktop" | "claude_desktop" => "claude-desktop",
            "ohmypi" | "oh_my_pi" => "oh-my-pi",
            "deepseek" | "dsh" | "deepseek_harness" => "deepseek-harness",
            _ => low.as_str(),
        };
        if find_catalog_app(mapped).is_some() && !out.iter().any(|s| s == mapped) {
            out.push(mapped.to_string());
        }
    }
    out
}

fn parse_bool_flag(raw: Option<&String>) -> bool {
    raw.map(|s| s.trim().to_ascii_lowercase())
        .is_some_and(|s| matches!(s.as_str(), "1" | "true" | "yes"))
}

fn split_csv(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn parse_deeplink(raw_url: &str) -> Result<Value, String> {
    let trimmed = raw_url.trim();
    if trimmed.len() > 32 * 1024 {
        return Err("深链接长度超过 32KB 安全上限".into());
    }
    let before_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let (scheme, rest) = before_frag
        .split_once("://")
        .ok_or_else(|| "无效的深链接格式".to_string())?;
    let scheme_low = scheme.to_ascii_lowercase();
    if scheme_low != "clawpanel" && scheme_low != "ccswitch" {
        return Err(format!(
            "不支持的协议头 `{scheme}`，仅允许 clawpanel:// 或 ccswitch://"
        ));
    }
    let (path_part, query_part) = rest
        .split_once('?')
        .ok_or_else(|| "缺少查询参数".to_string())?;
    if !path_part.contains("import") {
        return Err("仅支持 v1/import 导入路径".into());
    }
    let q = parse_query_params(query_part);
    let resource = q
        .get("resource")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "provider".into());

    match resource.as_str() {
        "provider" => {
            let name = q
                .get("name")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少渠道名称 (name)".to_string())?;
            let base_url = q
                .get("endpoint")
                .or_else(|| q.get("baseUrl"))
                .or_else(|| q.get("url"))
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .unwrap_or_default();
            if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
                return Err("渠道接口地址必须以 http:// 或 https:// 开头".into());
            }
            let api_key = q
                .get("apiKey")
                .or_else(|| q.get("key"))
                .cloned()
                .unwrap_or_default();
            let protocol = q
                .get("protocol")
                .or_else(|| q.get("apiType"))
                .cloned()
                .unwrap_or_else(|| "openai-completions".into());
            let model = q.get("model").cloned().unwrap_or_default();
            let app_hint = q.get("app").cloned().unwrap_or_default();
            let hint_apps = normalize_app_hint_list(&app_hint);
            let auto_apply = parse_bool_flag(q.get("apply")) || parse_bool_flag(q.get("enabled"));
            Ok(json!({
                "scheme": scheme_low,
                "resource": "provider",
                "summary": format!("导入模型渠道「{name}」({base_url})"),
                "preview": {
                    "name": name,
                    "baseUrl": base_url,
                    "protocol": protocol,
                    "apiKeyMask": api_key_mask(&api_key),
                    "hasApiKey": !api_key.trim().is_empty(),
                    "model": model,
                    "appHint": app_hint,
                    "appHints": hint_apps,
                    "autoApply": auto_apply,
                },
                "payload": {
                    "name": name,
                    "baseUrl": base_url,
                    "protocol": protocol,
                    "apiKey": api_key,
                    "defaultModel": model,
                    "models": if model.is_empty() { json!([]) } else { json!([{ "id": model }]) },
                    "presetKey": q.get("preset").cloned().unwrap_or_default(),
                    "appHint": app_hint,
                    "appHints": hint_apps,
                    "autoApply": auto_apply,
                }
            }))
        }
        "mcp" => {
            let name = q
                .get("name")
                .or_else(|| q.get("id"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少 MCP 名称或 ID".to_string())?;
            let id = q.get("id").cloned().unwrap_or_else(|| name.clone());
            let transport = q
                .get("transport")
                .cloned()
                .unwrap_or_else(|| "stdio".into());
            let command = q.get("command").cloned().unwrap_or_default();
            let url = q.get("url").cloned().unwrap_or_default();
            let args = q.get("args").map(|s| split_csv(s)).unwrap_or_default();
            let apps = q.get("apps").map(|s| split_csv(s)).unwrap_or_default();
            let env_obj = parse_json_object_param(&q, "env", "envB64")?;
            let headers_obj = parse_json_object_param(&q, "headers", "headersB64")?;
            let mut payload = json!({
                "id": id,
                "name": name,
                "transport": transport,
                "command": command,
                "args": args,
                "url": url,
                "enabledApps": apps,
                "description": q.get("description").cloned().unwrap_or_default(),
            });
            if let Some(env) = env_obj {
                payload["env"] = env;
            }
            if let Some(headers) = headers_obj {
                payload["headers"] = headers;
            }
            let normalized = normalize_mcp_input(&payload, None)?;
            Ok(json!({
                "scheme": scheme_low,
                "resource": "mcp",
                "summary": format!("导入 MCP 服务器「{}」({})", normalized.name, normalized.transport),
                "preview": {
                    "id": normalized.id,
                    "name": normalized.name,
                    "transport": normalized.transport,
                    "command": normalized.command,
                    "args": normalized.args,
                    "url": normalized.url,
                    "env": normalized.env,
                    "headers": normalized.headers,
                    "enabledApps": normalized.enabled_apps,
                },
                "payload": payload,
            }))
        }
        "prompt" => {
            let name = q
                .get("name")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少 Prompt 名称".to_string())?;
            let content = if let Some(b64) = q.get("contentB64").filter(|s| !s.is_empty()) {
                decode_b64_utf8(b64, "contentB64")?
            } else {
                q.get("content").cloned().unwrap_or_default()
            };
            let apps = q.get("apps").map(|s| split_csv(s)).unwrap_or_default();
            Ok(json!({
                "scheme": scheme_low,
                "resource": "prompt",
                "summary": format!("导入全局 Prompt 预设「{name}」({} 字符)", content.len()),
                "preview": {
                    "name": name,
                    "chars": content.len(),
                    "snippet": content.chars().take(200).collect::<String>(),
                    "targetApps": apps,
                },
                "payload": {
                    "name": name,
                    "description": q.get("description").cloned().unwrap_or_else(|| format!("通过 {scheme_low}:// 导入")),
                    "content": content,
                    "targetApps": apps,
                }
            }))
        }
        "skill" => {
            let repo = q
                .get("repo")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let directory = q
                .get("directory")
                .or_else(|| q.get("subpath"))
                .or_else(|| q.get("skillDir"))
                .map(|s| s.trim().trim_matches('/').to_string())
                .unwrap_or_default();
            let branch = q
                .get("branch")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "main".into());
            let dir_tail = directory.rsplit('/').next().filter(|s| !s.is_empty());
            let repo_tail = repo.rsplit('/').next().filter(|s| !s.is_empty());
            let slug = q
                .get("slug")
                .or_else(|| q.get("name"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| dir_tail.map(str::to_string))
                .or_else(|| repo_tail.map(str::to_string))
                .ok_or_else(|| "缺少 Skill 标识 (slug)".to_string())?;
            let name = q
                .get("name")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| slug.clone());
            let content = if let Some(b64) = q.get("contentB64").filter(|s| !s.trim().is_empty()) {
                decode_b64_utf8(b64, "contentB64")?
            } else {
                q.get("content").cloned().unwrap_or_default()
            };
            let apps = q.get("apps").map(|s| split_csv(s)).unwrap_or_default();
            Ok(json!({
                "scheme": scheme_low,
                "resource": "skill",
                "summary": format!("导入 Skill「{name}」({slug})"),
                "preview": {
                    "slug": slug,
                    "name": name,
                    "repo": repo,
                    "directory": directory,
                    "branch": branch,
                    "enabledApps": apps,
                },
                "payload": {
                    "slug": slug,
                    "name": name,
                    "description": q.get("description").cloned().unwrap_or_default(),
                    "content": content,
                    "repo": repo,
                    "directory": directory,
                    "branch": branch,
                    "enabledApps": apps,
                }
            }))
        }
        other => Err(format!("不支持的导入资源类型: {other}")),
    }
}

fn apply_provider_app_hints(
    conn: &Connection,
    payload: &Value,
    provider_id: &str,
    default_model: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Vec<Value>, String> {
    let hints: Vec<String> = payload["appHints"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let auto_apply = payload["autoApply"].as_bool().unwrap_or(false);
    let mut applied = Vec::new();
    for app_id in hints {
        let prev = get_app_binding_conn(conn, &app_id)?.unwrap_or_else(|| AppBindingRecord {
            app_id: app_id.clone(),
            route_mode: "direct".into(),
            failover_enabled: true,
            ..Default::default()
        });
        let target_model = if !default_model.trim().is_empty() {
            default_model.trim().to_string()
        } else {
            prev.active_model_id.clone()
        };
        if auto_apply {
            let receipt = apply_app_plan_in(
                conn,
                &ApplyIntent {
                    app_id: app_id.clone(),
                    route_mode: if prev.route_mode == "router" || prev.route_mode == "aggregate" {
                        prev.route_mode.clone()
                    } else {
                        "direct".into()
                    },
                    provider_id: provider_id.to_string(),
                    model_id: target_model.clone(),
                    tier_models: prev.tier_models.clone(),
                    failover_chain: None,
                    failover_enabled: None,
                    official_fallback: None,
                },
                home_dir,
                openclaw_dir,
                None,
            )?;
            applied.push(receipt);
        } else {
            let next = AppBindingRecord {
                app_id: app_id.clone(),
                active_provider_id: provider_id.to_string(),
                active_model_id: target_model,
                updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                ..prev
            };
            upsert_app_binding_conn(conn, &next)?;
            applied.push(json!({ "appId": app_id, "bound": true }));
        }
    }
    Ok(applied)
}

pub fn apply_deeplink_in(
    conn: &Connection,
    raw_url: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let parsed = parse_deeplink(raw_url)?;
    let resource = parsed["resource"].as_str().unwrap_or("");
    let payload = &parsed["payload"];
    match resource {
        "provider" => {
            let next_priority = (list_providers_private_conn(conn)?.len() as i64 + 1) * 10;
            let rec = normalize_provider_input(payload, None, next_priority)?;
            upsert_provider_conn(conn, &rec)?;
            let hinted = apply_provider_app_hints(
                conn,
                payload,
                &rec.id,
                &rec.default_model,
                home_dir,
                openclaw_dir,
            )?;
            Ok(json!({
                "ok": true,
                "resource": "provider",
                "result": super::db::sanitize_provider_for_read(&rec),
                "appHintsApplied": hinted,
            }))
        }
        "mcp" => {
            let res = save_mcp_server(conn, payload, false)?;
            Ok(json!({ "ok": true, "resource": "mcp", "result": res }))
        }
        "prompt" => {
            let res = save_prompt_preset(conn, payload)?;
            Ok(json!({ "ok": true, "resource": "prompt", "result": res }))
        }
        "skill" => {
            let repo = payload["repo"].as_str().unwrap_or("").trim();
            if !repo.is_empty() {
                return Err("包含 GitHub repo 的 Skill 导入请通过异步入口执行".into());
            }
            let enabled: Vec<String> = payload["enabledApps"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let res = create_custom_skill_in(
                conn,
                &CustomSkillInput {
                    slug_raw: payload["slug"].as_str().unwrap_or(""),
                    name: payload["name"].as_str().unwrap_or(""),
                    description: payload["description"].as_str().unwrap_or(""),
                    content: payload["content"].as_str().unwrap_or(""),
                    enabled_apps: &enabled,
                },
                home_dir,
                openclaw_dir,
            )?;
            Ok(json!({ "ok": true, "resource": "skill", "result": res }))
        }
        other => Err(format!("不支持的资源类型: {other}")),
    }
}

pub async fn apply_deeplink_async(
    raw_url: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let parsed = parse_deeplink(raw_url)?;
    if parsed["resource"].as_str() == Some("skill") {
        let payload = &parsed["payload"];
        let repo_full = payload["repo"].as_str().unwrap_or("").trim();
        if !repo_full.is_empty() {
            let (owner, repo) = repo_full
                .split_once('/')
                .map(|(o, r)| (o.trim(), r.trim()))
                .filter(|(o, r)| !o.is_empty() && !r.is_empty())
                .ok_or_else(|| format!("无效的 GitHub 仓库格式: {repo_full}"))?;
            let branch = payload["branch"].as_str().unwrap_or("main");
            let directory = payload["directory"].as_str().unwrap_or("");
            let enabled: Vec<String> = payload["enabledApps"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let res = install_repo_skill(owner, repo, branch, directory, &enabled).await?;
            return Ok(json!({ "ok": true, "resource": "skill", "result": res }));
        }
    }
    let conn = super::db::open_default_db()?;
    apply_deeplink_in(&conn, raw_url, home_dir, openclaw_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deeplink_matches_shared_golden_fixture() {
        let raw = include_str!("../../../../tests/fixtures/switch/deeplink-cases.json");
        let fx: Value = serde_json::from_str(raw).unwrap();

        let p = parse_deeplink(fx["validProviderCcSwitch"]["url"].as_str().unwrap()).unwrap();
        assert_eq!(p["scheme"], fx["validProviderCcSwitch"]["expectedScheme"]);
        assert_eq!(
            p["resource"],
            fx["validProviderCcSwitch"]["expectedResource"]
        );
        assert_eq!(
            p["preview"]["name"],
            fx["validProviderCcSwitch"]["expectedName"]
        );
        assert_eq!(
            p["preview"]["baseUrl"],
            fx["validProviderCcSwitch"]["expectedBaseUrl"]
        );

        let m = parse_deeplink(fx["validMcpClawPanel"]["url"].as_str().unwrap()).unwrap();
        assert_eq!(m["scheme"], fx["validMcpClawPanel"]["expectedScheme"]);
        assert_eq!(m["preview"]["id"], fx["validMcpClawPanel"]["expectedId"]);

        for bad in fx["invalidUrls"].as_array().unwrap() {
            assert!(
                parse_deeplink(bad.as_str().unwrap()).is_err(),
                "应拒绝非法深链接: {bad}"
            );
        }
    }

    #[test]
    fn supports_url_safe_base64_fragment_mcp_env_headers_and_app_hint_apply() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-dl-test-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();
        let conn = super::super::db::open_db_at(&openclaw).unwrap();

        let content_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("你好?+=/世界");
        let p = parse_deeplink(&format!(
            "ccswitch://v1/import?resource=prompt&name=Hint+Test&contentB64={content_b64}#frag"
        ))
        .unwrap();
        assert_eq!(p["payload"]["content"], "你好?+=/世界");

        let env_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"TOKEN":"abc"}"#);
        let m = parse_deeplink(&format!(
            "clawpanel://v1/import?resource=mcp&name=srv1&command=npx&envB64={env_b64}#sec"
        ))
        .unwrap();
        assert_eq!(m["preview"]["env"]["TOKEN"], "abc");

        let applied = apply_deeplink_in(
            &conn,
            "ccswitch://v1/import?resource=provider&name=DeepLinkProv&endpoint=https://api.example.com/v1&apiKey=sk-123&model=claude-sonnet-4-5&app=claude&apply=true#done",
            &home,
            &openclaw,
        )
        .unwrap();
        assert_eq!(applied["ok"], true);
        let binding = get_app_binding_conn(&conn, "claude-code").unwrap().unwrap();
        assert_eq!(binding.active_model_id, "claude-sonnet-4-5");
        assert!(home.join(".claude").join("settings.json").is_file());

        let _ = std::fs::remove_dir_all(&home);
    }
}
