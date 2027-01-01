//! 渠道并发延迟测速（Rust 桌面端）

use crate::commands::switch::db::ProviderRecord;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub async fn probe_provider(provider: ProviderRecord) -> Value {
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
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "id": provider.id,
                "ok": false,
                "latencyMs": 0,
                "httpStatus": 0,
                "error": format!("创建 HTTP 客户端失败: {e}"),
            })
        }
    };

    let proto = provider.protocol.as_str();
    let url = if proto == "google-generative-ai" && !provider.api_key.is_empty() {
        format!(
            "{base}/models?key={}",
            urlencoding::encode(&provider.api_key)
        )
    } else {
        format!("{base}/models")
    };

    let mut req = client.get(&url);
    if proto == "anthropic-messages" {
        if !provider.api_key.is_empty() {
            req = req.header("x-api-key", &provider.api_key);
        }
        req = req.header("anthropic-version", "2023-06-01");
    } else if proto != "google-generative-ai" && !provider.api_key.is_empty() {
        req = req.bearer_auth(&provider.api_key);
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
                err.to_string().chars().take(160).collect()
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

pub async fn probe_providers(providers: Vec<ProviderRecord>) -> Vec<Value> {
    let mut handles = Vec::with_capacity(providers.len());
    for p in providers {
        handles.push(tokio::spawn(probe_provider(p)));
    }
    let mut results = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(v) = h.await {
            results.push(v);
        }
    }
    results
}
