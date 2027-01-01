//! DeepLink 安全解析与确认导入器（Rust 桌面端）
//!
//! 同时支持 `clawpanel://v1/import?...` 与 `ccswitch://v1/import?...`（接轨 New API / Sub2API 一键导入生态）。
//! 强制两段式安全流程：`parse_deeplink` 只返回脱敏预览，经用户弹窗确认后再调用 `apply_deeplink` 落盘。

use super::db::{
    api_key_mask, list_providers_private_conn, normalize_provider_input, upsert_provider_conn,
};
use super::mcp::{normalize_mcp_input, save_mcp_server};
use super::prompts::save_prompt_preset;
use super::skills_hub::{create_custom_skill_in, CustomSkillInput};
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
        let key = urlencoding::decode(k)
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| k.to_string());
        let val = urlencoding::decode(&v.replace('+', "%20"))
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| v.to_string());
        map.insert(key, val);
    }
    map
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
    let (scheme, rest) = trimmed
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
                },
                "payload": {
                    "name": name,
                    "baseUrl": base_url,
                    "protocol": protocol,
                    "apiKey": api_key,
                    "defaultModel": model,
                    "models": if model.is_empty() { json!([]) } else { json!([{ "id": model }]) },
                    "presetKey": q.get("preset").cloned().unwrap_or_default(),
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
            let payload = json!({
                "id": id,
                "name": name,
                "transport": transport,
                "command": command,
                "args": args,
                "url": url,
                "enabledApps": apps,
                "description": q.get("description").cloned().unwrap_or_default(),
            });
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
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .map_err(|_| "contentB64 解码失败".to_string())?;
                String::from_utf8(bytes).map_err(|_| "contentB64 不是有效 UTF-8".to_string())?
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
            let slug = q
                .get("slug")
                .or_else(|| q.get("name"))
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少 Skill 标识 (slug)".to_string())?;
            let name = q.get("name").cloned().unwrap_or_else(|| slug.clone());
            let content = q.get("content").cloned().unwrap_or_default();
            let apps = q.get("apps").map(|s| split_csv(s)).unwrap_or_default();
            Ok(json!({
                "scheme": scheme_low,
                "resource": "skill",
                "summary": format!("导入 Skill「{name}」({slug})"),
                "preview": {
                    "slug": slug,
                    "name": name,
                    "enabledApps": apps,
                },
                "payload": {
                    "slug": slug,
                    "name": name,
                    "description": q.get("description").cloned().unwrap_or_default(),
                    "content": content,
                    "enabledApps": apps,
                }
            }))
        }
        other => Err(format!("不支持的导入资源类型: {other}")),
    }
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
            Ok(json!({
                "ok": true,
                "resource": "provider",
                "result": super::db::sanitize_provider_for_read(&rec),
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
}
