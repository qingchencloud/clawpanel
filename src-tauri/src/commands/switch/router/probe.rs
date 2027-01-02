//! 渠道并发延迟测速与 1-Token 真实流式健康检查（Rust 桌面端）

use super::rectifier::{detect_fake_200_in_sse_chunk, sanitize_error_text};
use super::wire_codec::Utf8StreamDecoder;
use crate::commands::switch::db::{
    get_provider_private_conn, open_db_at, open_default_db, ProviderRecord,
};
use crate::commands::switch::presets_net::{
    get_cached_http_client, get_cached_http_client_for_proxy, resolve_official_provider,
    resolve_provider_api_key, validate_outbound_url,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, Instant};

fn map_wire_protocol(raw: &str) -> &'static str {
    match raw {
        "anthropic-messages" => "anthropic-messages",
        "openai-responses" | "openai-chatgpt-responses" | "azure-openai-responses" => {
            "openai-responses"
        }
        "google-generative-ai" => "google-generative-ai",
        _ => "openai-completions",
    }
}

pub async fn probe_provider_with_client(
    client: &reqwest::Client,
    provider: ProviderRecord,
    openclaw_dir: &Path,
) -> Value {
    let base = provider.base_url.trim_end_matches('/').to_string();
    if base.is_empty() {
        return json!({
            "id": provider.id,
            "ok": false,
            "latencyMs": 0,
            "httpStatus": 0,
            "error": "未配置接口地址",
        });
    }
    if let Err(err) = validate_outbound_url(&base) {
        return json!({
            "id": provider.id,
            "ok": false,
            "latencyMs": 0,
            "httpStatus": 0,
            "error": err,
        });
    }
    let api_key = match resolve_provider_api_key(&provider, openclaw_dir) {
        Ok(k) => k.trim().to_string(),
        Err(err) => {
            return json!({
                "id": provider.id,
                "ok": false,
                "latencyMs": 0,
                "httpStatus": 0,
                "error": sanitize_error_text(&err),
            })
        }
    };

    let raw_proto = provider.protocol.as_str();
    let proto = map_wire_protocol(raw_proto);
    // Gemini 统一通过 x-goog-api-key 请求头传参，严禁在 URL 查询串拼接明文 key
    let url = if proto == "anthropic-messages" {
        if base.ends_with("/v1") {
            format!("{base}/models")
        } else {
            format!("{base}/v1/models")
        }
    } else {
        format!("{base}/models")
    };
    if let Err(err) = validate_outbound_url(&url) {
        return json!({
            "id": provider.id,
            "ok": false,
            "latencyMs": 0,
            "httpStatus": 0,
            "error": err,
        });
    }

    let mut req = client.get(&url).header("accept", "application/json");
    if proto == "anthropic-messages" {
        if !api_key.is_empty() {
            req = req.header("x-api-key", &api_key);
        }
        req = req.header("anthropic-version", "2023-06-01");
    } else if proto == "google-generative-ai" {
        if !api_key.is_empty() {
            req = req.header("x-goog-api-key", &api_key);
        }
    } else if raw_proto == "azure-openai-responses" {
        if !api_key.is_empty() {
            req = req.header("api-key", &api_key);
        }
    } else if !api_key.is_empty() {
        req = req.bearer_auth(&api_key);
    }

    let start = Instant::now();
    match req.send().await {
        Ok(resp) => {
            let latency_ms = start.elapsed().as_millis() as u64;
            let code = resp.status().as_u16();
            let ok = (200..400).contains(&code);
            let error = if ok {
                String::new()
            } else {
                format!("HTTP {code}")
            };
            json!({
                "id": provider.id,
                "ok": ok,
                "latencyMs": latency_ms,
                "httpStatus": code,
                "error": error,
            })
        }
        Err(err) => {
            let latency_ms = start.elapsed().as_millis() as u64;
            let msg = if err.is_timeout() {
                "连接超时".to_string()
            } else {
                sanitize_error_text(&err.to_string())
                    .chars()
                    .take(160)
                    .collect()
            };
            json!({
                "id": provider.id,
                "ok": false,
                "latencyMs": latency_ms,
                "httpStatus": 0,
                "error": msg,
            })
        }
    }
}

#[allow(dead_code)]
pub async fn probe_provider(provider: ProviderRecord) -> Value {
    let client = open_default_db()
        .ok()
        .and_then(|c| get_cached_http_client(&c, Some(8)).ok())
        .unwrap_or_else(|| {
            get_cached_http_client_for_proxy(&json!({"enabled":false}), Some(8)).unwrap_or_default()
        });
    probe_provider_with_client(&client, provider, &crate::commands::openclaw_dir()).await
}

pub async fn probe_providers(providers: Vec<ProviderRecord>) -> Vec<Value> {
    let client = open_default_db()
        .ok()
        .and_then(|c| get_cached_http_client(&c, Some(8)).ok())
        .unwrap_or_else(|| {
            get_cached_http_client_for_proxy(&json!({"enabled":false}), Some(8)).unwrap_or_default()
        });
    let dir = crate::commands::openclaw_dir();
    let mut handles = Vec::with_capacity(providers.len());
    for p in providers {
        let c = client.clone();
        let d = dir.clone();
        handles.push(tokio::spawn(async move {
            probe_provider_with_client(&c, p, &d).await
        }));
    }
    let mut results = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(v) = h.await {
            results.push(v);
        }
    }
    results
}

fn extract_stream_preview(protocol: &str, text: &str) -> (bool, String) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return (false, String::new());
    }
    // 先尝试直接 JSON 非流式响应（部分兼容端点忽略 stream:true）
    if trimmed.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            if v.get("choices").is_some()
                || v.get("content").is_some()
                || v.get("candidates").is_some()
                || v.get("output").is_some()
            {
                let snippet = v
                    .pointer("/choices/0/message/content")
                    .or_else(|| v.pointer("/content/0/text"))
                    .or_else(|| v.pointer("/candidates/0/content/parts/0/text"))
                    .or_else(|| v.get("output_text"))
                    .and_then(Value::as_str)
                    .unwrap_or("ok");
                return (true, snippet.chars().take(120).collect());
            }
        }
    }

    let mut saw_event = false;
    let mut preview = String::new();
    for line in trimmed.lines() {
        let l = line.trim();
        if let Some(ev) = l.strip_prefix("event:") {
            if !ev.trim().is_empty() {
                saw_event = true;
            }
            continue;
        }
        let Some(rest) = l.strip_prefix("data:") else {
            continue;
        };
        let payload = rest.trim();
        if payload.is_empty() {
            continue;
        }
        if payload == "[DONE]" {
            saw_event = true;
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        saw_event = true;
        let piece = match protocol {
            "anthropic-messages" => obj
                .pointer("/delta/text")
                .or_else(|| obj.pointer("/delta/thinking"))
                .and_then(Value::as_str),
            "openai-responses" => obj
                .get("delta")
                .and_then(Value::as_str)
                .or_else(|| obj.pointer("/response/output_text").and_then(Value::as_str)),
            "google-generative-ai" => obj
                .pointer("/candidates/0/content/parts/0/text")
                .and_then(Value::as_str),
            _ => obj
                .pointer("/choices/0/delta/content")
                .or_else(|| obj.pointer("/choices/0/delta/reasoning_content"))
                .and_then(Value::as_str),
        };
        if let Some(s) = piece {
            preview.push_str(s);
            if preview.chars().count() >= 120 {
                break;
            }
        }
    }
    (saw_event, preview.chars().take(120).collect())
}

/// 真实 1-Token 流式测活（支持 4 协议、协议别名、SecretRef、出站代理与 ClawPanel 官方通道）
pub async fn stream_check_provider_in(
    isolated_openclaw_dir: Option<&Path>,
    provider_id: String,
    model_id: Option<String>,
) -> Result<Value, String> {
    let pid = provider_id.trim().to_string();
    if pid.is_empty() {
        return Err("providerId 不能为空".into());
    }

    let real_dir = isolated_openclaw_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(crate::commands::openclaw_dir);

    let (provider, client) = if pid == "clawpanel-official" {
        let prov = resolve_official_provider(isolated_openclaw_dir).await?;
        let conn = open_db_at(&real_dir)?;
        let c = get_cached_http_client(&conn, Some(20))?;
        (prov, c)
    } else {
        let conn = open_db_at(&real_dir)?;
        let prov =
            get_provider_private_conn(&conn, &pid)?.ok_or_else(|| format!("未找到线路: {pid}"))?;
        let c = get_cached_http_client(&conn, Some(20))?;
        (prov, c)
    };

    let base = provider.base_url.trim_end_matches('/').to_string();
    if base.is_empty() {
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": provider.protocol,
            "modelId": "",
            "statusCode": 0,
            "ttfbMs": 0,
            "totalMs": 0,
            "preview": "",
            "error": "未配置接口地址",
        }));
    }
    if let Err(err) = validate_outbound_url(&base) {
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": provider.protocol,
            "modelId": "",
            "statusCode": 0,
            "ttfbMs": 0,
            "totalMs": 0,
            "preview": "",
            "error": err,
        }));
    }

    let api_key = resolve_provider_api_key(&provider, &real_dir)?
        .trim()
        .to_string();
    let requested = model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut target_model = requested
        .or_else(|| {
            let dm = provider.default_model.trim();
            if dm.is_empty() {
                None
            } else {
                Some(dm.to_string())
            }
        })
        .or_else(|| {
            provider
                .models
                .first()
                .and_then(|m| m.get("id").and_then(Value::as_str))
                .map(str::to_string)
        })
        .unwrap_or_default();

    if pid == "clawpanel-official" && !provider.models.is_empty() {
        let eligible = provider.models.iter().any(|m| {
            m.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id == target_model)
        });
        if !eligible {
            target_model = provider
                .models
                .first()
                .and_then(|m| m.get("id").and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
        }
    }

    if target_model.is_empty() {
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": provider.protocol,
            "modelId": "",
            "statusCode": 0,
            "ttfbMs": 0,
            "totalMs": 0,
            "preview": "",
            "error": "请先配置默认模型 ID 或传入 modelId",
        }));
    }

    let raw_proto = provider.protocol.as_str();
    let wire_proto = map_wire_protocol(raw_proto);
    let (url, payload) = match wire_proto {
        "anthropic-messages" => {
            let u = if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            };
            let body = json!({
                "model": target_model,
                "max_tokens": 1,
                "stream": true,
                "messages": [{ "role": "user", "content": "hi" }],
            });
            (u, body)
        }
        "openai-responses" => {
            let u = format!("{base}/responses");
            // OpenAI Responses 接口要求 max_output_tokens >= 16
            let body = json!({
                "model": target_model,
                "input": "hi",
                "max_output_tokens": 16,
                "stream": true,
            });
            (u, body)
        }
        "google-generative-ai" => {
            let enc = urlencoding::encode(&target_model);
            // 使用 x-goog-api-key 请求头传递凭据，避免日志/报错泄露 ?key=
            let u = format!("{base}/models/{enc}:streamGenerateContent?alt=sse");
            let body = json!({
                "contents": [{ "role": "user", "parts": [{ "text": "hi" }] }],
                "generationConfig": { "maxOutputTokens": 1 },
            });
            (u, body)
        }
        _ => {
            let u = format!("{base}/chat/completions");
            let body = json!({
                "model": target_model,
                "max_tokens": 1,
                "stream": true,
                "messages": [{ "role": "user", "content": "hi" }],
            });
            (u, body)
        }
    };
    if let Err(err) = validate_outbound_url(&url) {
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": raw_proto,
            "modelId": target_model,
            "statusCode": 0,
            "ttfbMs": 0,
            "totalMs": 0,
            "preview": "",
            "error": err,
        }));
    }

    let mut req = client
        .post(&url)
        .header("content-type", "application/json")
        .header("accept", "text/event-stream, application/json");
    if let Some(hdrs) = provider
        .provider_config
        .get("headers")
        .and_then(Value::as_object)
    {
        for (k, v) in hdrs {
            if let Some(s) = v.as_str() {
                req = req.header(k.as_str(), s);
            }
        }
    }
    match wire_proto {
        "anthropic-messages" => {
            req = req.header("anthropic-version", "2023-06-01");
            if !api_key.is_empty() {
                req = req.header("x-api-key", &api_key);
            }
        }
        "google-generative-ai" => {
            if !api_key.is_empty() {
                req = req.header("x-goog-api-key", &api_key);
            }
        }
        _ if raw_proto == "azure-openai-responses" => {
            if !api_key.is_empty() {
                req = req.header("api-key", &api_key);
            }
        }
        _ => {
            if !api_key.is_empty() {
                req = req.bearer_auth(&api_key);
            }
        }
    }

    let started = Instant::now();
    let resp = match req.json(&payload).send().await {
        Ok(r) => r,
        Err(err) => {
            let total_ms = started.elapsed().as_millis() as u64;
            return Ok(json!({
                "ok": false,
                "providerId": pid,
                "protocol": raw_proto,
                "modelId": target_model,
                "statusCode": 0,
                "ttfbMs": total_ms,
                "totalMs": total_ms,
                "preview": "",
                "error": if err.is_timeout() { "请求超时".to_string() } else { sanitize_error_text(&err.to_string()).chars().take(200).collect() },
            }));
        }
    };

    let ttfb_ms = started.elapsed().as_millis() as u64;
    let status = resp.status().as_u16();
    if status >= 400 {
        let body_err = resp.text().await.unwrap_or_default();
        let total_ms = started.elapsed().as_millis() as u64;
        let msg = if body_err.trim().is_empty() {
            format!("HTTP {status}")
        } else {
            format!(
                "HTTP {status}: {}",
                sanitize_error_text(body_err.trim())
                    .chars()
                    .take(200)
                    .collect::<String>()
            )
        };
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": raw_proto,
            "modelId": target_model,
            "statusCode": status,
            "ttfbMs": ttfb_ms,
            "totalMs": total_ms,
            "preview": "",
            "error": msg,
        }));
    }

    let mut stream = resp.bytes_stream();
    let mut utf8 = Utf8StreamDecoder::new();
    let mut acc = String::new();
    let mut saw_valid = false;
    let mut preview = String::new();
    let mut fake_err: Option<String> = None;

    while let Ok(Some(item)) = tokio::time::timeout(Duration::from_secs(15), stream.next()).await {
        match item {
            Ok(chunk) => {
                acc.push_str(&utf8.push(&chunk));
                if let Some(err) = detect_fake_200_in_sse_chunk(&acc) {
                    fake_err = Some(err);
                    break;
                }
                let (valid, prev) = extract_stream_preview(wire_proto, &acc);
                if valid {
                    saw_valid = true;
                    if !prev.is_empty() {
                        preview = prev;
                        break;
                    }
                }
                if acc.len() > 32 * 1024 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    acc.push_str(&utf8.finish());
    if fake_err.is_none() {
        fake_err = detect_fake_200_in_sse_chunk(&acc);
    }
    if !saw_valid && fake_err.is_none() {
        let (valid, prev) = extract_stream_preview(wire_proto, &acc);
        saw_valid = valid;
        if preview.is_empty() {
            preview = prev;
        }
    }

    let total_ms = started.elapsed().as_millis() as u64;
    if let Some(err) = fake_err {
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": raw_proto,
            "modelId": target_model,
            "statusCode": 502,
            "ttfbMs": ttfb_ms,
            "totalMs": total_ms,
            "preview": "",
            "error": err,
        }));
    }
    if !saw_valid {
        return Ok(json!({
            "ok": false,
            "providerId": pid,
            "protocol": raw_proto,
            "modelId": target_model,
            "statusCode": status,
            "ttfbMs": ttfb_ms,
            "totalMs": total_ms,
            "preview": "",
            "error": "上游未返回有效流式事件",
        }));
    }

    Ok(json!({
        "ok": true,
        "providerId": pid,
        "protocol": raw_proto,
        "modelId": target_model,
        "statusCode": status,
        "ttfbMs": ttfb_ms,
        "totalMs": total_ms,
        "preview": preview,
        "error": "",
    }))
}

/// Tauri 命令入口：真实 1-Token 流式健康检查（供 `switch/mod.rs` & `lib.rs` 挂载）
pub async fn switch_stream_check_provider(
    provider_id: String,
    model_id: Option<String>,
) -> Result<serde_json::Value, String> {
    stream_check_provider_in(None, provider_id, model_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{normalize_provider_input, upsert_provider_conn};
    use axum::{routing::post, Router};
    use std::net::Ipv4Addr;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn probe_anthropic_path_and_stream_check_work() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new()
            .route(
                "/v1/models",
                axum::routing::get(|| async { axum::Json(json!({"data": [{"id": "claude-sonnet-4-5"}]})) }),
            )
            .route(
                "/v1/messages",
                post(|| async {
                    axum::response::Response::builder()
                        .status(200)
                        .header("content-type", "text/event-stream")
                        .body(axum::body::Body::from(
                            "event: message_start\ndata: {\"type\":\"message_start\"}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
                        ))
                        .unwrap()
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = std::env::temp_dir().join(format!("cp-probe-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db_at(&dir).unwrap();
        let prov = normalize_provider_input(
            &json!({
                "id": "anth-1",
                "name": "Anth",
                "protocol": "anthropic-messages",
                "baseUrl": format!("http://127.0.0.1:{port}"),
                "apiKey": "sk-ant-test",
                "models": ["claude-sonnet-4-5"],
                "defaultModel": "claude-sonnet-4-5",
            }),
            None,
            10,
        )
        .unwrap();
        upsert_provider_conn(&conn, &prov).unwrap();
        drop(conn);

        let client = get_cached_http_client_for_proxy(&json!({"enabled":false}), Some(5)).unwrap();
        let p_res = probe_provider_with_client(&client, prov, &dir).await;
        assert_eq!(p_res["ok"], true);
        assert_eq!(p_res["httpStatus"], 200);

        let sc = stream_check_provider_in(Some(&dir), "anth-1".into(), None)
            .await
            .unwrap();
        assert_eq!(sc["ok"], true, "stream_check failed: {sc}");
        assert_eq!(sc["preview"], "OK");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn gemini_probe_uses_header_key_and_sanitizes_errors() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let captured =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Option<String>)>::new()));
        let cap_m = captured.clone();
        let cap_s = captured.clone();
        let app = Router::new()
            .route(
                "/v1beta/models",
                axum::routing::get(move |req: axum::extract::Request| {
                    let cap = cap_m.clone();
                    async move {
                        let uri = req.uri().to_string();
                        let hdr = req
                            .headers()
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        cap.lock().unwrap().push((uri, hdr));
                        axum::Json(json!({"models": [{"name": "models/gemini-2.5-pro"}]}))
                    }
                }),
            )
            .route(
                "/v1beta/models/*model_action",
                post(move |req: axum::extract::Request| {
                    let cap = cap_s.clone();
                    async move {
                        let uri = req.uri().to_string();
                        let hdr = req
                            .headers()
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        cap.lock().unwrap().push((uri, hdr));
                        (
                            axum::http::StatusCode::UNAUTHORIZED,
                            "bad key AIzaSySecretKeyValue1234567890123 at https://example.com?key=AIzaSyLeak987654321",
                        )
                    }
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = std::env::temp_dir().join(format!("cp-probe-gem-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db_at(&dir).unwrap();
        let prov = normalize_provider_input(
            &json!({
                "id": "gem-1",
                "name": "Gemini",
                "protocol": "google-generative-ai",
                "baseUrl": format!("http://127.0.0.1:{port}/v1beta"),
                "apiKey": "  AIzaSyProbeSecret12345678901234  ",
                "models": ["gemini-2.5-pro"],
                "defaultModel": "gemini-2.5-pro",
            }),
            None,
            10,
        )
        .unwrap();
        upsert_provider_conn(&conn, &prov).unwrap();
        drop(conn);

        let client = get_cached_http_client_for_proxy(&json!({"enabled":false}), Some(5)).unwrap();
        let p_res = probe_provider_with_client(&client, prov, &dir).await;
        assert_eq!(p_res["ok"], true);

        let sc = stream_check_provider_in(Some(&dir), "gem-1".into(), None)
            .await
            .unwrap();
        assert_eq!(sc["ok"], false);
        let err_str = sc["error"].as_str().unwrap_or("");
        assert!(
            !err_str.contains("AIzaSy"),
            "错误摘要泄露了 Gemini 密钥: {err_str}"
        );

        let seen = captured.lock().unwrap().clone();
        assert_eq!(seen.len(), 2);
        for (uri, hdr) in &seen {
            assert!(
                !uri.contains("key="),
                "Gemini 探测 URL 不得携带 ?key=: {uri}"
            );
            assert_eq!(hdr.as_deref(), Some("AIzaSyProbeSecret12345678901234"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
