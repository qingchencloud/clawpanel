//! Milestone 5：厂商预设目录、一键拉取上游模型、多端点并行测速、安全声明式余额查询与全局出站代理（Rust 桌面端）

use super::db::{
    build_http_client_with_proxy, get_outbound_proxy_conn, get_provider_private_conn,
    set_meta_json_conn, upsert_provider_conn,
};
use futures_util::future::join_all;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::time::Instant;

const PRESETS_JSON: &str = include_str!("../../../../scripts/switch/provider-presets.json");

pub fn provider_presets_doc() -> Value {
    serde_json::from_str(PRESETS_JSON)
        .unwrap_or_else(|_| json!({ "presets": [], "balanceTemplates": [] }))
}

/// 读取或保存全局出站代理
pub fn get_outbound_proxy(conn: &Connection) -> Result<Value, String> {
    get_outbound_proxy_conn(conn)
}

pub fn save_outbound_proxy(conn: &Connection, cfg: &Value) -> Result<Value, String> {
    let enabled = cfg.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let url = cfg
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let no_proxy = cfg
        .get("noProxy")
        .and_then(Value::as_str)
        .unwrap_or("localhost,127.0.0.1,::1")
        .trim()
        .to_string();
    if enabled {
        if url.is_empty() {
            return Err("启用出站代理时必须填写代理地址（如 http://127.0.0.1:7890）".into());
        }
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(
                "出站代理地址必须以 http:// 或 https:// 开头（例如 http://127.0.0.1:7890）".into(),
            );
        }
    }
    let normalized = json!({
        "enabled": enabled,
        "url": url,
        "noProxy": no_proxy,
    });
    set_meta_json_conn(conn, "outbound_proxy", &normalized)?;
    Ok(normalized)
}

fn resolve_credentials(
    conn: &Connection,
    req: &Value,
) -> Result<(String, String, String, Option<super::db::ProviderRecord>), String> {
    let provider_id = req
        .get("providerId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let saved = if !provider_id.is_empty() {
        get_provider_private_conn(conn, provider_id)?
    } else {
        None
    };
    let base_url = req
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| saved.as_ref().map(|p| p.base_url.clone()))
        .unwrap_or_default();
    let api_key_raw = req
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let api_key = if super::db::is_keep_sentinel(api_key_raw) {
        saved
            .as_ref()
            .map(|p| p.api_key.clone())
            .unwrap_or_default()
    } else {
        api_key_raw.to_string()
    };
    let protocol = req
        .get("protocol")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(super::db::normalize_protocol)
        .or_else(|| saved.as_ref().map(|p| p.protocol.clone()))
        .unwrap_or_else(|| "openai-completions".into());
    if base_url.is_empty() {
        return Err("请先填写或选择一个有效的 Base URL".into());
    }
    Ok((
        base_url.trim_end_matches('/').to_string(),
        api_key,
        protocol,
        saved,
    ))
}

/// 一键从上游拉取可用模型列表（兼容 OpenAI / Anthropic / Gemini）
pub async fn fetch_provider_models(req: &Value) -> Result<Value, String> {
    let (base_url, api_key, protocol, client) = {
        let conn = super::db::open_default_db()?;
        let (b, k, p, _) = resolve_credentials(&conn, req)?;
        let c = build_http_client_with_proxy(&conn, 20)?;
        (b, k, p, c)
    };

    let (url, mut builder) = match protocol.as_str() {
        "google-generative-ai" => {
            let u = if api_key.is_empty() {
                format!("{base_url}/models")
            } else {
                format!("{base_url}/models?key={}", urlencoding::encode(&api_key))
            };
            (u.clone(), client.get(&u))
        }
        "anthropic-messages" => {
            let u = if base_url.ends_with("/v1") {
                format!("{base_url}/models")
            } else {
                format!("{base_url}/v1/models")
            };
            let mut b = client.get(&u).header("anthropic-version", "2023-06-01");
            if !api_key.is_empty() {
                b = b.header("x-api-key", &api_key);
            }
            (u, b)
        }
        _ => {
            let u = format!("{base_url}/models");
            let mut b = client.get(&u);
            if !api_key.is_empty() {
                b = b.bearer_auth(&api_key);
            }
            (u, b)
        }
    };
    builder = builder.header("accept", "application/json");

    let started = Instant::now();
    let resp = builder
        .send()
        .await
        .map_err(|e| format!("拉取上游模型失败 ({url}): {e}"))?;
    let status = resp.status().as_u16();
    let latency_ms = started.elapsed().as_millis() as u64;
    let body_text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        let preview: String = body_text.chars().take(240).collect();
        return Err(format!("上游返回 HTTP {status}: {preview}"));
    }

    let doc: Value =
        serde_json::from_str(&body_text).map_err(|e| format!("解析模型列表 JSON 失败: {e}"))?;
    let mut ids = BTreeSet::new();
    let arr = doc
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| doc.get("models").and_then(Value::as_array));
    if let Some(items) = arr {
        for item in items {
            let raw_id = item
                .get("id")
                .and_then(Value::as_str)
                .or_else(|| item.get("name").and_then(Value::as_str))
                .or_else(|| item.as_str())
                .unwrap_or("")
                .trim();
            if raw_id.is_empty() {
                continue;
            }
            let cleaned = raw_id.strip_prefix("models/").unwrap_or(raw_id).to_string();
            if !cleaned.is_empty() {
                ids.insert(cleaned);
            }
        }
    }

    let models: Vec<Value> = ids.into_iter().map(|id| json!({ "id": id })).collect();
    Ok(json!({
        "ok": true,
        "endpoint": url,
        "status": status,
        "latencyMs": latency_ms,
        "count": models.len(),
        "models": models,
    }))
}

/// 单渠道多端点并行延迟测速优选
pub async fn test_provider_endpoints(req: &Value) -> Result<Value, String> {
    let (primary_url, api_key, protocol, client) = {
        let conn = super::db::open_default_db()?;
        let (b, k, p, _) = resolve_credentials(&conn, req)?;
        let c = build_http_client_with_proxy(&conn, 12)?;
        (b, k, p, c)
    };

    let mut urls: Vec<(String, String)> = Vec::new();
    if let Some(list) = req.get("endpoints").and_then(Value::as_array) {
        for (i, item) in list.iter().enumerate() {
            let (u, label) = if let Some(s) = item.as_str() {
                (s.trim().to_string(), format!("线路 {}", i + 1))
            } else {
                (
                    item.get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                    item.get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                )
            };
            if !u.is_empty() && !urls.iter().any(|(ex, _)| ex == &u) {
                urls.push((
                    u.trim_end_matches('/').to_string(),
                    if label.is_empty() {
                        format!("线路 {}", i + 1)
                    } else {
                        label
                    },
                ));
            }
        }
    }
    if urls.is_empty() {
        urls.push((primary_url, "主端点".into()));
    }

    let tasks = urls.into_iter().map(|(base, label)| {
        let client = client.clone();
        let api_key = api_key.clone();
        let protocol = protocol.clone();
        async move {
            let probe_url = match protocol.as_str() {
                "google-generative-ai" => {
                    if api_key.is_empty() {
                        format!("{base}/models")
                    } else {
                        format!("{base}/models?key={}", urlencoding::encode(&api_key))
                    }
                }
                "anthropic-messages" => {
                    if base.ends_with("/v1") {
                        format!("{base}/models")
                    } else {
                        format!("{base}/v1/models")
                    }
                }
                _ => format!("{base}/models"),
            };
            let mut b = client.get(&probe_url);
            if protocol == "anthropic-messages" {
                b = b.header("anthropic-version", "2023-06-01");
                if !api_key.is_empty() {
                    b = b.header("x-api-key", &api_key);
                }
            } else if protocol != "google-generative-ai" && !api_key.is_empty() {
                b = b.bearer_auth(&api_key);
            }
            let started = Instant::now();
            match b.send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let latency = started.elapsed().as_millis() as u64;
                    // 2xx / 401 / 403 / 404（部分中转无 /models）至少证明网络连通；2xx 为健康
                    let ok = (200..400).contains(&status);
                    json!({
                        "url": base,
                        "label": label,
                        "ok": ok,
                        "reachable": status < 500,
                        "status": status,
                        "latencyMs": latency,
                        "error": if ok { "" } else { "HTTP 非 2xx" },
                    })
                }
                Err(e) => json!({
                    "url": base,
                    "label": label,
                    "ok": false,
                    "reachable": false,
                    "status": 0,
                    "latencyMs": started.elapsed().as_millis() as u64,
                    "error": e.to_string(),
                }),
            }
        }
    });

    let mut results = join_all(tasks).await;
    results.sort_by_key(|r| {
        let ok_rank = if r["ok"].as_bool().unwrap_or(false) {
            0
        } else if r["reachable"].as_bool().unwrap_or(false) {
            1
        } else {
            2
        };
        (ok_rank, r["latencyMs"].as_u64().unwrap_or(u64::MAX))
    });
    let fastest_url = results
        .first()
        .filter(|r| r["reachable"].as_bool().unwrap_or(false))
        .and_then(|r| r["url"].as_str())
        .unwrap_or("")
        .to_string();

    Ok(json!({
        "results": results,
        "fastestUrl": fastest_url,
    }))
}

/// 按点分路径安全提取 JSON 数值/字符串（如 `balance_infos.0.total_balance`），绝不使用 eval
pub fn extract_json_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let p = path.trim();
    if p.is_empty() {
        return None;
    }
    let mut cur = root;
    for seg in p.split('.') {
        if let Ok(idx) = seg.parse::<usize>() {
            cur = cur.get(idx)?;
        } else {
            cur = cur.get(seg)?;
        }
    }
    Some(cur)
}

fn value_as_f64(v: Option<&Value>) -> Option<f64> {
    let val = v?;
    if let Some(f) = val.as_f64() {
        return Some(f);
    }
    if let Some(s) = val.as_str() {
        return s.trim().parse::<f64>().ok();
    }
    None
}

fn extract_origin(base_url: &str) -> String {
    if let Some(scheme_end) = base_url.find("://") {
        let rest = &base_url[scheme_end + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        format!("{}{}", &base_url[..scheme_end + 3], &rest[..host_end])
    } else {
        base_url.trim_end_matches('/').to_string()
    }
}

/// 安全声明式余额 / 额度查询（内置常见厂商/中转模板 + 自定义 JSON 路径）
pub async fn query_provider_balance(req: &Value) -> Result<Value, String> {
    let (base_url, api_key, mut saved_opt, client) = {
        let conn = super::db::open_default_db()?;
        let (b, k, _, s) = resolve_credentials(&conn, req)?;
        let c = build_http_client_with_proxy(&conn, 15)?;
        (b, k, s, c)
    };
    if api_key.is_empty() {
        return Err("查询余额需要已配置的 API Key".into());
    }
    let presets_doc = provider_presets_doc();
    let templates = presets_doc
        .get("balanceTemplates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let cfg_override = req
        .get("balanceConfig")
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| {
            saved_opt
                .as_ref()
                .and_then(|p| p.provider_config.get("balanceConfig"))
                .cloned()
        })
        .unwrap_or_else(|| json!({}));

    let template_id = req
        .get("templateId")
        .and_then(Value::as_str)
        .or_else(|| cfg_override.get("templateId").and_then(Value::as_str))
        .unwrap_or("openai-billing-standard")
        .trim();

    let tpl = templates
        .iter()
        .find(|t| t["id"].as_str() == Some(template_id))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let origin = extract_origin(&base_url);
    let url_tpl = cfg_override
        .get("customUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| tpl.get("urlTemplate").and_then(Value::as_str))
        .unwrap_or("");
    if url_tpl.is_empty() {
        return Err("请填写余额查询接口 URL 或选择内置模板".into());
    }
    let primary_url = url_tpl
        .replace("{{origin}}", &origin)
        .replace("{{baseUrl}}", &base_url);
    let auth_mode = cfg_override
        .get("authMode")
        .and_then(Value::as_str)
        .or_else(|| tpl.get("authMode").and_then(Value::as_str))
        .unwrap_or("bearer");

    let apply_auth = |b: reqwest::RequestBuilder| -> reqwest::RequestBuilder {
        match auth_mode {
            "x-api-key" => b.header("x-api-key", &api_key),
            _ => b.bearer_auth(&api_key),
        }
    };

    let resp = apply_auth(
        client
            .get(&primary_url)
            .header("accept", "application/json"),
    )
    .send()
    .await
    .map_err(|e| format!("余额请求失败: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        let snippet: String = text.chars().take(180).collect();
        return Err(format!("余额接口返回 HTTP {status}: {snippet}"));
    }
    let doc: Value =
        serde_json::from_str(&text).map_err(|e| format!("余额接口返回非 JSON: {e}"))?;

    let mut secondary_doc: Option<Value> = None;
    if let Some(sec_tpl) = tpl
        .get("secondaryUrlTemplate")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let sec_url = sec_tpl
            .replace("{{origin}}", &origin)
            .replace("{{baseUrl}}", &base_url);
        if let Ok(sr) = apply_auth(client.get(&sec_url).header("accept", "application/json"))
            .send()
            .await
        {
            if sr.status().is_success() {
                if let Ok(st) = sr.text().await {
                    secondary_doc = serde_json::from_str(&st).ok();
                }
            }
        }
    }

    let balance_path = cfg_override
        .get("balancePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| tpl.get("balancePath").and_then(Value::as_str))
        .unwrap_or("");
    let total_path = cfg_override
        .get("totalPath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| tpl.get("totalPath").and_then(Value::as_str))
        .unwrap_or("");
    let used_path = cfg_override
        .get("usedPath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| tpl.get("usedPath").and_then(Value::as_str))
        .unwrap_or("");
    let used_scale = tpl.get("usedScale").and_then(Value::as_f64).unwrap_or(1.0);

    let total = value_as_f64(extract_json_path(&doc, total_path));
    let used_raw = secondary_doc
        .as_ref()
        .and_then(|sd| value_as_f64(extract_json_path(sd, used_path)))
        .or_else(|| value_as_f64(extract_json_path(&doc, used_path)));
    let used = used_raw.map(|u| u * used_scale);
    let remaining =
        value_as_f64(extract_json_path(&doc, balance_path)).or_else(|| match (total, used) {
            (Some(t), Some(u)) => Some((t - u).max(0.0)),
            (Some(t), None) => Some(t),
            _ => None,
        });

    let currency = tpl
        .get("currencyPath")
        .and_then(Value::as_str)
        .and_then(|cp| extract_json_path(&doc, cp))
        .and_then(Value::as_str)
        .or_else(|| cfg_override.get("currency").and_then(Value::as_str))
        .or_else(|| tpl.get("currency").and_then(Value::as_str))
        .unwrap_or("USD")
        .to_string();

    let sym = if currency == "CNY" { "¥" } else { "$" };
    let summary = match (remaining, total) {
        (Some(r), Some(t)) => format!("{sym}{r:.2} / {sym}{t:.2}"),
        (Some(r), None) => format!("{sym}{r:.2}"),
        (None, Some(t)) => format!("总额 {sym}{t:.2}"),
        _ => "已查询（未匹配数值路径）".into(),
    };
    let checked_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let snapshot = json!({
        "ok": true,
        "templateId": template_id,
        "remaining": remaining.map(|v| (v * 10000.0).round() / 10000.0),
        "used": used.map(|v| (v * 10000.0).round() / 10000.0),
        "total": total.map(|v| (v * 10000.0).round() / 10000.0),
        "currency": currency,
        "summary": summary,
        "checkedAt": checked_at,
    });

    if let Some(ref mut prov) = saved_opt {
        if !prov.provider_config.is_object() {
            prov.provider_config = json!({});
        }
        prov.provider_config["balanceSnapshot"] = snapshot.clone();
        if let Ok(conn) = super::db::open_default_db() {
            let _ = upsert_provider_conn(&conn, prov);
        }
    }

    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_and_json_path_extractor_work() {
        let doc = provider_presets_doc();
        let presets = doc["presets"].as_array().unwrap();
        assert_eq!(presets.len(), 5);
        assert_eq!(doc["officialChannel"]["id"], "clawpanel-official");
        let templates = doc["balanceTemplates"].as_array().unwrap();
        assert_eq!(templates.len(), 2);

        let sample = json!({
            "balance_infos": [{ "currency": "CNY", "total_balance": "42.75" }]
        });
        assert_eq!(
            value_as_f64(extract_json_path(&sample, "balance_infos.0.total_balance")),
            Some(42.75)
        );
        assert_eq!(
            extract_json_path(&sample, "balance_infos.0.currency").and_then(Value::as_str),
            Some("CNY")
        );
    }
}
