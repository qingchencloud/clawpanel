//! 通用本地智能路由代理（Rust 桌面端，基于 axum + reqwest）
//!
//! 特性（与 Node Web 端 `scripts/switch/router.js` 完全对等）：
//! - 仅监听 127.0.0.1 回环，校验本机令牌并拒绝浏览器 `Origin`（防 DNS Rebinding / CSRF）；
//! - 原生支持 `Transfer-Encoding: chunked` 与最大 64MB 请求体；
//! - 4 协议入口（Anthropic / OpenAI Chat / OpenAI Responses / Gemini）+ `/app/:app_id/...` 归因；
//! - 同协议零拷贝流式直通、跨协议 Canonical IR 转换（含 Anthropic <- OpenAI 实时 SSE 流转译）；
//! - 首字节前 3 态熔断 Failover + 可选官网账号兜底；首字节发出后绝不中途切换上游；
//! - 全量元数据写入 `switch.db` 的 `request_logs`（不记录对话正文）。

pub mod circuit_breaker;
pub mod probe;
pub mod rectifier;
pub mod wire_codec;

use self::circuit_breaker::{
    estimate_cost_usd, is_failover_status, now_ms, CircuitBreakerRegistry,
};
use self::rectifier::{
    detect_fake_200_error, estimate_cost_with_cache, rectify_request, RectifierConfig,
};
use self::wire_codec::{
    decode_request_to_ir, decode_response_to_ir, encode_ir_to_request, encode_ir_to_response,
    encode_ir_to_sse_frames, resolve_mapped_model, sniff_usage_from_sse_chunk, IrUsage,
    OpenAiToAnthropicSseTranslator,
};
use crate::commands::switch::db::{
    get_app_binding_conn, get_router_settings_conn, insert_traffic_log_conn,
    list_model_pricing_conn, list_providers_private_conn, open_db_at, query_today_summary_conn,
    AppBindingRecord, ProviderRecord, TrafficLogEntry,
};
use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path as AxumPath, Query, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::Response,
    routing::{get, post},
    Router,
};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_stream::wrappers::ReceiverStream;

const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;

struct RunningServer {
    port: u16,
    shutdown_tx: oneshot::Sender<()>,
}

pub struct LocalRouter {
    base_openclaw_dir: Option<PathBuf>,
    client: reqwest::Client,
    server: Mutex<Option<RunningServer>>,
    breakers: Mutex<CircuitBreakerRegistry>,
}

static GLOBAL_ROUTER: LazyLock<Arc<LocalRouter>> =
    LazyLock::new(|| Arc::new(LocalRouter::new(None)));

pub fn global_router() -> Arc<LocalRouter> {
    GLOBAL_ROUTER.clone()
}

struct ChatInbound {
    app_id: String,
    inbound_proto: &'static str,
    model_from_path: Option<String>,
    stream_from_path: bool,
    headers: HeaderMap,
    query: HashMap<String, String>,
    body_bytes: Bytes,
}

impl LocalRouter {
    pub fn new(base_openclaw_dir: Option<PathBuf>) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("build switch router reqwest client");
        Self {
            base_openclaw_dir,
            client,
            server: Mutex::new(None),
            breakers: Mutex::new(CircuitBreakerRegistry::new(3, 30)),
        }
    }

    fn resolved_openclaw_dir(&self) -> PathBuf {
        self.base_openclaw_dir
            .clone()
            .unwrap_or_else(crate::commands::openclaw_dir)
    }

    fn open_db(&self) -> Result<rusqlite::Connection, String> {
        open_db_at(&self.resolved_openclaw_dir())
    }

    pub async fn reload_settings(&self) {
        if let Ok(conn) = self.open_db() {
            if let Ok(s) = get_router_settings_conn(&conn) {
                let mut cb = self.breakers.lock().await;
                cb.configure(s.failover_threshold, s.cooldown_secs);
            }
        }
    }

    pub async fn status(&self) -> Result<Value, String> {
        let conn = self.open_db()?;
        let settings = get_router_settings_conn(&conn)?;
        let today_prefix = chrono::Utc::now().format("%Y-%m-%d").to_string();
        let today = query_today_summary_conn(&conn, &today_prefix)?;
        let (running, active_port) = {
            let guard = self.server.lock().await;
            match guard.as_ref() {
                Some(s) => (true, s.port),
                None => (false, settings.port),
            }
        };
        let breakers = self.breakers.lock().await.snapshot(now_ms());
        Ok(json!({
            "running": running,
            "port": active_port,
            "configuredPort": settings.port,
            "baseUrl": format!("http://127.0.0.1:{active_port}"),
            "tokenMask": crate::commands::media::api_key_mask(&settings.token),
            "autoStart": settings.auto_start,
            "failoverThreshold": settings.failover_threshold,
            "cooldownSecs": settings.cooldown_secs,
            "today": today,
            "breakers": breakers,
        }))
    }

    pub async fn start(self: &Arc<Self>, preferred_port: Option<u16>) -> Result<Value, String> {
        let settings = {
            let conn = self.open_db()?;
            get_router_settings_conn(&conn)?
        };
        let target_port = preferred_port.unwrap_or(settings.port);
        {
            let guard = self.server.lock().await;
            if let Some(running) = guard.as_ref() {
                if running.port == target_port && preferred_port != Some(0) {
                    drop(guard);
                    return self.status().await;
                }
            }
        }
        self.stop().await?;
        self.reload_settings().await;

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, target_port))
            .await
            .map_err(|e| format!("本地路由监听 127.0.0.1:{target_port} 失败: {e}"))?;
        let bound_port = listener
            .local_addr()
            .map_err(|e| format!("获取本地路由端口失败: {e}"))?
            .port();

        let state = self.clone();
        let app = Router::new()
            .route("/health", get(handle_health))
            .route("/v1/models", get(handle_default_models))
            .route("/models", get(handle_default_models))
            .route("/app/:app_id/v1/models", get(handle_app_models))
            .route("/app/:app_id/models", get(handle_app_models))
            .route("/v1/messages", post(handle_default_anthropic))
            .route("/messages", post(handle_default_anthropic))
            .route("/app/:app_id/v1/messages", post(handle_app_anthropic))
            .route("/app/:app_id/messages", post(handle_app_anthropic))
            .route("/v1/chat/completions", post(handle_default_openai_chat))
            .route("/chat/completions", post(handle_default_openai_chat))
            .route(
                "/app/:app_id/v1/chat/completions",
                post(handle_app_openai_chat),
            )
            .route(
                "/app/:app_id/chat/completions",
                post(handle_app_openai_chat),
            )
            .route("/v1/responses", post(handle_default_openai_responses))
            .route("/responses", post(handle_default_openai_responses))
            .route(
                "/app/:app_id/v1/responses",
                post(handle_app_openai_responses),
            )
            .route("/app/:app_id/responses", post(handle_app_openai_responses))
            .route("/v1beta/models/*tail", post(handle_default_gemini))
            .route("/app/:app_id/v1beta/models/*tail", post(handle_app_gemini))
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
            .with_state(state);

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        {
            let mut guard = self.server.lock().await;
            *guard = Some(RunningServer {
                port: bound_port,
                shutdown_tx,
            });
        }
        self.status().await
    }

    pub async fn stop(&self) -> Result<Value, String> {
        let prev = {
            let mut guard = self.server.lock().await;
            guard.take()
        };
        if let Some(srv) = prev {
            let _ = srv.shutdown_tx.send(());
        }
        self.status().await
    }

    pub async fn ensure_auto_started(self: &Arc<Self>) {
        let should_start = self
            .open_db()
            .ok()
            .and_then(|conn| get_router_settings_conn(&conn).ok())
            .is_some_and(|s| s.auto_start);
        if should_start {
            if let Err(err) = self.start(None).await {
                eprintln!("[switch/router] 自动启动本地路由失败: {err}");
            }
        }
    }

    fn resolve_candidates(
        &self,
        app_id: &str,
    ) -> Result<(Option<AppBindingRecord>, Vec<ProviderRecord>), String> {
        let conn = self.open_db()?;
        let all: Vec<ProviderRecord> = list_providers_private_conn(&conn)?
            .into_iter()
            .filter(|p| p.enabled && !p.base_url.is_empty())
            .collect();
        let binding = get_app_binding_conn(&conn, app_id)?;
        let mut ordered = Vec::new();
        let mut seen = HashSet::new();

        let mut push_by_id = |id: &str| {
            if id.is_empty() || seen.contains(id) {
                return;
            }
            if let Some(p) = all.iter().find(|p| p.id == id) {
                seen.insert(id.to_string());
                ordered.push(p.clone());
            }
        };

        if let Some(b) = binding.as_ref() {
            push_by_id(&b.active_provider_id);
            if b.failover_enabled {
                for id in &b.failover_chain {
                    push_by_id(id);
                }
            }
            // 聚合模式（aggregate）：把全部已启用渠道并入候选池，支持统一 /v1/models 列表与按模型名动态路由
            if b.route_mode == "aggregate" {
                for p in &all {
                    push_by_id(&p.id);
                }
            }
        }
        drop(push_by_id);
        if ordered.is_empty() {
            ordered = all;
        }
        Ok((binding, ordered))
    }

    fn check_auth(
        &self,
        headers: &HeaderMap,
        query: &HashMap<String, String>,
    ) -> Result<(), Box<Response>> {
        if headers.contains_key("origin") {
            return Err(Box::new(json_response(
                StatusCode::FORBIDDEN,
                json!({"error":{"code":"origin_denied","message":"Browser origin is not allowed on local router"}}),
                &[],
            )));
        }
        let expected = self
            .open_db()
            .ok()
            .and_then(|c| get_router_settings_conn(&c).ok())
            .map(|s| s.token)
            .unwrap_or_default();
        if expected.is_empty() {
            return Ok(());
        }
        let provided = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| {
                s.strip_prefix("Bearer ")
                    .or_else(|| s.strip_prefix("bearer "))
            })
            .map(str::trim)
            .or_else(|| {
                headers
                    .get("x-api-key")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
            })
            .or_else(|| {
                headers
                    .get("x-goog-api-key")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
            })
            .or_else(|| query.get("key").map(String::as_str))
            .unwrap_or("");
        if provided != expected {
            return Err(Box::new(json_response(
                StatusCode::UNAUTHORIZED,
                json!({"error":{"code":"unauthorized","message":"Invalid local router token"}}),
                &[],
            )));
        }
        Ok(())
    }

    fn record_log(&self, mut entry: TrafficLogEntry) {
        if let Ok(conn) = self.open_db() {
            if entry.input_tokens > 0 || entry.output_tokens > 0 {
                let model_low = entry.model_id.to_ascii_lowercase();
                let custom = list_model_pricing_conn(&conn).ok().and_then(|rows| {
                    rows.into_iter().find_map(|row| {
                        let pat = row
                            .get("modelId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_ascii_lowercase();
                        if !pat.is_empty() && (model_low == pat || model_low.contains(&pat)) {
                            Some((
                                row.get("inputPer1mUsd")
                                    .and_then(Value::as_f64)
                                    .unwrap_or(0.0),
                                row.get("outputPer1mUsd")
                                    .and_then(Value::as_f64)
                                    .unwrap_or(0.0),
                                row.get("cacheReadPer1mUsd")
                                    .and_then(Value::as_f64)
                                    .unwrap_or(0.0),
                                row.get("cacheWritePer1mUsd")
                                    .and_then(Value::as_f64)
                                    .unwrap_or(0.0),
                            ))
                        } else {
                            None
                        }
                    })
                });
                entry.estimated_cost_usd = estimate_cost_with_cache(
                    &entry.model_id,
                    entry.input_tokens,
                    entry.output_tokens,
                    0,
                    0,
                    custom,
                );
            }
            let _ = insert_traffic_log_conn(&conn, &entry);
        }
    }

    async fn handle_models(
        &self,
        app_id: &str,
        headers: &HeaderMap,
        query: &HashMap<String, String>,
    ) -> Response {
        if let Err(resp) = self.check_auth(headers, query) {
            return *resp;
        }
        let (binding, candidates) = match self.resolve_candidates(app_id) {
            Ok(pair) => pair,
            Err(e) => {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({"error":{"message":e}}),
                    &[],
                )
            }
        };
        let is_aggregate = binding
            .as_ref()
            .is_some_and(|b| b.route_mode == "aggregate");
        let mut models = Vec::new();
        let mut seen = HashSet::new();
        for p in candidates {
            let mut ids: Vec<String> = p
                .models
                .iter()
                .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string))
                .collect();
            if ids.is_empty() && !p.default_model.is_empty() {
                ids.push(p.default_model.clone());
            }
            for id in ids {
                if seen.insert(id.clone()) {
                    models.push(json!({"id": id, "object": "model", "owned_by": p.name}));
                }
                if is_aggregate {
                    let qualified = format!("{}/{}", p.id, id);
                    if seen.insert(qualified.clone()) {
                        models.push(json!({
                            "id": qualified,
                            "object": "model",
                            "owned_by": p.name,
                            "provider_id": p.id,
                        }));
                    }
                }
            }
        }
        json_response(StatusCode::OK, json!({"object":"list","data":models}), &[])
    }

    async fn handle_chat(self: Arc<Self>, req: ChatInbound) -> Response {
        let ChatInbound {
            app_id,
            inbound_proto,
            model_from_path,
            stream_from_path,
            headers,
            query,
            body_bytes,
        } = req;
        if let Err(resp) = self.check_auth(&headers, &query) {
            return *resp;
        }
        let incoming: Value = match serde_json::from_slice(&body_bytes) {
            Ok(v) => v,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({"error":{"code":"invalid_json","message":"Request body must be valid JSON"}}),
                    &[],
                )
            }
        };

        let (binding, mut candidates) = match self.resolve_candidates(&app_id) {
            Ok(pair) => pair,
            Err(e) => {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({"error":{"message":e}}),
                    &[],
                )
            }
        };

        // 若用户显式开启官网兜底，且仅限真实桌面模式（非隔离测试目录），在候选链末尾追加官网通道
        let official_enabled = binding.as_ref().is_some_and(|b| b.official_fallback);
        if official_enabled && self.base_openclaw_dir.is_none() {
            if let Ok(conn) = crate::commands::platform::engine_connection("openclaw").await {
                if let (Some(base_url), Some(api_key)) =
                    (conn["baseUrl"].as_str(), conn["apiKey"].as_str())
                {
                    let default_model = conn["models"]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(|m| m["id"].as_str())
                        .unwrap_or("")
                        .to_string();
                    candidates.push(ProviderRecord {
                        id: "clawpanel-official".into(),
                        name: "ClawPanel 官方兜底".into(),
                        preset_key: "clawpanel-official".into(),
                        protocol: "openai-completions".into(),
                        base_url: base_url.to_string(),
                        auth_mode: "official_vault".into(),
                        api_key: api_key.to_string(),
                        api_key_ref: None,
                        provider_config: json!({}),
                        models: Vec::new(),
                        default_model,
                        priority: 9999,
                        enabled: true,
                        credential_version: 0,
                        cost_multiplier: 1.0,
                        updated_at: String::new(),
                    });
                }
            }
        }

        if candidates.is_empty() {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"error":{"code":"no_provider","message":"没有可用的上游模型渠道，请在 ClawPanel 线路与路由页添加"}}),
                &[],
            );
        }

        let is_stream = if inbound_proto == "google-generative-ai" {
            stream_from_path
        } else {
            incoming
                .get("stream")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        };
        let requested_model = model_from_path
            .clone()
            .or_else(|| {
                incoming
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_default();
        let is_aggregate = binding
            .as_ref()
            .is_some_and(|b| b.route_mode == "aggregate");
        let (effective_requested_model, ordered_candidates) =
            if is_aggregate && !requested_model.is_empty() {
                select_aggregate_candidates(&requested_model, &candidates)
            } else {
                (requested_model.clone(), candidates)
            };
        let started_at = Instant::now();

        let attempt_list: Vec<ProviderRecord> = {
            let mut cb = self.breakers.lock().await;
            let now = now_ms();
            let avail: Vec<ProviderRecord> = ordered_candidates
                .iter()
                .filter(|p| cb.can_attempt(&p.id, now))
                .cloned()
                .collect();
            if avail.is_empty() {
                vec![ordered_candidates[0].clone()]
            } else {
                avail
            }
        };

        let outbound_client = self
            .open_db()
            .ok()
            .and_then(|c| {
                let enabled = crate::commands::switch::db::get_outbound_proxy_conn(&c)
                    .ok()
                    .and_then(|v| v.get("enabled").and_then(Value::as_bool))
                    .unwrap_or(false);
                if enabled {
                    crate::commands::switch::db::build_http_client_with_proxy(&c, 180).ok()
                } else {
                    None
                }
            })
            .unwrap_or_else(|| self.client.clone());

        let failover_enabled = binding.as_ref().is_none_or(|b| b.failover_enabled);
        let rectifier_cfg: RectifierConfig = self
            .open_db()
            .ok()
            .and_then(|c| {
                crate::commands::switch::db::get_meta_json_conn(&c, "router_rectifier")
                    .ok()
                    .flatten()
            })
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();
        let (incoming, _) = rectify_request(inbound_proto, &incoming, &rectifier_cfg);
        let mut last_status = StatusCode::BAD_GATEWAY;
        let mut last_code = "upstream_unavailable".to_string();
        let mut last_msg = "All upstream providers failed".to_string();
        let mut last_provider = attempt_list[0].clone();
        let mut last_up_proto = attempt_list[0].protocol.clone();

        for (idx, provider) in attempt_list.iter().enumerate() {
            let is_failover = idx > 0;
            let is_official = provider.id == "clawpanel-official";
            let upstream_proto = if provider.protocol == "ollama" || provider.protocol.is_empty() {
                "openai-completions"
            } else {
                provider.protocol.as_str()
            };
            let mapped_model = if is_aggregate && !effective_requested_model.is_empty() {
                effective_requested_model.clone()
            } else {
                resolve_mapped_model(&effective_requested_model, binding.as_ref(), Some(provider))
            };
            last_provider = provider.clone();
            last_up_proto = upstream_proto.to_string();

            let passthrough = inbound_proto == upstream_proto;
            let use_live_sse_translation = !passthrough
                && is_stream
                && inbound_proto == "anthropic-messages"
                && upstream_proto == "openai-completions";

            let upstream_payload = if passthrough {
                let mut copy = incoming.clone();
                if !mapped_model.is_empty() && inbound_proto != "google-generative-ai" {
                    copy["model"] = json!(mapped_model);
                }
                copy
            } else {
                let mut ir = decode_request_to_ir(
                    inbound_proto,
                    &incoming,
                    model_from_path.as_deref(),
                    stream_from_path,
                );
                ir.model = if !mapped_model.is_empty() {
                    mapped_model.clone()
                } else if !ir.model.is_empty() {
                    ir.model
                } else {
                    provider.default_model.clone()
                };
                ir.stream = use_live_sse_translation;
                encode_ir_to_request(upstream_proto, &ir)
            };

            let req_stream_flag = if passthrough {
                is_stream
            } else {
                use_live_sse_translation
            };
            let (url, req_builder) = build_upstream_request(
                &outbound_client,
                provider,
                upstream_proto,
                &upstream_payload,
                req_stream_flag,
            );

            let attempt_start = Instant::now();
            let upstream_resp = match req_builder.send().await {
                Ok(r) => r,
                Err(err) => {
                    last_status = StatusCode::BAD_GATEWAY;
                    last_code = "connect_error".into();
                    last_msg = format!("{url}: {err}").chars().take(240).collect();
                    self.breakers.lock().await.record_failure(
                        &provider.id,
                        now_ms(),
                        false,
                        &last_msg,
                    );
                    if failover_enabled && idx + 1 < attempt_list.len() {
                        continue;
                    }
                    break;
                }
            };

            let ttfb_ms = attempt_start.elapsed().as_millis() as i64;
            let status_u16 = upstream_resp.status().as_u16();

            if !upstream_resp.status().is_success() {
                let ct = upstream_resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/json; charset=utf-8")
                    .to_string();
                let err_text = upstream_resp.text().await.unwrap_or_default();
                last_status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::BAD_GATEWAY);
                last_code = format!("http_{status_u16}");
                last_msg = if err_text.is_empty() {
                    format!("HTTP {status_u16}")
                } else {
                    err_text.chars().take(300).collect()
                };
                if is_failover_status(status_u16) {
                    self.breakers.lock().await.record_failure(
                        &provider.id,
                        now_ms(),
                        status_u16 == 401 || status_u16 == 403,
                        &last_msg,
                    );
                }
                if failover_enabled
                    && is_failover_status(status_u16)
                    && idx + 1 < attempt_list.len()
                {
                    continue;
                }
                self.record_log(TrafficLogEntry {
                    id: 0,
                    created_at: String::new(),
                    app_id: app_id.clone(),
                    provider_id: provider.id.clone(),
                    provider_name: provider.name.clone(),
                    model_id: mapped_model,
                    inbound_proto: inbound_proto.into(),
                    upstream_proto: upstream_proto.into(),
                    status_code: status_u16,
                    ttfb_ms,
                    total_ms: started_at.elapsed().as_millis() as i64,
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    estimated_cost_usd: 0.0,
                    is_failover,
                    is_official_fallback: is_official,
                    error_code: last_code,
                    error_summary: last_msg,
                });
                let mut builder = Response::builder()
                    .status(last_status)
                    .header("content-type", ct)
                    .header("x-clawpanel-provider", &provider.id);
                if is_failover {
                    builder = builder.header("x-clawpanel-failover", "true");
                }
                return builder.body(Body::from(err_text)).unwrap();
            }

            // 首字节成功：严禁中途 Failover，恢复熔断器状态
            self.breakers.lock().await.record_success(&provider.id);

            let mut meta_headers: Vec<(&'static str, String)> = vec![
                ("x-clawpanel-provider", provider.id.clone()),
                ("x-clawpanel-model", mapped_model.clone()),
            ];
            if is_failover {
                meta_headers.push(("x-clawpanel-failover", "true".into()));
            }
            if is_official {
                meta_headers.push(("x-clawpanel-route-fallback", "official".into()));
            }

            if passthrough && is_stream {
                let ct = upstream_resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("text/event-stream; charset=utf-8")
                    .to_string();
                let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(64);
                let router_clone = self.clone();
                let app_clone = app_id.clone();
                let provider_clone = provider.clone();
                let model_clone = mapped_model.clone();
                let up_proto_str = upstream_proto.to_string();
                tokio::spawn(async move {
                    let mut stream = upstream_resp.bytes_stream();
                    let mut usage = IrUsage::default();
                    while let Some(item) = stream.next().await {
                        match item {
                            Ok(chunk) => {
                                if let Ok(txt) = std::str::from_utf8(&chunk) {
                                    sniff_usage_from_sse_chunk(inbound_proto, txt, &mut usage);
                                }
                                if tx.send(Ok(chunk)).await.is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    router_clone.record_log(TrafficLogEntry {
                        id: 0,
                        created_at: String::new(),
                        app_id: app_clone,
                        provider_id: provider_clone.id,
                        provider_name: provider_clone.name,
                        model_id: model_clone.clone(),
                        inbound_proto: inbound_proto.into(),
                        upstream_proto: up_proto_str,
                        status_code: 200,
                        ttfb_ms,
                        total_ms: started_at.elapsed().as_millis() as i64,
                        input_tokens: usage.input_tokens,
                        output_tokens: usage.output_tokens,
                        cache_read_tokens: 0,
                        cache_write_tokens: 0,
                        estimated_cost_usd: estimate_cost_usd(
                            &model_clone,
                            usage.input_tokens,
                            usage.output_tokens,
                        ),
                        is_failover,
                        is_official_fallback: is_official,
                        error_code: String::new(),
                        error_summary: String::new(),
                    });
                });
                return stream_response(&ct, rx, &meta_headers);
            }

            if use_live_sse_translation {
                let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(64);
                let router_clone = self.clone();
                let app_clone = app_id.clone();
                let provider_clone = provider.clone();
                let model_clone = mapped_model.clone();
                let up_proto_str = upstream_proto.to_string();
                tokio::spawn(async move {
                    let mut stream = upstream_resp.bytes_stream();
                    let mut translator = OpenAiToAnthropicSseTranslator::new(model_clone.clone());
                    while let Some(item) = stream.next().await {
                        match item {
                            Ok(chunk) => {
                                let txt = String::from_utf8_lossy(&chunk);
                                for frame in translator.push(&txt) {
                                    if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    for frame in translator.finish() {
                        let _ = tx.send(Ok(Bytes::from(frame))).await;
                    }
                    let u = translator.usage;
                    router_clone.record_log(TrafficLogEntry {
                        id: 0,
                        created_at: String::new(),
                        app_id: app_clone,
                        provider_id: provider_clone.id,
                        provider_name: provider_clone.name,
                        model_id: model_clone.clone(),
                        inbound_proto: inbound_proto.into(),
                        upstream_proto: up_proto_str,
                        status_code: 200,
                        ttfb_ms,
                        total_ms: started_at.elapsed().as_millis() as i64,
                        input_tokens: u.input_tokens,
                        output_tokens: u.output_tokens,
                        cache_read_tokens: 0,
                        cache_write_tokens: 0,
                        estimated_cost_usd: estimate_cost_usd(
                            &model_clone,
                            u.input_tokens,
                            u.output_tokens,
                        ),
                        is_failover,
                        is_official_fallback: is_official,
                        error_code: String::new(),
                        error_summary: String::new(),
                    });
                });
                return stream_response("text/event-stream; charset=utf-8", rx, &meta_headers);
            }

            // 非流式直通 或 跨协议非实时投影
            let ct = upstream_resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/json; charset=utf-8")
                .to_string();
            let resp_text = upstream_resp.text().await.unwrap_or_default();
            if rectifier_cfg.enabled && rectifier_cfg.detect_fake_200_error {
                if let Some(fake_err) = detect_fake_200_error(&resp_text) {
                    last_status = StatusCode::BAD_GATEWAY;
                    last_code = "fake_200_error".into();
                    last_msg = fake_err;
                    self.breakers.lock().await.record_failure(
                        &provider.id,
                        now_ms(),
                        false,
                        &last_msg,
                    );
                    if failover_enabled && idx + 1 < attempt_list.len() {
                        continue;
                    }
                }
            }
            let resp_json: Option<Value> = serde_json::from_str(&resp_text).ok();

            if passthrough {
                let usage = resp_json
                    .as_ref()
                    .map(|v| decode_response_to_ir(inbound_proto, v).usage)
                    .unwrap_or_default();
                self.record_log(TrafficLogEntry {
                    id: 0,
                    created_at: String::new(),
                    app_id,
                    provider_id: provider.id.clone(),
                    provider_name: provider.name.clone(),
                    model_id: mapped_model.clone(),
                    inbound_proto: inbound_proto.into(),
                    upstream_proto: upstream_proto.into(),
                    status_code: 200,
                    ttfb_ms,
                    total_ms: started_at.elapsed().as_millis() as i64,
                    input_tokens: usage.input_tokens,
                    output_tokens: usage.output_tokens,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    estimated_cost_usd: estimate_cost_usd(
                        &mapped_model,
                        usage.input_tokens,
                        usage.output_tokens,
                    ),
                    is_failover,
                    is_official_fallback: is_official,
                    error_code: String::new(),
                    error_summary: String::new(),
                });
                let mut builder = Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", ct);
                for (k, v) in &meta_headers {
                    if let (Ok(hn), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_bytes()),
                        HeaderValue::from_str(v),
                    ) {
                        builder = builder.header(hn, hv);
                    }
                }
                return builder.body(Body::from(resp_text)).unwrap();
            }

            let mut ir =
                decode_response_to_ir(upstream_proto, resp_json.as_ref().unwrap_or(&json!({})));
            if ir.model.is_empty() {
                ir.model = mapped_model.clone();
            }
            self.record_log(TrafficLogEntry {
                id: 0,
                created_at: String::new(),
                app_id,
                provider_id: provider.id.clone(),
                provider_name: provider.name.clone(),
                model_id: mapped_model.clone(),
                inbound_proto: inbound_proto.into(),
                upstream_proto: upstream_proto.into(),
                status_code: 200,
                ttfb_ms,
                total_ms: started_at.elapsed().as_millis() as i64,
                input_tokens: ir.usage.input_tokens,
                output_tokens: ir.usage.output_tokens,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                estimated_cost_usd: estimate_cost_usd(
                    &mapped_model,
                    ir.usage.input_tokens,
                    ir.usage.output_tokens,
                ),
                is_failover,
                is_official_fallback: is_official,
                error_code: String::new(),
                error_summary: String::new(),
            });

            if is_stream {
                let body_str = encode_ir_to_sse_frames(inbound_proto, &ir).join("");
                let mut builder = Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/event-stream; charset=utf-8")
                    .header("cache-control", "no-cache");
                for (k, v) in &meta_headers {
                    if let (Ok(hn), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_bytes()),
                        HeaderValue::from_str(v),
                    ) {
                        builder = builder.header(hn, hv);
                    }
                }
                return builder.body(Body::from(body_str)).unwrap();
            }
            return json_response(
                StatusCode::OK,
                encode_ir_to_response(inbound_proto, &ir),
                &meta_headers,
            );
        }

        self.record_log(TrafficLogEntry {
            id: 0,
            created_at: String::new(),
            app_id,
            provider_id: last_provider.id,
            provider_name: last_provider.name,
            model_id: requested_model,
            inbound_proto: inbound_proto.into(),
            upstream_proto: last_up_proto,
            status_code: last_status.as_u16(),
            ttfb_ms: started_at.elapsed().as_millis() as i64,
            total_ms: started_at.elapsed().as_millis() as i64,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            estimated_cost_usd: 0.0,
            is_failover: attempt_list.len() > 1,
            is_official_fallback: false,
            error_code: last_code.clone(),
            error_summary: last_msg.clone(),
        });
        json_response(
            last_status,
            json!({"error":{"code":last_code,"message":last_msg}}),
            &[],
        )
    }
}

/// 聚合模式模型路由解析：优先 `<provider_id>/<model>` 显式前缀，其次精确模型匹配，最后兜底原候选顺序
fn select_aggregate_candidates(
    requested_model: &str,
    candidates: &[ProviderRecord],
) -> (String, Vec<ProviderRecord>) {
    if let Some((pid, real_model)) = requested_model.split_once('/') {
        if let Some(pos) = candidates.iter().position(|p| p.id == pid) {
            let mut out = vec![candidates[pos].clone()];
            for (i, p) in candidates.iter().enumerate() {
                if i != pos {
                    out.push(p.clone());
                }
            }
            return (real_model.to_string(), out);
        }
    }
    let req_low = requested_model.trim().to_ascii_lowercase();
    let mut exact = Vec::new();
    let mut rest = Vec::new();
    for p in candidates {
        let owns_exact = p.default_model.eq_ignore_ascii_case(&req_low)
            || p.models.iter().any(|m| {
                m.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.eq_ignore_ascii_case(&req_low))
            });
        if owns_exact {
            exact.push(p.clone());
        } else {
            rest.push(p.clone());
        }
    }
    if !exact.is_empty() {
        exact.extend(rest);
        return (requested_model.to_string(), exact);
    }
    (requested_model.to_string(), candidates.to_vec())
}

fn build_upstream_request(
    client: &reqwest::Client,
    provider: &ProviderRecord,
    target_protocol: &str,
    payload: &Value,
    stream: bool,
) -> (String, reqwest::RequestBuilder) {
    let base = provider.base_url.trim_end_matches('/');
    let url = match target_protocol {
        "anthropic-messages" => {
            if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            }
        }
        "openai-responses" => format!("{base}/responses"),
        "google-generative-ai" => {
            let model = payload
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&provider.default_model);
            let encoded = urlencoding::encode(model);
            let action = if stream {
                "streamGenerateContent?alt=sse"
            } else {
                "generateContent"
            };
            let sep = if action.contains('?') { '&' } else { '?' };
            if provider.api_key.is_empty() {
                format!("{base}/models/{encoded}:{action}")
            } else {
                format!(
                    "{base}/models/{encoded}:{action}{sep}key={}",
                    urlencoding::encode(&provider.api_key)
                )
            }
        }
        _ => format!("{base}/chat/completions"),
    };

    let mut req = client.post(&url).header("content-type", "application/json");
    if let Some(extra) = provider
        .provider_config
        .get("headers")
        .and_then(Value::as_object)
    {
        for (k, v) in extra {
            if let Some(s) = v.as_str() {
                req = req.header(k.as_str(), s);
            }
        }
    }
    match target_protocol {
        "anthropic-messages" => {
            if !provider.api_key.is_empty() {
                req = req.header("x-api-key", &provider.api_key);
            }
            req = req.header("anthropic-version", "2023-06-01");
        }
        "google-generative-ai" => {}
        _ => {
            if !provider.api_key.is_empty() {
                req = req.bearer_auth(&provider.api_key);
            }
        }
    }

    let body = if target_protocol == "google-generative-ai" {
        let mut copy = payload.clone();
        if let Some(obj) = copy.as_object_mut() {
            obj.remove("model");
        }
        copy
    } else {
        payload.clone()
    };
    (url, req.json(&body))
}

fn json_response(status: StatusCode, body: Value, extra: &[(&'static str, String)]) -> Response {
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store");
    for (k, v) in extra {
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder
        .body(Body::from(serde_json::to_vec(&body).unwrap_or_default()))
        .unwrap()
}

fn stream_response(
    content_type: &str,
    rx: mpsc::Receiver<Result<Bytes, std::io::Error>>,
    extra: &[(&'static str, String)],
) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", content_type)
        .header("cache-control", "no-cache");
    for (k, v) in extra {
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .unwrap()
}

// === axum 路由处理函数 ===

async fn handle_health(State(router): State<Arc<LocalRouter>>, headers: HeaderMap) -> Response {
    if headers.contains_key("origin") {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"origin_denied"}}),
            &[],
        );
    }
    let port = router
        .server
        .lock()
        .await
        .as_ref()
        .map(|s| s.port)
        .unwrap_or(0);
    json_response(
        StatusCode::OK,
        json!({"ok":true,"port":port,"app":"clawpanel-switch-router"}),
        &[],
    )
}

async fn handle_default_models(
    State(router): State<Arc<LocalRouter>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    router.handle_models("default", &headers, &query).await
}

async fn handle_app_models(
    State(router): State<Arc<LocalRouter>>,
    AxumPath(app_id): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    router.handle_models(&app_id, &headers, &query).await
}

async fn handle_default_anthropic(
    State(router): State<Arc<LocalRouter>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    router
        .handle_chat(ChatInbound {
            app_id: "default".into(),
            inbound_proto: "anthropic-messages",
            model_from_path: None,
            stream_from_path: false,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

async fn handle_app_anthropic(
    State(router): State<Arc<LocalRouter>>,
    AxumPath(app_id): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    router
        .handle_chat(ChatInbound {
            app_id,
            inbound_proto: "anthropic-messages",
            model_from_path: None,
            stream_from_path: false,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

async fn handle_default_openai_chat(
    State(router): State<Arc<LocalRouter>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    router
        .handle_chat(ChatInbound {
            app_id: "default".into(),
            inbound_proto: "openai-completions",
            model_from_path: None,
            stream_from_path: false,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

async fn handle_app_openai_chat(
    State(router): State<Arc<LocalRouter>>,
    AxumPath(app_id): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    router
        .handle_chat(ChatInbound {
            app_id,
            inbound_proto: "openai-completions",
            model_from_path: None,
            stream_from_path: false,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

async fn handle_default_openai_responses(
    State(router): State<Arc<LocalRouter>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    router
        .handle_chat(ChatInbound {
            app_id: "default".into(),
            inbound_proto: "openai-responses",
            model_from_path: None,
            stream_from_path: false,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

async fn handle_app_openai_responses(
    State(router): State<Arc<LocalRouter>>,
    AxumPath(app_id): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    router
        .handle_chat(ChatInbound {
            app_id,
            inbound_proto: "openai-responses",
            model_from_path: None,
            stream_from_path: false,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

fn parse_gemini_tail(tail: &str) -> (Option<String>, bool) {
    let trimmed = tail.trim_start_matches('/');
    if let Some((model, action)) = trimmed.split_once(':') {
        let decoded = urlencoding::decode(model)
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| model.to_string());
        (Some(decoded), action == "streamGenerateContent")
    } else {
        (None, false)
    }
}

async fn handle_default_gemini(
    State(router): State<Arc<LocalRouter>>,
    AxumPath(tail): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let (model, stream) = parse_gemini_tail(&tail);
    router
        .handle_chat(ChatInbound {
            app_id: "default".into(),
            inbound_proto: "google-generative-ai",
            model_from_path: model,
            stream_from_path: stream,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

async fn handle_app_gemini(
    State(router): State<Arc<LocalRouter>>,
    AxumPath((app_id, tail)): AxumPath<(String, String)>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let (model, stream) = parse_gemini_tail(&tail);
    router
        .handle_chat(ChatInbound {
            app_id,
            inbound_proto: "google-generative-ai",
            model_from_path: model,
            stream_from_path: stream,
            headers,
            query,
            body_bytes: body,
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{
        normalize_provider_input, query_traffic_conn, upsert_app_binding_conn, upsert_provider_conn,
    };

    #[tokio::test]
    async fn end_to_end_failover_live_sse_translation_and_large_payload() {
        // 1. 故障上游（429）
        let bad_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let bad_port = bad_listener.local_addr().unwrap().port();
        let bad_app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    axum::Json(json!({"error":{"message":"rate limited"}})),
                )
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(bad_listener, bad_app).await;
        });

        // 2. 健康上游（支持流式与大请求体）
        let ok_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let ok_port = ok_listener.local_addr().unwrap().port();
        let ok_app = Router::new()
            .route(
                "/v1/chat/completions",
                post(|body: Bytes| async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    if parsed["stream"] == true {
                        let sse = format!(
                            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                            json!({"id":"c1","model":parsed["model"],"choices":[{"index":0,"delta":{"content":"Rust "},"finish_reason":null}]}),
                            json!({"id":"c1","model":parsed["model"],"choices":[{"index":0,"delta":{"content":"Router!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":60,"completion_tokens":15}})
                        );
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("content-type", "text/event-stream")
                            .body(Body::from(sse))
                            .unwrap()
                    } else {
                        json_response(
                            StatusCode::OK,
                            json!({
                                "id":"c2","object":"chat.completion","model":parsed["model"],
                                "choices":[{"index":0,"message":{"role":"assistant","content":format!("bytes={}", body.len())},"finish_reason":"stop"}],
                                "usage":{"prompt_tokens":150,"completion_tokens":10}
                            }),
                            &[],
                        )
                    }
                }),
            )
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES));
        tokio::spawn(async move {
            let _ = axum::serve(ok_listener, ok_app).await;
        });

        let dir =
            std::env::temp_dir().join(format!("clawpanel-rust-router-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let conn = open_db_at(&dir).unwrap();
        let token = get_router_settings_conn(&conn).unwrap().token;
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-bad","name":"故障主站","protocol":"openai-completions",
                    "baseUrl":format!("http://127.0.0.1:{bad_port}/v1"),"apiKey":"sk-bad",
                    "models":[{"id":"deepseek-chat"}],"defaultModel":"deepseek-chat"
                }),
                None,
                10,
            )
            .unwrap(),
        )
        .unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-good","name":"健康备站","protocol":"openai-completions",
                    "baseUrl":format!("http://127.0.0.1:{ok_port}/v1"),"apiKey":"sk-good",
                    "models":[{"id":"deepseek-chat"}],"defaultModel":"deepseek-chat"
                }),
                None,
                20,
            )
            .unwrap(),
        )
        .unwrap();
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                active_provider_id: "p-bad".into(),
                active_model_id: "deepseek-chat".into(),
                tier_models: json!({"sonnet": "deepseek-chat"}),
                failover_chain: vec!["p-good".into()],
                failover_enabled: true,
                official_fallback: false,
                last_synced_hash: String::new(),
                updated_at: String::new(),
            },
        )
        .unwrap();
        drop(conn);

        let router = Arc::new(LocalRouter::new(Some(dir.clone())));
        let st = router.start(Some(0)).await.unwrap();
        let base_url = st["baseUrl"].as_str().unwrap().to_string();
        let client = reqwest::Client::new();

        // 1. Anthropic SSE -> 429 Failover -> OpenAI -> 翻译回 Anthropic SSE
        let resp1 = client
            .post(format!("{base_url}/app/claude-code/v1/messages"))
            .header("x-api-key", &token)
            .json(&json!({
                "model":"claude-sonnet-4-5","stream":true,"max_tokens":128,
                "messages":[{"role":"user","content":"hello"}]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp1.status(), StatusCode::OK);
        assert_eq!(
            resp1
                .headers()
                .get("x-clawpanel-provider")
                .and_then(|v| v.to_str().ok()),
            Some("p-good")
        );
        assert_eq!(
            resp1
                .headers()
                .get("x-clawpanel-failover")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        let sse = resp1.text().await.unwrap();
        assert!(sse.contains("event: message_start"));
        assert!(sse.contains("Rust "));
        assert!(sse.contains("Router!"));
        assert!(sse.contains("event: message_stop"));

        // 2. >2MB 请求体直通验证
        let big = "B".repeat(2_200_000);
        let resp2 = client
            .post(format!("{base_url}/app/claude-code/v1/chat/completions"))
            .bearer_auth(&token)
            .json(&json!({
                "model":"deepseek-chat","stream":false,
                "messages":[{"role":"user","content":big}]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp2.status(), StatusCode::OK);
        let body2: Value = resp2.json().await.unwrap();
        let reply = body2["choices"][0]["message"]["content"].as_str().unwrap();
        assert!(reply.starts_with("bytes=22"));

        // 3. 拒绝带 Origin 跨站请求
        let resp3 = client
            .get(format!("{base_url}/app/claude-code/v1/models"))
            .bearer_auth(&token)
            .header("origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(resp3.status(), StatusCode::FORBIDDEN);

        // 等待异步记账落盘
        tokio::time::sleep(Duration::from_millis(80)).await;
        let conn2 = open_db_at(&dir).unwrap();
        let traffic = query_traffic_conn(&conn2, Some("claude-code"), None, None, 20, 0).unwrap();
        assert_eq!(traffic["items"].as_array().unwrap().len(), 2);
        assert_eq!(traffic["today"]["failoverCount"], 2);
        drop(conn2);

        let _ = router.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
