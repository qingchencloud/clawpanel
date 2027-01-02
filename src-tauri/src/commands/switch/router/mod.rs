//! 通用本地智能路由代理（Rust 桌面端，基于 axum + reqwest）
//!
//! 特性（与 Node Web 端 `scripts/switch/router.js` 完全对等）：
//! - 仅监听 127.0.0.1 回环，校验本机令牌并拒绝浏览器 `Origin`（防 DNS Rebinding / CSRF）；
//! - 原生支持 `Transfer-Encoding: chunked` 与最大 64MB 请求体；
//! - 4 协议入口（Anthropic / OpenAI Chat / OpenAI Responses / Gemini）+ `/app/:app_id/...` 归因；
//! - 官方通道（`clawpanel-official`）一等主线路与兜底支持 + 非白名单模型自动映射；
//! - 全矩阵 12 组跨协议实时 SSE 流转译 + 增量 UTF-8/行缓冲 + Prompt Cache 计费与渠道倍率；
//! - 翻译后执行 Rectifier、伪 200 拦截与 `HalfOpen` 探针 RAII 防死锁守卫；
//! - 全量元数据写入 `switch.db` 的 `request_logs`（不记录对话正文）。

pub mod circuit_breaker;
pub mod probe;
pub mod rectifier;
pub mod wire_codec;

use self::circuit_breaker::{is_failover_status, now_ms, CircuitBreakerRegistry};
use self::rectifier::{
    detect_fake_200_error, detect_fake_200_in_sse_chunk, estimate_cost_with_multiplier,
    is_explicit_non_thinking_model, match_custom_pricing, rectify_request, sanitize_error_text,
    RectifierConfig,
};
use self::wire_codec::{
    decode_request_to_ir, decode_response_to_ir, encode_ir_to_request, encode_ir_to_response,
    encode_ir_to_sse_frames, resolve_mapped_model, CrossProtocolSseTranslator, SseUsageSniffer,
};
use crate::commands::switch::db::{
    get_app_binding_conn, get_meta_json_conn, get_outbound_proxy_conn, get_router_settings_conn,
    insert_traffic_log_conn, list_model_pricing_conn, list_providers_private_conn, open_db_at,
    AppBindingRecord, ProviderRecord, RouterSettings, TrafficLogEntry,
};
use crate::commands::switch::presets_net::{
    get_cached_http_client_for_proxy, resolve_official_provider, resolve_provider_api_key,
    validate_outbound_url,
};
use axum::{
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path as AxumPath, Query, State},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::Response,
    routing::{get, post},
    Router,
};
use chrono::{DateTime, Local, NaiveTime, TimeZone, Utc};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_stream::wrappers::ReceiverStream;

const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const OFFICIAL_PROVIDER_ID: &str = "clawpanel-official";
const AUTH_CACHE_TTL: Duration = Duration::from_secs(2);
const AUTH_REFRESH_MIN_GAP: Duration = Duration::from_millis(200);
const LOG_QUEUE_CAP: usize = 4096;

struct RunningServer {
    port: u16,
    shutdown_tx: oneshot::Sender<()>,
}

#[derive(Clone)]
struct CachedRouterSettings {
    settings: RouterSettings,
    loaded_at: Instant,
}

enum LogWorkerMsg {
    Record {
        entry: Box<TrafficLogEntry>,
        cost_multiplier: f64,
    },
    Flush(oneshot::Sender<()>),
}

pub struct LocalRouter {
    base_openclaw_dir: Option<PathBuf>,
    default_client: reqwest::Client,
    server: Mutex<Option<RunningServer>>,
    active_port: AtomicU16,
    breakers: StdMutex<CircuitBreakerRegistry>,
    settings_cache: StdMutex<Option<CachedRouterSettings>>,
    log_tx: StdMutex<Option<mpsc::Sender<LogWorkerMsg>>>,
}

static GLOBAL_ROUTER: LazyLock<Arc<LocalRouter>> =
    LazyLock::new(|| Arc::new(LocalRouter::new(None)));

pub fn global_router() -> Arc<LocalRouter> {
    GLOBAL_ROUTER.clone()
}

/// HalfOpen 探针 RAII 守卫：一旦请求被取消、超时或提前退出且尚未记录结果，立即按 lease_id 释放探针锁
struct ProbeLeaseGuard {
    router: Arc<LocalRouter>,
    provider_id: String,
    lease_id: u64,
    active: bool,
}

impl ProbeLeaseGuard {
    fn new(router: Arc<LocalRouter>, provider_id: String, lease_id: u64) -> Self {
        Self {
            router,
            provider_id,
            lease_id,
            active: lease_id > 0,
        }
    }

    fn commit(&mut self) {
        self.active = false;
    }
}

impl Drop for ProbeLeaseGuard {
    fn drop(&mut self) {
        if self.active && self.lease_id > 0 {
            let mut cb = self
                .router
                .breakers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            cb.release_probe_lease(&self.provider_id, self.lease_id);
        }
    }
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

fn local_day_utc_bounds() -> (String, String) {
    let now_local = Local::now();
    let today_date = now_local.date_naive();
    let midnight = NaiveTime::from_hms_opt(0, 0, 0).unwrap_or_default();
    let start_naive = today_date.and_time(midnight);
    let start_local = Local
        .from_local_datetime(&start_naive)
        .earliest()
        .or_else(|| Local.from_local_datetime(&start_naive).latest())
        .unwrap_or(now_local);
    let start_utc: DateTime<Utc> = start_local.with_timezone(&Utc);
    let end_utc = start_utc + chrono::Duration::days(1);
    (
        start_utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        end_utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
}

fn query_local_today_summary(conn: &rusqlite::Connection) -> Result<Value, String> {
    let (start_iso, end_iso) = local_day_utc_bounds();
    conn.query_row(
        "SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0),
            COALESCE(AVG(CASE WHEN ttfb_ms > 0 THEN ttfb_ms END), 0),
            COALESCE(SUM(input_tokens), 0),
            COALESCE(SUM(output_tokens), 0),
            COALESCE(SUM(cache_read_tokens), 0),
            COALESCE(SUM(cache_write_tokens), 0),
            COALESCE(SUM(estimated_cost_usd), 0.0),
            COALESCE(SUM(is_failover), 0)
         FROM request_logs WHERE created_at >= ?1 AND created_at < ?2",
        rusqlite::params![start_iso, end_iso],
        |r| {
            let total: i64 = r.get(0)?;
            let ok: i64 = r.get(1)?;
            let avg_ttfb: f64 = r.get(2)?;
            let input_tokens: i64 = r.get(3)?;
            let output_tokens: i64 = r.get(4)?;
            let cache_read_tokens: i64 = r.get(5)?;
            let cache_write_tokens: i64 = r.get(6)?;
            let cost_usd: f64 = r.get(7)?;
            let failovers: i64 = r.get(8)?;
            let success_rate = if total > 0 {
                ((ok as f64 / total as f64) * 1000.0).round() / 10.0
            } else {
                100.0
            };
            Ok(json!({
                "requests": total,
                "successCount": ok,
                "successRate": success_rate,
                "avgTtfbMs": avg_ttfb.round() as i64,
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "cacheReadTokens": cache_read_tokens,
                "cacheWriteTokens": cache_write_tokens,
                "estimatedCostUsd": (cost_usd * 10000.0).round() / 10000.0,
                "failoverCount": failovers,
            }))
        },
    )
    .map_err(|e| format!("汇总今日流量失败: {e}"))
}

fn constant_time_str_eq(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    let mut diff = 0u8;
    for (x, y) in ha.iter().zip(hb.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

/// 严格校验 Host 头必须为本地回环（仅 127.0.0.1 / localhost / [::1]，可选合法端口），防御 DNS Rebinding
fn is_valid_loopback_host(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty()
        || s.contains('@')
        || s.contains('/')
        || s.contains('\\')
        || s.chars().any(char::is_whitespace)
    {
        return false;
    }
    if let Some(rest) = s.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return false;
        };
        if addr != "::1" {
            return false;
        }
        if after.is_empty() {
            return true;
        }
        let Some(port_str) = after.strip_prefix(':') else {
            return false;
        };
        return port_str.parse::<u16>().is_ok_and(|p| p > 0);
    }
    let (host_part, port_part) = match s.split_once(':') {
        Some((h, p)) => {
            if p.contains(':') {
                return false;
            }
            if !p.parse::<u16>().is_ok_and(|v| v > 0) {
                return false;
            }
            (h, Some(p))
        }
        None => (s, None),
    };
    let _ = port_part;
    host_part == "127.0.0.1" || host_part.eq_ignore_ascii_case("localhost")
}

/// 校验本地请求入口安全门禁：合法回环 Host + 拦截浏览器 Origin 与 Fetch Metadata 跨站头
fn check_request_security(headers: &HeaderMap, is_health: bool) -> Result<(), Box<Response>> {
    let mut host_iter = headers.get_all("host").iter();
    let Some(first_host) = host_iter.next() else {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"host_denied","message":"Missing loopback Host header"}}),
            &[],
        )));
    };
    if host_iter.next().is_some() {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"host_denied","message":"Duplicate Host header"}}),
            &[],
        )));
    }
    let Ok(host_str) = first_host.to_str() else {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"host_denied","message":"Invalid Host header"}}),
            &[],
        )));
    };
    if !is_valid_loopback_host(host_str) {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"host_denied","message":"Non-loopback Host header is not allowed on local router"}}),
            &[],
        )));
    }

    if headers.contains_key("origin") {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"origin_denied","message":"Browser origin is not allowed on local router"}}),
            &[],
        )));
    }

    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if !is_health || !sfs.trim().eq_ignore_ascii_case("none") {
            return Err(Box::new(json_response(
                StatusCode::FORBIDDEN,
                json!({"error":{"code":"cross_site_denied","message":"Browser cross-site request is not allowed on local router"}}),
                &[],
            )));
        }
    }
    if let Some(sfm) = headers.get("sec-fetch-mode").and_then(|v| v.to_str().ok()) {
        let mode = sfm.trim();
        let allowed_mode = if is_health {
            mode.eq_ignore_ascii_case("navigate") || mode.eq_ignore_ascii_case("cors")
        } else {
            // Node.js undici fetch() 会自动附带 Sec-Fetch-Mode: cors（无 Origin 与 Sec-Fetch-Site），
            // 仅放行 cors，真实浏览器的 cors 请求会被 Origin / Sec-Fetch-Site / Sec-Fetch-Dest 拦截
            mode.eq_ignore_ascii_case("cors")
        };
        if !allowed_mode {
            return Err(Box::new(json_response(
                StatusCode::FORBIDDEN,
                json!({"error":{"code":"browser_fetch_denied","message":"Browser fetch request is not allowed on local router"}}),
                &[],
            )));
        }
    }
    if !is_health && headers.contains_key("sec-fetch-dest") {
        return Err(Box::new(json_response(
            StatusCode::FORBIDDEN,
            json!({"error":{"code":"browser_fetch_denied","message":"Browser fetch request is not allowed on local router"}}),
            &[],
        )));
    }
    Ok(())
}

/// 检查流式首包窥探是否已接收到至少一个完整有效载荷（跳过 `: keepalive` 注释行与空行）
fn has_complete_first_sse_payload(probe_str: &str) -> bool {
    let trimmed = probe_str.trim_start();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('{') {
        return serde_json::from_str::<Value>(trimmed).is_ok();
    }
    let mut data_lines: Vec<&str> = Vec::new();
    for seg in probe_str.split_inclusive('\n') {
        let line = seg.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            if !data_lines.is_empty() {
                return true;
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        if let Some(rest) = line.trim_start().strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(payload);
            let joined = data_lines.join("\n");
            let jtrimmed = joined.trim();
            if jtrimmed == "[DONE]" || serde_json::from_str::<Value>(jtrimmed).is_ok() {
                return true;
            }
        }
    }
    false
}

impl LocalRouter {
    pub fn new(base_openclaw_dir: Option<PathBuf>) -> Self {
        let default_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            base_openclaw_dir,
            default_client,
            server: Mutex::new(None),
            active_port: AtomicU16::new(0),
            breakers: StdMutex::new(CircuitBreakerRegistry::new(3, 30)),
            settings_cache: StdMutex::new(None),
            log_tx: StdMutex::new(None),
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

    fn update_settings_cache(&self, settings: &RouterSettings) {
        {
            let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
            cb.configure(settings.failover_threshold, settings.cooldown_secs);
        }
        let mut cache = self
            .settings_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *cache = Some(CachedRouterSettings {
            settings: settings.clone(),
            loaded_at: Instant::now(),
        });
    }

    async fn refresh_settings_from_db(&self) -> Result<RouterSettings, String> {
        let dir = self.resolved_openclaw_dir();
        let settings = tokio::task::spawn_blocking(move || {
            let conn = open_db_at(&dir)?;
            get_router_settings_conn(&conn)
        })
        .await
        .map_err(|e| format!("后台读取路由配置失败: {e}"))??;
        self.update_settings_cache(&settings);
        Ok(settings)
    }

    fn ensure_log_sender(&self) -> Option<mpsc::Sender<LogWorkerMsg>> {
        let mut guard = self.log_tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref tx) = *guard {
            if !tx.is_closed() {
                return Some(tx.clone());
            }
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return None;
        };
        let (tx, mut rx) = mpsc::channel::<LogWorkerMsg>(LOG_QUEUE_CAP);
        let dir = self.resolved_openclaw_dir();
        let is_default_dir = self.base_openclaw_dir.is_none();
        handle.spawn_blocking(move || {
            while let Some(first_msg) = rx.blocking_recv() {
                let mut conn_opt: Option<rusqlite::Connection> = None;
                let mut pricing_cache: Option<Vec<Value>> = None;
                let mut pending_flushes: Vec<oneshot::Sender<()>> = Vec::new();
                let mut batch = vec![first_msg];
                while let Ok(more) = rx.try_recv() {
                    batch.push(more);
                    if batch.len() >= 64 {
                        break;
                    }
                }
                let mut wrote_any = false;
                for msg in batch {
                    match msg {
                        LogWorkerMsg::Flush(ack) => pending_flushes.push(ack),
                        LogWorkerMsg::Record {
                            mut entry,
                            cost_multiplier,
                        } => {
                            if conn_opt.is_none() {
                                conn_opt = open_db_at(&dir).ok();
                            }
                            let Some(ref conn) = conn_opt else {
                                continue;
                            };
                            if entry.input_tokens > 0
                                || entry.output_tokens > 0
                                || entry.cache_read_tokens > 0
                                || entry.cache_write_tokens > 0
                            {
                                if pricing_cache.is_none() {
                                    pricing_cache =
                                        Some(list_model_pricing_conn(conn).unwrap_or_default());
                                }
                                let custom = pricing_cache
                                    .as_deref()
                                    .and_then(|rows| match_custom_pricing(&entry.model_id, rows));
                                entry.estimated_cost_usd = estimate_cost_with_multiplier(
                                    &entry.model_id,
                                    entry.input_tokens,
                                    entry.output_tokens,
                                    entry.cache_read_tokens,
                                    entry.cache_write_tokens,
                                    custom,
                                    cost_multiplier,
                                );
                            }
                            entry.error_summary = sanitize_error_text(&entry.error_summary);
                            if insert_traffic_log_conn(conn, &entry).is_ok() {
                                wrote_any = true;
                            }
                        }
                    }
                }
                // 批次处理完毕立即释放 SQLite 连接，避免 Windows 下持有 WAL 文件句柄影响清理
                drop(conn_opt);
                if wrote_any {
                    #[cfg(not(test))]
                    if is_default_dir {
                        crate::tray::notify_traffic_updated();
                    }
                    let _ = is_default_dir;
                }
                for ack in pending_flushes {
                    let _ = ack.send(());
                }
            }
        });
        *guard = Some(tx.clone());
        Some(tx)
    }

    async fn flush_logs(&self) {
        let tx = {
            let guard = self.log_tx.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        if let Some(tx) = tx {
            let (ack_tx, ack_rx) = oneshot::channel();
            if tx.send(LogWorkerMsg::Flush(ack_tx)).await.is_ok() {
                let _ = tokio::time::timeout(Duration::from_secs(2), ack_rx).await;
            }
        }
    }

    pub async fn reset_breaker(&self, provider_id: &str) {
        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
        cb.reset(provider_id);
    }

    pub async fn reload_settings(&self) {
        let _ = self.refresh_settings_from_db().await;
    }

    pub async fn status(&self) -> Result<Value, String> {
        let dir = self.resolved_openclaw_dir();
        let (settings, today) = tokio::task::spawn_blocking(move || {
            let conn = open_db_at(&dir)?;
            let settings = get_router_settings_conn(&conn)?;
            let today = query_local_today_summary(&conn)?;
            Ok::<_, String>((settings, today))
        })
        .await
        .map_err(|e| format!("查询路由状态失败: {e}"))??;
        self.update_settings_cache(&settings);
        let (running, active_port) = {
            let guard = self.server.lock().await;
            match guard.as_ref() {
                Some(s) => (true, s.port),
                None => (false, settings.port),
            }
        };
        let breakers = self
            .breakers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot(now_ms());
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
        let settings = self.refresh_settings_from_db().await?;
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
            self.active_port.store(bound_port, Ordering::Relaxed);
        }
        self.status().await
    }

    pub async fn stop(&self) -> Result<Value, String> {
        let prev = {
            let mut guard = self.server.lock().await;
            self.active_port.store(0, Ordering::Relaxed);
            guard.take()
        };
        if let Some(srv) = prev {
            let _ = srv.shutdown_tx.send(());
        }
        self.flush_logs().await;
        self.status().await
    }

    pub async fn ensure_auto_started(self: &Arc<Self>) {
        let should_start = self
            .refresh_settings_from_db()
            .await
            .is_ok_and(|s| s.auto_start);
        if should_start {
            if let Err(err) = self.start(None).await {
                eprintln!("[switch/router] 自动启动本地路由失败: {err}");
            }
        }
    }

    /// 在 spawn_blocking 中一次性读取路由所需 DB 上下文，彻底避免在 Tokio 异步工作线程阻塞等待 SQLite 锁
    async fn load_request_context_async(
        &self,
        app_id: &str,
    ) -> Result<
        (
            Option<AppBindingRecord>,
            Vec<ProviderRecord>,
            reqwest::Client,
            RectifierConfig,
        ),
        String,
    > {
        let dir = self.resolved_openclaw_dir();
        let app_id_owned = app_id.to_string();
        let fallback_client = self.default_client.clone();
        let (binding, all, client, rectifier_cfg, settings_opt) =
            tokio::task::spawn_blocking(move || {
                let conn = open_db_at(&dir)?;
                let settings_opt = get_router_settings_conn(&conn).ok();
                let all: Vec<ProviderRecord> = list_providers_private_conn(&conn)?
                    .into_iter()
                    .filter(|p| p.enabled && !p.base_url.is_empty())
                    .collect();
                let binding = get_app_binding_conn(&conn, &app_id_owned)?;
                let proxy_cfg =
                    get_outbound_proxy_conn(&conn).unwrap_or_else(|_| json!({"enabled":false}));
                let client =
                    get_cached_http_client_for_proxy(&proxy_cfg, None).unwrap_or(fallback_client);
                let rectifier_cfg: RectifierConfig = get_meta_json_conn(&conn, "router_rectifier")
                    .ok()
                    .flatten()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .unwrap_or_default();
                Ok::<_, String>((binding, all, client, rectifier_cfg, settings_opt))
            })
            .await
            .map_err(|e| format!("读取路由请求上下文失败: {e}"))??;
        if let Some(ref s) = settings_opt {
            self.update_settings_cache(s);
        }
        Ok((binding, all, client, rectifier_cfg))
    }

    async fn assemble_candidates(
        &self,
        binding: Option<&AppBindingRecord>,
        all: &[ProviderRecord],
    ) -> (Vec<ProviderRecord>, Option<String>) {
        let need_official = binding.is_some_and(|b| {
            b.active_provider_id == OFFICIAL_PROVIDER_ID
                || b.official_fallback
                || (b.failover_enabled
                    && b.failover_chain.iter().any(|id| id == OFFICIAL_PROVIDER_ID))
                || b.route_mode == "aggregate"
        }) || all.is_empty();

        let (official_opt, official_err) = if need_official {
            match resolve_official_provider(self.base_openclaw_dir.as_deref()).await {
                Ok(p) => (Some(p), None),
                Err(e) => (None, Some(e)),
            }
        } else {
            (None, None)
        };

        let mut ordered = Vec::new();
        let mut seen = HashSet::new();

        let mut push_by_id = |id: &str| {
            if id.is_empty() || seen.contains(id) {
                return;
            }
            if id == OFFICIAL_PROVIDER_ID {
                if let Some(ref off) = official_opt {
                    seen.insert(id.to_string());
                    ordered.push(off.clone());
                }
                return;
            }
            if let Some(p) = all.iter().find(|p| p.id == id) {
                seen.insert(id.to_string());
                ordered.push(p.clone());
            }
        };

        if let Some(b) = binding {
            // 官方通道作为一等主线路时，直接位于候选队列首位
            push_by_id(&b.active_provider_id);
            if b.failover_enabled {
                for id in &b.failover_chain {
                    push_by_id(id);
                }
            }
            if b.route_mode == "aggregate" {
                for p in all {
                    push_by_id(&p.id);
                }
                push_by_id(OFFICIAL_PROVIDER_ID);
            }
            if b.official_fallback {
                push_by_id(OFFICIAL_PROVIDER_ID);
            }
        }
        drop(push_by_id);

        if ordered.is_empty() {
            ordered = all.to_vec();
            if ordered.is_empty() {
                if let Some(off) = official_opt {
                    ordered.push(off);
                }
            }
        }
        (ordered, official_err)
    }

    async fn check_auth(
        &self,
        headers: &HeaderMap,
        query: &HashMap<String, String>,
    ) -> Result<(), Box<Response>> {
        check_request_security(headers, false)?;

        let provided = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| {
                if s.len() >= 7 && s[..7].eq_ignore_ascii_case("bearer ") {
                    Some(&s[7..])
                } else {
                    None
                }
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
            .or_else(|| query.get("key").map(|s| s.trim()))
            .unwrap_or("");

        // 优先走内存缓存鉴权，减少并发请求时的 SQLite 读取；DB 故障时严格 Fail-Closed，绝不免鉴权放行
        let cached_opt = {
            let guard = self
                .settings_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        let mut expected = String::new();
        let mut need_refresh = true;
        if let Some(ref cached) = cached_opt {
            let tok = cached.settings.token.trim();
            let fresh = cached.loaded_at.elapsed() < AUTH_CACHE_TTL;
            let token_hits = !tok.is_empty() && constant_time_str_eq(provided, tok);
            if fresh && (token_hits || cached.loaded_at.elapsed() < AUTH_REFRESH_MIN_GAP) {
                expected = tok.to_string();
                need_refresh = false;
            }
        }
        if need_refresh {
            match self.refresh_settings_from_db().await {
                Ok(fresh_settings) => {
                    expected = fresh_settings.token.trim().to_string();
                }
                Err(_) => {
                    // DB 锁竞争或不可读：仅当已持有非空合法缓存时才允许用既有缓存核验，否则严格拒绝 (503 Fail-Closed)
                    if let Some(ref cached) = cached_opt {
                        let tok = cached.settings.token.trim();
                        if !tok.is_empty() {
                            expected = tok.to_string();
                        } else {
                            return Err(Box::new(json_response(
                                StatusCode::SERVICE_UNAVAILABLE,
                                json!({"error":{"code":"auth_unavailable","message":"Router auth settings unavailable"}}),
                                &[],
                            )));
                        }
                    } else {
                        return Err(Box::new(json_response(
                            StatusCode::SERVICE_UNAVAILABLE,
                            json!({"error":{"code":"auth_unavailable","message":"Failed to load router auth settings"}}),
                            &[],
                        )));
                    }
                }
            }
        }

        if expected.is_empty() {
            return Err(Box::new(json_response(
                StatusCode::UNAUTHORIZED,
                json!({"error":{"code":"router_token_unconfigured","message":"Local router token is not configured"}}),
                &[],
            )));
        }
        if !constant_time_str_eq(provided, &expected) {
            return Err(Box::new(json_response(
                StatusCode::UNAUTHORIZED,
                json!({"error":{"code":"unauthorized","message":"Invalid local router token"}}),
                &[],
            )));
        }
        Ok(())
    }

    fn record_log(&self, entry: TrafficLogEntry, cost_multiplier: f64) {
        if let Some(tx) = self.ensure_log_sender() {
            let _ = tx.try_send(LogWorkerMsg::Record {
                entry: Box::new(entry),
                cost_multiplier,
            });
            return;
        }
        // 非 Tokio 运行时上下文兜底
        if let Ok(conn) = self.open_db() {
            let mut entry = entry;
            if entry.input_tokens > 0
                || entry.output_tokens > 0
                || entry.cache_read_tokens > 0
                || entry.cache_write_tokens > 0
            {
                let custom = list_model_pricing_conn(&conn)
                    .ok()
                    .and_then(|rows| match_custom_pricing(&entry.model_id, &rows));
                entry.estimated_cost_usd = estimate_cost_with_multiplier(
                    &entry.model_id,
                    entry.input_tokens,
                    entry.output_tokens,
                    entry.cache_read_tokens,
                    entry.cache_write_tokens,
                    custom,
                    cost_multiplier,
                );
            }
            entry.error_summary = sanitize_error_text(&entry.error_summary);
            let _ = insert_traffic_log_conn(&conn, &entry);
        }
    }

    async fn handle_models(
        &self,
        app_id: &str,
        headers: &HeaderMap,
        query: &HashMap<String, String>,
    ) -> Response {
        if let Err(resp) = self.check_auth(headers, query).await {
            return *resp;
        }
        let (binding, all, _, _) = match self.load_request_context_async(app_id).await {
            Ok(ctx) => ctx,
            Err(e) => {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({"error":{"message":sanitize_error_text(&e)}}),
                    &[],
                )
            }
        };
        let (candidates, _) = self.assemble_candidates(binding.as_ref(), &all).await;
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
        if let Err(resp) = self.check_auth(&headers, &query).await {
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

        let (binding, all, outbound_client, rectifier_cfg) =
            match self.load_request_context_async(&app_id).await {
                Ok(ctx) => ctx,
                Err(e) => {
                    return json_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({"error":{"message":sanitize_error_text(&e)}}),
                        &[],
                    )
                }
            };
        let (candidates, official_err) = self.assemble_candidates(binding.as_ref(), &all).await;
        if candidates.is_empty() {
            let msg = if binding
                .as_ref()
                .is_some_and(|b| b.active_provider_id == OFFICIAL_PROVIDER_ID)
            {
                official_err.unwrap_or_else(|| "ClawPanel 官方通道尚未登录或绑定设备".into())
            } else {
                "没有可用的上游模型渠道，请在 ClawPanel 线路与路由页添加".into()
            };
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"error":{"code":"no_provider","message":msg}}),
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
                select_aggregate_candidates(&requested_model, &candidates, binding.as_ref())
            } else {
                (requested_model.clone(), candidates)
            };
        let started_at = Instant::now();

        // 无副作用只读检查，绝不在循环外提前抢占备站 HalfOpen 探针锁；
        // 若已有任意候选处于 HalfOpen 探针在途，严禁 all_open_forced 将并发请求击穿打向上游。
        let (attempt_list, all_open_forced): (Vec<ProviderRecord>, bool) = {
            let cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
            let now = now_ms();
            let candidate_ids: Vec<&str> =
                ordered_candidates.iter().map(|p| p.id.as_str()).collect();
            let any_probe_in_flight = cb.has_any_probe_in_flight(&candidate_ids);
            let any_eligible = ordered_candidates
                .iter()
                .any(|p| cb.peek_can_attempt(&p.id, now));
            if !any_eligible {
                if any_probe_in_flight {
                    return json_response(
                        StatusCode::SERVICE_UNAVAILABLE,
                        json!({"error":{"code":"circuit_open","message":"上游线路正在半开试探恢复中，请稍后重试"}}),
                        &[],
                    );
                }
                (vec![ordered_candidates[0].clone()], true)
            } else {
                (ordered_candidates, false)
            }
        };

        let failover_enabled = binding.as_ref().is_none_or(|b| b.failover_enabled);
        let official_fallback_enabled = binding.as_ref().is_some_and(|b| b.official_fallback);
        let primary_is_official = binding
            .as_ref()
            .is_some_and(|b| b.active_provider_id == OFFICIAL_PROVIDER_ID);
        let openclaw_dir = self.resolved_openclaw_dir();
        let first_byte_timeout =
            Duration::from_secs(rectifier_cfg.first_byte_timeout_secs.clamp(5, 300));
        // 非流式慢推理请求不与首字节超时共用 60s 门限，给予独立长超时 (180s+) 防止误判 Failover 双扣费
        let non_stream_timeout =
            Duration::from_secs(rectifier_cfg.first_byte_timeout_secs.max(180).clamp(5, 600));
        let attempt_timeout = if is_stream {
            first_byte_timeout
        } else {
            non_stream_timeout
        };
        let stream_idle_timeout =
            Duration::from_secs(rectifier_cfg.stream_idle_timeout_secs.clamp(10, 600));

        let mut last_status = StatusCode::BAD_GATEWAY;
        let mut last_code = "upstream_unavailable".to_string();
        let mut last_msg = "All upstream providers failed".to_string();
        let mut last_provider = attempt_list[0].clone();
        let mut last_up_proto = attempt_list[0].protocol.clone();
        let mut attempted_count = 0usize;

        for (idx, provider) in attempt_list.iter().enumerate() {
            // 惰性单站抢锁：仅对当前实际尝试的这一站申请探针租约
            let lease_id = if all_open_forced {
                0
            } else {
                let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                let Some(lid) = cb.try_acquire_attempt(&provider.id, now_ms()) else {
                    continue;
                };
                lid
            };
            attempted_count += 1;
            let mut probe_guard = ProbeLeaseGuard::new(self.clone(), provider.id.clone(), lease_id);
            let is_failover = idx > 0;
            let is_official = provider.id == OFFICIAL_PROVIDER_ID;
            let is_official_fallback_hit =
                is_official && (is_failover || (!primary_is_official && official_fallback_enabled));
            let raw_protocol = provider.protocol.as_str();
            let upstream_proto = map_wire_protocol(raw_protocol);
            let has_remaining_official = attempt_list[idx + 1..]
                .iter()
                .any(|n| n.id == OFFICIAL_PROVIDER_ID);
            let can_failover_next = idx + 1 < attempt_list.len()
                && (failover_enabled || (official_fallback_enabled && has_remaining_official));

            let mut mapped_model =
                resolve_mapped_model(&effective_requested_model, binding.as_ref(), Some(provider));
            if is_official {
                mapped_model = rewrite_official_model(&mapped_model, binding.as_ref(), provider);
            }

            last_provider = provider.clone();
            last_up_proto = upstream_proto.to_string();

            let resolved_key = match resolve_provider_api_key(provider, &openclaw_dir) {
                Ok(k) => k.trim().to_string(),
                Err(err) => {
                    last_status = StatusCode::BAD_GATEWAY;
                    last_code = "secret_ref_unresolved".into();
                    last_msg = sanitize_error_text(&err);
                    {
                        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                        cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                    }
                    probe_guard.commit();
                    if can_failover_next {
                        continue;
                    }
                    break;
                }
            };

            let passthrough = inbound_proto == upstream_proto;

            let upstream_payload = if passthrough {
                let mut copy = incoming.clone();
                if !mapped_model.is_empty() {
                    copy["model"] = json!(mapped_model);
                }
                rectify_request(upstream_proto, &copy, &rectifier_cfg).0
            } else {
                let (pre_rectified, _) = rectify_request(inbound_proto, &incoming, &rectifier_cfg);
                let mut ir = decode_request_to_ir(
                    inbound_proto,
                    &pre_rectified,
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
                ir.stream = is_stream;
                let encoded = encode_ir_to_request(upstream_proto, &ir);
                rectify_request(upstream_proto, &encoded, &rectifier_cfg).0
            };

            let (url, req_builder) = match build_upstream_request(
                &outbound_client,
                provider,
                raw_protocol,
                upstream_proto,
                &resolved_key,
                &headers,
                &upstream_payload,
                is_stream,
            ) {
                Ok(pair) => pair,
                Err(err) => {
                    last_status = StatusCode::BAD_REQUEST;
                    last_code = "invalid_upstream_request".into();
                    last_msg = sanitize_error_text(&err);
                    {
                        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                        cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                    }
                    probe_guard.commit();
                    if can_failover_next {
                        continue;
                    }
                    break;
                }
            };

            let attempt_start = Instant::now();
            let upstream_resp =
                match tokio::time::timeout(attempt_timeout, req_builder.send()).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(err)) => {
                        last_status = StatusCode::BAD_GATEWAY;
                        last_code = "connect_error".into();
                        last_msg = sanitize_error_text(&format!("{url}: {err}"))
                            .chars()
                            .take(240)
                            .collect();
                        {
                            let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                            cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                        }
                        probe_guard.commit();
                        if can_failover_next {
                            continue;
                        }
                        break;
                    }
                    Err(_) => {
                        last_status = StatusCode::GATEWAY_TIMEOUT;
                        last_code = "first_byte_timeout".into();
                        last_msg = if is_stream {
                            format!("上游首字节响应超时 ({}s)", attempt_timeout.as_secs())
                        } else {
                            format!("上游非流式推理超时 ({}s)", attempt_timeout.as_secs())
                        };
                        {
                            let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                            cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                        }
                        probe_guard.commit();
                        if can_failover_next {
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
                let err_text = tokio::time::timeout(attempt_timeout, upstream_resp.text())
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();
                last_status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::BAD_GATEWAY);
                last_code = format!("http_{status_u16}");
                last_msg = if err_text.is_empty() {
                    format!("HTTP {status_u16}")
                } else {
                    sanitize_error_text(&err_text).chars().take(300).collect()
                };
                if is_failover_status(status_u16) {
                    let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                    cb.record_failure(
                        &provider.id,
                        now_ms(),
                        status_u16 == 401 || status_u16 == 403,
                        &last_msg,
                    );
                }
                probe_guard.commit();
                if can_failover_next && is_failover_status(status_u16) {
                    continue;
                }
                self.record_log(
                    TrafficLogEntry {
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
                        is_official_fallback: is_official_fallback_hit,
                        error_code: last_code,
                        error_summary: last_msg,
                    },
                    provider.cost_multiplier,
                );
                return build_text_response(
                    last_status,
                    &ct,
                    err_text,
                    &[
                        ("x-clawpanel-provider", provider.id.clone()),
                        (
                            "x-clawpanel-failover",
                            if is_failover { "true" } else { "" }.to_string(),
                        ),
                    ],
                );
            }

            let mut meta_headers: Vec<(&'static str, String)> = vec![
                ("x-clawpanel-provider", provider.id.clone()),
                ("x-clawpanel-model", mapped_model.clone()),
            ];
            if is_failover {
                meta_headers.push(("x-clawpanel-failover", "true".into()));
            }
            if is_official_fallback_hit {
                meta_headers.push(("x-clawpanel-route-fallback", "official".into()));
            }

            let ct = upstream_resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or(if is_stream {
                    "text/event-stream; charset=utf-8"
                } else {
                    "application/json; charset=utf-8"
                })
                .to_string();

            // 上游在流式请求下返回 application/json 可能是伪 200 错误，先完整读出校验
            let is_json_resp = ct.to_ascii_lowercase().contains("application/json");
            if is_stream && !is_json_resp {
                // 先窥探首包（跳过 `: keepalive` 注释与半包直到首个完整事件帧或 32KB 上限），
                // 确认非伪 200 错误且未立即超时再提交熔断成功与 HTTP 200
                let mut stream = upstream_resp.bytes_stream();
                let mut first_chunks: Vec<Bytes> = Vec::new();
                let mut probe_buf = Vec::new();
                let mut stream_err: Option<(&'static str, StatusCode, String)> = None;

                loop {
                    match tokio::time::timeout(first_byte_timeout, stream.next()).await {
                        Ok(Some(Ok(chunk))) => {
                            if chunk.is_empty() {
                                continue;
                            }
                            first_chunks.push(chunk.clone());
                            if probe_buf.len() < 32768 {
                                probe_buf.extend_from_slice(&chunk);
                            }
                            let probe_str = String::from_utf8_lossy(&probe_buf);
                            if !has_complete_first_sse_payload(&probe_str)
                                && probe_buf.len() < 32768
                            {
                                continue;
                            }
                            if rectifier_cfg.enabled && rectifier_cfg.detect_fake_200_error {
                                if let Some(fake_err) = detect_fake_200_in_sse_chunk(&probe_str) {
                                    stream_err =
                                        Some(("fake_200_error", StatusCode::BAD_GATEWAY, fake_err));
                                }
                            }
                            break;
                        }
                        Ok(Some(Err(e))) => {
                            stream_err = Some((
                                "stream_error",
                                StatusCode::BAD_GATEWAY,
                                sanitize_error_text(&format!("读取上游首包失败: {e}")),
                            ));
                            break;
                        }
                        Ok(None) => {
                            let probe_str = String::from_utf8_lossy(&probe_buf);
                            if rectifier_cfg.enabled && rectifier_cfg.detect_fake_200_error {
                                if let Some(fake_err) = detect_fake_200_in_sse_chunk(&probe_str) {
                                    stream_err =
                                        Some(("fake_200_error", StatusCode::BAD_GATEWAY, fake_err));
                                    break;
                                }
                            }
                            if first_chunks.is_empty()
                                || !has_complete_first_sse_payload(&probe_str)
                            {
                                stream_err = Some((
                                    "empty_stream",
                                    StatusCode::BAD_GATEWAY,
                                    "上游返回空流式响应".into(),
                                ));
                            }
                            break;
                        }
                        Err(_) => {
                            stream_err = Some((
                                "first_byte_timeout",
                                StatusCode::GATEWAY_TIMEOUT,
                                format!("上游流式首包超时 ({}s)", first_byte_timeout.as_secs()),
                            ));
                            break;
                        }
                    }
                }

                if let Some((err_code, err_status, err_msg)) = stream_err {
                    last_status = err_status;
                    last_code = err_code.into();
                    last_msg = sanitize_error_text(&err_msg);
                    {
                        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                        cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                    }
                    probe_guard.commit();
                    if can_failover_next {
                        continue;
                    }
                    self.record_log(
                        TrafficLogEntry {
                            id: 0,
                            created_at: String::new(),
                            app_id: app_id.clone(),
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            model_id: mapped_model,
                            inbound_proto: inbound_proto.into(),
                            upstream_proto: upstream_proto.into(),
                            status_code: err_status.as_u16(),
                            ttfb_ms,
                            total_ms: started_at.elapsed().as_millis() as i64,
                            input_tokens: 0,
                            output_tokens: 0,
                            cache_read_tokens: 0,
                            cache_write_tokens: 0,
                            estimated_cost_usd: 0.0,
                            is_failover,
                            is_official_fallback: is_official_fallback_hit,
                            error_code: last_code.clone(),
                            error_summary: last_msg.clone(),
                        },
                        provider.cost_multiplier,
                    );
                    return json_response(
                        err_status,
                        json!({"error":{"code":last_code,"message":last_msg}}),
                        &meta_headers,
                    );
                }

                // 首包确认健康：提交熔断成功，此后严禁中途切换渠道
                {
                    let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                    cb.record_success(&provider.id);
                }
                probe_guard.commit();

                let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(64);
                let router_clone = self.clone();
                let app_clone = app_id.clone();
                let provider_clone = provider.clone();
                let model_clone = mapped_model.clone();
                let up_proto_str = upstream_proto.to_string();

                if passthrough {
                    tokio::spawn(async move {
                        let mut sniffer = SseUsageSniffer::new(inbound_proto);
                        let mut client_aborted = false;
                        let mut mid_err_code = String::new();
                        let mut mid_err_msg = String::new();

                        for c in first_chunks {
                            sniffer.push_bytes(&c);
                            if tx.send(Ok(c)).await.is_err() {
                                client_aborted = true;
                                break;
                            }
                        }
                        if !client_aborted {
                            loop {
                                // 使用 biased tokio::select! 实时监听客户端断流 (tx.closed())，长推理静默期立即中止上游连接止损
                                let next_item = tokio::select! {
                                    biased;
                                    _ = tx.closed() => {
                                        client_aborted = true;
                                        break;
                                    }
                                    item = tokio::time::timeout(stream_idle_timeout, stream.next()) => item,
                                };
                                match next_item {
                                    Ok(Some(Ok(chunk))) => {
                                        sniffer.push_bytes(&chunk);
                                        if tx.send(Ok(chunk)).await.is_err() {
                                            client_aborted = true;
                                            break;
                                        }
                                    }
                                    Ok(Some(Err(e))) => {
                                        mid_err_code = "stream_error".into();
                                        mid_err_msg = sanitize_error_text(&e.to_string())
                                            .chars()
                                            .take(240)
                                            .collect();
                                        break;
                                    }
                                    Ok(None) => break,
                                    Err(_) => {
                                        mid_err_code = "stream_idle_timeout".into();
                                        mid_err_msg = format!(
                                            "流式空闲超时 ({}s)",
                                            stream_idle_timeout.as_secs()
                                        );
                                        break;
                                    }
                                }
                            }
                        }
                        drop(stream);
                        sniffer.finish();
                        let (status_code, err_code, err_summary) = if client_aborted {
                            (499, "client_aborted".into(), "客户端主动断开连接".into())
                        } else if !mid_err_code.is_empty() {
                            (502, mid_err_code, mid_err_msg)
                        } else {
                            (200, String::new(), String::new())
                        };
                        router_clone.record_log(
                            TrafficLogEntry {
                                id: 0,
                                created_at: String::new(),
                                app_id: app_clone,
                                provider_id: provider_clone.id,
                                provider_name: provider_clone.name,
                                model_id: model_clone,
                                inbound_proto: inbound_proto.into(),
                                upstream_proto: up_proto_str,
                                status_code,
                                ttfb_ms,
                                total_ms: started_at.elapsed().as_millis() as i64,
                                input_tokens: sniffer.usage.input_tokens,
                                output_tokens: sniffer.usage.output_tokens,
                                cache_read_tokens: sniffer.usage.cache_read_tokens,
                                cache_write_tokens: sniffer.usage.cache_write_tokens,
                                estimated_cost_usd: 0.0,
                                is_failover,
                                is_official_fallback: is_official_fallback_hit,
                                error_code: err_code,
                                error_summary: err_summary,
                            },
                            provider_clone.cost_multiplier,
                        );
                    });
                    return stream_response(&ct, rx, &meta_headers);
                }

                // 12 组全矩阵跨协议实时流式翻译
                tokio::spawn(async move {
                    let mut translator = CrossProtocolSseTranslator::new(
                        &up_proto_str,
                        inbound_proto,
                        model_clone.clone(),
                    );
                    let mut client_aborted = false;
                    let mut mid_err_code = String::new();
                    let mut mid_err_msg = String::new();

                    for c in first_chunks {
                        for frame in translator.push_bytes(&c) {
                            if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                client_aborted = true;
                                break;
                            }
                        }
                        if client_aborted || translator.stream_error.is_some() {
                            break;
                        }
                    }
                    if !client_aborted && translator.stream_error.is_none() {
                        loop {
                            let next_item = tokio::select! {
                                biased;
                                _ = tx.closed() => {
                                    client_aborted = true;
                                    break;
                                }
                                item = tokio::time::timeout(stream_idle_timeout, stream.next()) => item,
                            };
                            match next_item {
                                Ok(Some(Ok(chunk))) => {
                                    for frame in translator.push_bytes(&chunk) {
                                        if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                            client_aborted = true;
                                            break;
                                        }
                                    }
                                    if client_aborted || translator.stream_error.is_some() {
                                        break;
                                    }
                                }
                                Ok(Some(Err(e))) => {
                                    mid_err_code = "stream_error".into();
                                    mid_err_msg = sanitize_error_text(&e.to_string())
                                        .chars()
                                        .take(240)
                                        .collect();
                                    break;
                                }
                                Ok(None) => break,
                                Err(_) => {
                                    mid_err_code = "stream_idle_timeout".into();
                                    mid_err_msg = format!(
                                        "流式空闲超时 ({}s)",
                                        stream_idle_timeout.as_secs()
                                    );
                                    break;
                                }
                            }
                        }
                    }
                    drop(stream);
                    if !client_aborted
                        && mid_err_code.is_empty()
                        && translator.stream_error.is_none()
                    {
                        for frame in translator.finish() {
                            if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                client_aborted = true;
                                break;
                            }
                        }
                    }
                    if mid_err_code.is_empty() {
                        if let Some(ref err_s) = translator.stream_error {
                            mid_err_code = "fake_200_error".into();
                            mid_err_msg = err_s.clone();
                        }
                    }
                    let u = translator.usage;
                    let (status_code, err_code, err_summary) = if client_aborted {
                        (499, "client_aborted".into(), "客户端主动断开连接".into())
                    } else if !mid_err_code.is_empty() {
                        (502, mid_err_code, mid_err_msg)
                    } else {
                        (200, String::new(), String::new())
                    };
                    router_clone.record_log(
                        TrafficLogEntry {
                            id: 0,
                            created_at: String::new(),
                            app_id: app_clone,
                            provider_id: provider_clone.id,
                            provider_name: provider_clone.name,
                            model_id: model_clone,
                            inbound_proto: inbound_proto.into(),
                            upstream_proto: up_proto_str,
                            status_code,
                            ttfb_ms,
                            total_ms: started_at.elapsed().as_millis() as i64,
                            input_tokens: u.input_tokens,
                            output_tokens: u.output_tokens,
                            cache_read_tokens: u.cache_read_tokens,
                            cache_write_tokens: u.cache_write_tokens,
                            estimated_cost_usd: 0.0,
                            is_failover,
                            is_official_fallback: is_official_fallback_hit,
                            error_code: err_code,
                            error_summary: err_summary,
                        },
                        provider_clone.cost_multiplier,
                    );
                });
                return stream_response("text/event-stream; charset=utf-8", rx, &meta_headers);
            }

            // 非流式直通 / 流式收到 JSON 错体 / 跨协议单次响应
            let resp_text = match tokio::time::timeout(attempt_timeout, upstream_resp.text()).await
            {
                Ok(Ok(t)) => t,
                Ok(Err(e)) => {
                    last_status = StatusCode::BAD_GATEWAY;
                    last_code = "read_body_error".into();
                    last_msg = sanitize_error_text(&e.to_string())
                        .chars()
                        .take(240)
                        .collect();
                    {
                        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                        cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                    }
                    probe_guard.commit();
                    if can_failover_next {
                        continue;
                    }
                    break;
                }
                Err(_) => {
                    last_status = StatusCode::GATEWAY_TIMEOUT;
                    last_code = "body_timeout".into();
                    last_msg = "读取上游响应正文超时".into();
                    {
                        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                        cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                    }
                    probe_guard.commit();
                    if can_failover_next {
                        continue;
                    }
                    break;
                }
            };

            // 必须在 record_success() 之前检测伪 200 错误体；尾节点或禁 Failover 时也绝不穿透返回 200
            if rectifier_cfg.enabled && rectifier_cfg.detect_fake_200_error {
                if let Some(fake_err) = detect_fake_200_error(&resp_text) {
                    last_status = StatusCode::BAD_GATEWAY;
                    last_code = "fake_200_error".into();
                    last_msg = fake_err;
                    {
                        let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                        cb.record_failure(&provider.id, now_ms(), false, &last_msg);
                    }
                    probe_guard.commit();
                    if can_failover_next {
                        continue;
                    }
                    self.record_log(
                        TrafficLogEntry {
                            id: 0,
                            created_at: String::new(),
                            app_id,
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            model_id: mapped_model,
                            inbound_proto: inbound_proto.into(),
                            upstream_proto: upstream_proto.into(),
                            status_code: 502,
                            ttfb_ms,
                            total_ms: started_at.elapsed().as_millis() as i64,
                            input_tokens: 0,
                            output_tokens: 0,
                            cache_read_tokens: 0,
                            cache_write_tokens: 0,
                            estimated_cost_usd: 0.0,
                            is_failover,
                            is_official_fallback: is_official_fallback_hit,
                            error_code: last_code.clone(),
                            error_summary: last_msg.clone(),
                        },
                        provider.cost_multiplier,
                    );
                    return json_response(
                        StatusCode::BAD_GATEWAY,
                        json!({"error":{"code":last_code,"message":last_msg}}),
                        &meta_headers,
                    );
                }
            }

            {
                let mut cb = self.breakers.lock().unwrap_or_else(|e| e.into_inner());
                cb.record_success(&provider.id);
            }
            probe_guard.commit();

            let resp_json: Option<Value> = serde_json::from_str(&resp_text).ok();

            if passthrough {
                let usage = resp_json
                    .as_ref()
                    .map(|v| decode_response_to_ir(inbound_proto, v).usage)
                    .unwrap_or_default();
                self.record_log(
                    TrafficLogEntry {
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
                        cache_read_tokens: usage.cache_read_tokens,
                        cache_write_tokens: usage.cache_write_tokens,
                        estimated_cost_usd: 0.0,
                        is_failover,
                        is_official_fallback: is_official_fallback_hit,
                        error_code: String::new(),
                        error_summary: String::new(),
                    },
                    provider.cost_multiplier,
                );
                if is_stream {
                    let mut ir = decode_response_to_ir(
                        inbound_proto,
                        resp_json.as_ref().unwrap_or(&json!({})),
                    );
                    if ir.model.is_empty() {
                        ir.model = mapped_model;
                    }
                    let sse_body = encode_ir_to_sse_frames(inbound_proto, &ir).join("");
                    return build_text_response(
                        StatusCode::OK,
                        "text/event-stream; charset=utf-8",
                        sse_body,
                        &meta_headers,
                    );
                }
                return build_text_response(StatusCode::OK, &ct, resp_text, &meta_headers);
            }

            let mut ir =
                decode_response_to_ir(upstream_proto, resp_json.as_ref().unwrap_or(&json!({})));
            if ir.model.is_empty() {
                ir.model = mapped_model.clone();
            }
            self.record_log(
                TrafficLogEntry {
                    id: 0,
                    created_at: String::new(),
                    app_id,
                    provider_id: provider.id.clone(),
                    provider_name: provider.name.clone(),
                    model_id: mapped_model,
                    inbound_proto: inbound_proto.into(),
                    upstream_proto: upstream_proto.into(),
                    status_code: 200,
                    ttfb_ms,
                    total_ms: started_at.elapsed().as_millis() as i64,
                    input_tokens: ir.usage.input_tokens,
                    output_tokens: ir.usage.output_tokens,
                    cache_read_tokens: ir.usage.cache_read_tokens,
                    cache_write_tokens: ir.usage.cache_write_tokens,
                    estimated_cost_usd: 0.0,
                    is_failover,
                    is_official_fallback: is_official_fallback_hit,
                    error_code: String::new(),
                    error_summary: String::new(),
                },
                provider.cost_multiplier,
            );

            if is_stream {
                let body_str = encode_ir_to_sse_frames(inbound_proto, &ir).join("");
                return build_text_response(
                    StatusCode::OK,
                    "text/event-stream; charset=utf-8",
                    body_str,
                    &meta_headers,
                );
            }
            return json_response(
                StatusCode::OK,
                encode_ir_to_response(inbound_proto, &ir),
                &meta_headers,
            );
        }

        if attempted_count == 0 {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({"error":{"code":"circuit_open","message":"所有候选线路正处于半开试探保护或不可用状态，请稍后重试"}}),
                &[],
            );
        }

        last_msg = sanitize_error_text(&last_msg);
        let last_is_official_fb = last_provider.id == OFFICIAL_PROVIDER_ID && !primary_is_official;
        self.record_log(
            TrafficLogEntry {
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
                is_official_fallback: last_is_official_fb,
                error_code: last_code.clone(),
                error_summary: last_msg.clone(),
            },
            last_provider.cost_multiplier,
        );
        json_response(
            last_status,
            json!({"error":{"code":last_code,"message":last_msg}}),
            &[],
        )
    }
}

/// 当流向 ClawPanel 官方通道时，确保不向平台发送未授权的第三方模型名（避免 403 model_not_allowed）
fn rewrite_official_model(
    mapped_model: &str,
    binding: Option<&AppBindingRecord>,
    official_provider: &ProviderRecord,
) -> String {
    let eligible: Vec<&str> = official_provider
        .models
        .iter()
        .filter_map(|m| m.get("id").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .collect();
    if !eligible.is_empty() {
        if !mapped_model.is_empty() && eligible.contains(&mapped_model) {
            return mapped_model.to_string();
        }
        if let Some(active) = binding
            .map(|b| b.active_model_id.trim())
            .filter(|s| !s.is_empty() && eligible.contains(s))
        {
            return active.to_string();
        }
        if !official_provider.default_model.is_empty()
            && eligible.contains(&official_provider.default_model.as_str())
        {
            return official_provider.default_model.clone();
        }
        return eligible[0].to_string();
    }
    if !official_provider.default_model.is_empty() && !mapped_model.starts_with("official/") {
        return official_provider.default_model.clone();
    }
    mapped_model.to_string()
}

fn append_official_fallback_if_enabled(
    mut list: Vec<ProviderRecord>,
    candidates: &[ProviderRecord],
    binding: Option<&AppBindingRecord>,
) -> Vec<ProviderRecord> {
    if binding.is_some_and(|b| b.official_fallback)
        && !list.iter().any(|p| p.id == OFFICIAL_PROVIDER_ID)
    {
        if let Some(off) = candidates.iter().find(|p| p.id == OFFICIAL_PROVIDER_ID) {
            list.push(off.clone());
        }
    }
    list
}

fn provider_declares_model(p: &ProviderRecord, model_low: &str) -> bool {
    if model_low.is_empty() {
        return false;
    }
    p.default_model.eq_ignore_ascii_case(model_low)
        || p.models.iter().any(|m| {
            m.as_str()
                .or_else(|| m.get("id").and_then(Value::as_str))
                .is_some_and(|id| id.eq_ignore_ascii_case(model_low))
        })
}

/// 聚合模式模型路由解析：支持 `tierModels` 映射；优先匹配完整带斜杠模型名（如 OpenRouter `anthropic/claude-sonnet-4`），
/// 避免同名渠道 ID 误拆，并在命中后保留 `official_fallback` 兜底不截断。
fn select_aggregate_candidates(
    requested_model: &str,
    candidates: &[ProviderRecord],
    binding: Option<&AppBindingRecord>,
) -> (String, Vec<ProviderRecord>) {
    let req_low = requested_model.trim().to_ascii_lowercase();
    let full_exact: Vec<ProviderRecord> = candidates
        .iter()
        .filter(|p| provider_declares_model(p, &req_low))
        .cloned()
        .collect();
    if !full_exact.is_empty() {
        return (
            requested_model.to_string(),
            append_official_fallback_if_enabled(full_exact, candidates, binding),
        );
    }

    if let Some((pid, real_model)) = requested_model.split_once('/') {
        if let Some(p) = candidates.iter().find(|p| p.id == pid) {
            let list = append_official_fallback_if_enabled(vec![p.clone()], candidates, binding);
            return (real_model.to_string(), list);
        }
    }

    let mapped_target = resolve_mapped_model(requested_model, binding, None);
    let map_low = mapped_target.trim().to_ascii_lowercase();
    let exact: Vec<ProviderRecord> = candidates
        .iter()
        .filter(|p| {
            provider_declares_model(p, &req_low)
                || (!map_low.is_empty() && provider_declares_model(p, &map_low))
        })
        .cloned()
        .collect();
    if !exact.is_empty() {
        return (
            requested_model.to_string(),
            append_official_fallback_if_enabled(exact, candidates, binding),
        );
    }
    (requested_model.to_string(), candidates.to_vec())
}

fn filter_inbound_anthropic_beta(
    incoming: Option<&str>,
    resolved_api_key: &str,
    auth_mode: &str,
    target_model: &str,
    thinking_enabled: bool,
) -> Option<String> {
    let raw = incoming?;
    let allow_oauth =
        resolved_api_key.starts_with("sk-ant-oat") || auth_mode.eq_ignore_ascii_case("oauth");
    let allow_thinking = thinking_enabled && !is_explicit_non_thinking_model(target_model);
    let mut kept: Vec<String> = Vec::new();
    for item in raw.split(',') {
        let t = item.trim();
        if t.is_empty() {
            continue;
        }
        let low = t.to_ascii_lowercase();
        if low.starts_with("oauth-") && !allow_oauth {
            continue;
        }
        if low.contains("thinking") && !allow_thinking {
            continue;
        }
        if !kept.iter().any(|k| k.eq_ignore_ascii_case(t)) {
            kept.push(t.to_string());
        }
    }
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(","))
    }
}

fn merge_beta_header(existing: Option<&str>, incoming: Option<&str>) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for src in [existing, incoming].into_iter().flatten() {
        for item in src.split(',') {
            let t = item.trim();
            if !t.is_empty() && !parts.iter().any(|p| p.eq_ignore_ascii_case(t)) {
                parts.push(t.to_string());
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(","))
    }
}

#[allow(clippy::too_many_arguments)]
fn build_upstream_request(
    client: &reqwest::Client,
    provider: &ProviderRecord,
    raw_protocol: &str,
    target_protocol: &str,
    resolved_api_key: &str,
    inbound_headers: &HeaderMap,
    payload: &Value,
    stream: bool,
) -> Result<(String, reqwest::RequestBuilder), String> {
    let base = provider.base_url.trim_end_matches('/');
    validate_outbound_url(base)?;
    let trimmed_key = resolved_api_key.trim();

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
            // Gemini 统一通过 x-goog-api-key 请求头传参，严禁拼接 ?key= 明文查询串
            format!("{base}/models/{encoded}:{action}")
        }
        _ => format!("{base}/chat/completions"),
    };
    validate_outbound_url(&url)?;

    // 使用 HeaderMap::insert 保证所有请求头去重覆盖，避免重复追加 anthropic-version / x-api-key
    let mut hdrs = HeaderMap::new();
    hdrs.insert(
        reqwest::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );

    if let Some(extra) = provider
        .provider_config
        .get("headers")
        .and_then(Value::as_object)
    {
        for (k, v) in extra {
            if let Some(s) = v.as_str() {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_bytes()),
                    HeaderValue::from_str(s.trim()),
                ) {
                    hdrs.insert(hn, hv);
                }
            }
        }
    }

    let target_model = payload
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(&provider.default_model);
    let thinking_enabled = payload
        .get("thinking")
        .is_some_and(|t| t.get("type").and_then(Value::as_str) != Some("disabled"));

    // 按目标协议与模型能力过滤特性 Beta 头，防止跨协议/Failover 时携带不兼容 Beta 触发 400/401
    if target_protocol == "anthropic-messages" {
        let existing = hdrs
            .get("anthropic-beta")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let filtered_in = filter_inbound_anthropic_beta(
            inbound_headers
                .get("anthropic-beta")
                .and_then(|v| v.to_str().ok()),
            trimmed_key,
            &provider.auth_mode,
            target_model,
            thinking_enabled,
        );
        if let Some(merged) = merge_beta_header(existing.as_deref(), filtered_in.as_deref()) {
            if let Ok(hv) = HeaderValue::from_str(&merged) {
                hdrs.insert(HeaderName::from_static("anthropic-beta"), hv);
            }
        }
        hdrs.remove("openai-beta");
    } else if matches!(target_protocol, "openai-completions" | "openai-responses") {
        let existing = hdrs
            .get("openai-beta")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let client_val = inbound_headers
            .get("openai-beta")
            .and_then(|v| v.to_str().ok());
        if let Some(merged) = merge_beta_header(existing.as_deref(), client_val) {
            if let Ok(hv) = HeaderValue::from_str(&merged) {
                hdrs.insert(HeaderName::from_static("openai-beta"), hv);
            }
        }
        hdrs.remove("anthropic-beta");
    } else {
        hdrs.remove("anthropic-beta");
        hdrs.remove("openai-beta");
    }

    match target_protocol {
        "anthropic-messages" => {
            if !trimmed_key.is_empty() {
                let hv = HeaderValue::from_str(trimmed_key)
                    .map_err(|_| "API Key 包含非法控制字符，无法构造请求头".to_string())?;
                hdrs.insert(HeaderName::from_static("x-api-key"), hv);
            }
            if !hdrs.contains_key("anthropic-version") {
                hdrs.insert(
                    HeaderName::from_static("anthropic-version"),
                    HeaderValue::from_static("2023-06-01"),
                );
            }
        }
        "google-generative-ai" => {
            if !trimmed_key.is_empty() {
                let hv = HeaderValue::from_str(trimmed_key)
                    .map_err(|_| "API Key 包含非法控制字符，无法构造请求头".to_string())?;
                hdrs.insert(HeaderName::from_static("x-goog-api-key"), hv);
            }
        }
        _ if raw_protocol == "azure-openai-responses" => {
            if !trimmed_key.is_empty() {
                let hv = HeaderValue::from_str(trimmed_key)
                    .map_err(|_| "API Key 包含非法控制字符，无法构造请求头".to_string())?;
                hdrs.insert(HeaderName::from_static("api-key"), hv);
            }
        }
        _ => {
            if !trimmed_key.is_empty() {
                let hv = HeaderValue::from_str(&format!("Bearer {trimmed_key}"))
                    .map_err(|_| "API Key 包含非法控制字符，无法构造请求头".to_string())?;
                hdrs.insert(reqwest::header::AUTHORIZATION, hv);
            }
        }
    }

    let body_obj = if target_protocol == "google-generative-ai" {
        let mut copy = payload.clone();
        if let Some(obj) = copy.as_object_mut() {
            obj.remove("model");
        }
        copy
    } else {
        payload.clone()
    };
    let bytes = serde_json::to_vec(&body_obj).map_err(|e| format!("序列化上游请求体失败: {e}"))?;
    Ok((url.clone(), client.post(&url).headers(hdrs).body(bytes)))
}

fn build_text_response(
    status: StatusCode,
    content_type: &str,
    body: String,
    extra: &[(&'static str, String)],
) -> Response {
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", content_type)
        .header("cache-control", "no-store");
    for (k, v) in extra {
        if v.is_empty() {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder.body(Body::from(body)).unwrap_or_else(|_| {
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .body(Body::empty())
            .unwrap_or_default()
    })
}

fn json_response(status: StatusCode, body: Value, extra: &[(&'static str, String)]) -> Response {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store");
    for (k, v) in extra {
        if v.is_empty() {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder.body(Body::from(bytes)).unwrap_or_else(|_| {
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .body(Body::empty())
            .unwrap_or_default()
    })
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
        if v.is_empty() {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(hn, hv);
        }
    }
    builder
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .unwrap_or_else(|_| {
            Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Body::empty())
                .unwrap_or_default()
        })
}

// === axum 路由处理函数 ===

async fn handle_health(State(router): State<Arc<LocalRouter>>, headers: HeaderMap) -> Response {
    if let Err(resp) = check_request_security(&headers, true) {
        return *resp;
    }
    let port = router.active_port.load(Ordering::Relaxed);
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

fn parse_gemini_tail(tail: &str) -> Option<(Option<String>, bool)> {
    let trimmed = tail.trim_start_matches('/');
    let (model, action) = trimmed.split_once(':')?;
    if action != "generateContent" && action != "streamGenerateContent" {
        return None;
    }
    let decoded = urlencoding::decode(model)
        .map(|s| s.into_owned())
        .unwrap_or_else(|_| model.to_string());
    Some((Some(decoded), action == "streamGenerateContent"))
}

async fn handle_default_gemini(
    State(router): State<Arc<LocalRouter>>,
    AxumPath(tail): AxumPath<String>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let Some((model, stream)) = parse_gemini_tail(&tail) else {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({"error":{"code":"not_found","message":"Unsupported Gemini endpoint"}}),
            &[],
        );
    };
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
    let Some((model, stream)) = parse_gemini_tail(&tail) else {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({"error":{"code":"not_found","message":"Unsupported Gemini endpoint"}}),
            &[],
        );
    };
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
        normalize_provider_input, query_traffic_conn, upsert_app_binding_conn,
        upsert_model_pricing_conn, upsert_provider_conn,
    };
    use axum::response::IntoResponse;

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
                            json!({"id":"c1","model":parsed["model"],"choices":[{"index":0,"delta":{"content":"Router!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":60,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":20}}})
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
                    "costMultiplier": 0.5,
                    "models":[{"id":"deepseek-chat"}],"defaultModel":"deepseek-chat"
                }),
                None,
                20,
            )
            .unwrap(),
        )
        .unwrap();
        upsert_model_pricing_conn(&conn, "deepseek-chat", 2.0, 4.0, 0.5, 2.0).unwrap();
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

        // 等待异步记账落盘并校验缓存 Token + 自定义定价 + cost_multiplier
        let conn2 = open_db_at(&dir).unwrap();
        let mut traffic = json!({});
        for _ in 0..60 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            traffic = query_traffic_conn(&conn2, Some("claude-code"), None, None, 20, 0).unwrap();
            if traffic["items"]
                .as_array()
                .is_some_and(|arr| arr.len() >= 2)
            {
                break;
            }
        }
        let items = traffic["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(traffic["today"]["failoverCount"], 2);
        // item[1] 是较早的流式请求 (40 uncached + 20 cached, 15 out)
        assert_eq!(items[1]["cacheReadTokens"], 20);
        assert_eq!(items[1]["inputTokens"], 40);
        // (40*2 + 20*0.5 + 15*4) / 1e6 * 0.5 = 0.000075
        assert!((items[1]["estimatedCostUsd"].as_f64().unwrap() - 0.000075).abs() < 1e-6);
        drop(conn2);

        let _ = router.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn official_primary_fake200_502_gemini_passthrough_and_beta_headers() {
        let seen_headers: Arc<StdMutex<Vec<(String, String)>>> =
            Arc::new(StdMutex::new(Vec::new()));
        let seen_clone = seen_headers.clone();

        let mock_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let mock_port = mock_listener.local_addr().unwrap().port();
        let mock_app = Router::new()
            .route(
                "/official/v1/chat/completions",
                post(|body: Bytes| async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    json_response(
                        StatusCode::OK,
                        json!({
                            "id":"off-1","object":"chat.completion","model":parsed["model"],
                            "choices":[{"index":0,"message":{"role":"assistant","content":format!("model={}", parsed["model"].as_str().unwrap_or(""))},"finish_reason":"stop"}],
                            "usage":{"prompt_tokens":10,"completion_tokens":5}
                        }),
                        &[],
                    )
                }),
            )
            .route(
                "/fake200/v1/chat/completions",
                post(|| async {
                    json_response(
                        StatusCode::OK,
                        json!({"error":{"message":"quota exhausted","type":"server_error"}}),
                        &[],
                    )
                }),
            )
            .route(
                "/gemini/models/*tail",
                post(|AxumPath(tail): AxumPath<String>| async move {
                    json_response(
                        StatusCode::OK,
                        json!({
                            "candidates":[{"index":0,"content":{"role":"model","parts":[{"text":tail}]},"finishReason":"STOP"}],
                            "usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3}
                        }),
                        &[],
                    )
                }),
            )
            .route(
                "/anth/v1/messages",
                post(move |hdrs: HeaderMap, body: Bytes| {
                    let seen_inner = seen_clone.clone();
                    async move {
                        let beta = hdrs
                            .get("anthropic-beta")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let ver_cnt = hdrs.get_all("anthropic-version").iter().count();
                        seen_inner.lock().unwrap().push((beta, format!("{ver_cnt}")));
                        let parsed: Value = serde_json::from_slice(&body).unwrap();
                        json_response(
                            StatusCode::OK,
                            json!({"id":"m1","type":"message","role":"assistant","model":parsed["model"],"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":5,"output_tokens":2}}),
                            &[],
                        )
                    }
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_app).await;
        });

        let dir =
            std::env::temp_dir().join(format!("clawpanel-rust-p0-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("clawpanel.json"),
            json!({
                "officialChannel": {
                    "baseUrl": format!("http://127.0.0.1:{mock_port}/official/v1"),
                    "apiKey": "tok-official",
                    "models": [{"id": "official/deepseek-v3"}],
                    "defaultModel": "official/deepseek-v3"
                }
            })
            .to_string(),
        )
        .unwrap();

        let conn = open_db_at(&dir).unwrap();
        let token = get_router_settings_conn(&conn).unwrap().token;

        // App 1: 官方通道作为一等主线路，第三方模型名应自动改写为 official/deepseek-v3
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                active_provider_id: "clawpanel-official".into(),
                active_model_id: String::new(),
                tier_models: json!({}),
                failover_chain: vec![],
                failover_enabled: false,
                official_fallback: false,
                ..Default::default()
            },
        )
        .unwrap();

        // App 2: Fake-200 尾节点必须返回 502（绝不穿透 200）
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-fake","name":"Fake200","protocol":"openai-completions",
                    "baseUrl":format!("http://127.0.0.1:{mock_port}/fake200/v1"),"apiKey":"sk-f"
                }),
                None,
                10,
            )
            .unwrap(),
        )
        .unwrap();
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "codex".into(),
                route_mode: "router".into(),
                active_provider_id: "p-fake".into(),
                failover_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();

        // App 3: Gemini 直通保留请求模型名
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-gem","name":"Gem","protocol":"google-generative-ai",
                    "baseUrl":format!("http://127.0.0.1:{mock_port}/gemini"),"apiKey":"sk-g",
                    "defaultModel":"gemini-default-fallback"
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
                app_id: "gemini-cli".into(),
                route_mode: "router".into(),
                active_provider_id: "p-gem".into(),
                ..Default::default()
            },
        )
        .unwrap();

        // App 4: Anthropic beta header 透传与去重
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-anth","name":"Anth","protocol":"anthropic-messages",
                    "baseUrl":format!("http://127.0.0.1:{mock_port}/anth"),"apiKey":"sk-a",
                    "providerConfig":{"headers":{"anthropic-version":"2024-01-01"}}
                }),
                None,
                30,
            )
            .unwrap(),
        )
        .unwrap();
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "opencode".into(),
                route_mode: "router".into(),
                active_provider_id: "p-anth".into(),
                ..Default::default()
            },
        )
        .unwrap();
        drop(conn);

        let router = Arc::new(LocalRouter::new(Some(dir.clone())));
        let st = router.start(Some(0)).await.unwrap();
        let base_url = st["baseUrl"].as_str().unwrap().to_string();
        let client = reqwest::Client::new();

        // 1. Official primary rewrites claude-sonnet-4-5 -> official/deepseek-v3
        let r_off = client
            .post(format!("{base_url}/app/claude-code/v1/messages"))
            .header("x-api-key", &token)
            .json(&json!({"model":"claude-sonnet-4-5","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_off.status(), StatusCode::OK);
        assert_eq!(
            r_off
                .headers()
                .get("x-clawpanel-provider")
                .and_then(|v| v.to_str().ok()),
            Some("clawpanel-official")
        );
        let j_off: Value = r_off.json().await.unwrap();
        assert_eq!(j_off["content"][0]["text"], "model=official/deepseek-v3");

        // 2. Fake-200 last candidate returns 502 (NOT 200!)
        let r_fake = client
            .post(format!("{base_url}/app/codex/v1/chat/completions"))
            .bearer_auth(&token)
            .json(&json!({"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_fake.status(), StatusCode::BAD_GATEWAY);

        // 3. Gemini passthrough preserves requested model in URL path
        let r_gem = client
            .post(format!(
                "{base_url}/app/gemini-cli/v1beta/models/gemini-2.5-pro:generateContent"
            ))
            .header("x-goog-api-key", &token)
            .json(&json!({"contents":[{"role":"user","parts":[{"text":"hi"}]}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_gem.status(), StatusCode::OK);
        let j_gem: Value = r_gem.json().await.unwrap();
        assert_eq!(
            j_gem["candidates"][0]["content"]["parts"][0]["text"],
            "gemini-2.5-pro:generateContent"
        );

        // 4. Anthropic beta header preserved & version deduplicated
        let r_anth = client
            .post(format!("{base_url}/app/opencode/v1/messages"))
            .header("x-api-key", &token)
            .header("anthropic-beta", "prompt-caching-2024-07-31")
            .json(&json!({"model":"claude-sonnet-4-5","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_anth.status(), StatusCode::OK);
        let captured = seen_headers.lock().unwrap().clone();
        assert_eq!(captured[0].0, "prompt-caching-2024-07-31");
        assert_eq!(captured[0].1, "1");

        let _ = router.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn red_team_auth_dns_ssrf_breaker_deadlock_keepalive_and_nonstream_timeout() {
        let seen_gem_req =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Option<String>)>::new()));
        let seen_oai_beta =
            std::sync::Arc::new(std::sync::Mutex::new(Vec::<Option<String>>::new()));
        let gem_cap = seen_gem_req.clone();
        let oai_cap = seen_oai_beta.clone();

        let up_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let app = Router::new()
            .route(
                "/v1beta/models/*model_action",
                post(move |req: axum::extract::Request| {
                    let gem_cap = gem_cap.clone();
                    async move {
                        let uri = req.uri().to_string();
                        let key_hdr = req
                            .headers()
                            .get("x-goog-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        gem_cap.lock().unwrap().push((uri, key_hdr));
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("content-type", "text/event-stream")
                            .body(Body::from(
                                ": keepalive\n\n: keepalive\n\ndata: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok-keepalive\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":12,\"candidatesTokenCount\":4,\"thoughtsTokenCount\":6}}\n\n",
                            ))
                            .unwrap()
                    }
                }),
            )
            .route(
                "/v1/chat/completions",
                post(move |req: axum::extract::Request| {
                    let oai_cap = oai_cap.clone();
                    async move {
                        let beta = req
                            .headers()
                            .get("anthropic-beta")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_string);
                        oai_cap.lock().unwrap().push(beta);
                        let body = axum::body::to_bytes(req.into_body(), 1024 * 1024)
                            .await
                            .unwrap_or_default();
                        let parsed: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                        if parsed["stream"] == false && parsed["model"] == "slow-nonstream" {
                            tokio::time::sleep(Duration::from_millis(5150)).await;
                        }
                        json_response(
                            StatusCode::OK,
                            json!({
                                "id": "c_ok",
                                "object": "chat.completion",
                                "model": parsed["model"],
                                "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                                "usage": {"prompt_tokens": 10, "completion_tokens": 5}
                            }),
                            &[],
                        )
                    }
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(up_listener, app).await;
        });

        let dir = std::env::temp_dir().join(format!("cp-rust-redteam-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db_at(&dir).unwrap();
        let token = get_router_settings_conn(&conn).unwrap().token;

        // 配置极小首字节超时（5s），验证非流式不受其 5s 限制误超时
        conn.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('router_rectifier', ?1)",
            rusqlite::params![
                json!({"enabled":true,"firstByteTimeoutSecs":5,"streamIdleTimeoutSecs":15})
                    .to_string()
            ],
        )
        .unwrap();

        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-gem","name":"Gem","protocol":"google-generative-ai",
                    "baseUrl":format!("http://127.0.0.1:{up_port}/v1beta"),
                    "apiKey":"  AIzaSyTrimmedKey1234567890  ",
                    "models":[{"id":"gemini-2.5-pro"}],"defaultModel":"gemini-2.5-pro"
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
                    "id":"p-oai","name":"OAI","protocol":"openai-completions",
                    "baseUrl":format!("http://127.0.0.1:{up_port}/v1"),
                    "apiKey":"sk-oai",
                    "models":[{"id":"slow-nonstream"},{"id":"anthropic/claude-sonnet-4"}],
                    "defaultModel":"slow-nonstream"
                }),
                None,
                20,
            )
            .unwrap(),
        )
        .unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-ssrf","name":"SSRF","protocol":"openai-completions",
                    "baseUrl":"http://169.254.169.254/latest",
                    "apiKey":"sk-ssrf",
                    "models":[{"id":"gpt-5"}],"defaultModel":"gpt-5"
                }),
                None,
                30,
            )
            .unwrap(),
        )
        .unwrap();

        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "gemini-cli".into(),
                route_mode: "router".into(),
                active_provider_id: "p-gem".into(),
                ..Default::default()
            },
        )
        .unwrap();
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                active_provider_id: "p-oai".into(),
                failover_chain: vec!["p-gem".into()],
                failover_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
        upsert_app_binding_conn(
            &conn,
            &AppBindingRecord {
                app_id: "codex".into(),
                route_mode: "router".into(),
                active_provider_id: "p-ssrf".into(),
                ..Default::default()
            },
        )
        .unwrap();
        drop(conn);

        let router = Arc::new(LocalRouter::new(Some(dir.clone())));
        let st = router.start(Some(0)).await.unwrap();
        let port = st["port"].as_u64().unwrap() as u16;
        let base_url = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::new();

        // 1. DNS Rebinding & Fetch Metadata 防护
        let r_host = client
            .post(format!(
                "{base_url}/app/gemini-cli/v1beta/models/gemini-2.5-pro:generateContent"
            ))
            .header("host", format!("evil.com:{port}"))
            .header("x-goog-api-key", &token)
            .json(&json!({"contents":[{"role":"user","parts":[{"text":"hi"}]}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_host.status(), StatusCode::FORBIDDEN);

        let r_sfs = client
            .get(format!("{base_url}/app/gemini-cli/v1/models"))
            .header("sec-fetch-site", "cross-site")
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(r_sfs.status(), StatusCode::FORBIDDEN);

        // 2. SSRF 拦截云元数据地址
        let r_ssrf = client
            .post(format!("{base_url}/app/codex/v1/chat/completions"))
            .bearer_auth(&token)
            .json(&json!({"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_ssrf.status(), StatusCode::BAD_REQUEST);

        // 3. Gemini 流式：跳过 : keepalive 注释帧，且使用 x-goog-api-key 请求头不拼 ?key=
        let r_gem = client
            .post(format!("{base_url}/app/gemini-cli/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"))
            .header("x-goog-api-key", &token)
            .json(&json!({"contents":[{"role":"user","parts":[{"text":"hi"}]}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_gem.status(), StatusCode::OK);
        let gem_body = r_gem.text().await.unwrap();
        assert!(gem_body.contains("ok-keepalive"));
        {
            let g = seen_gem_req.lock().unwrap();
            assert!(!g[0].0.contains("key="));
            assert_eq!(g[0].1.as_deref(), Some("AIzaSyTrimmedKey1234567890"));
        }

        // 4. 非流式慢推理 (5.15s > firstByteTimeoutSecs=5s) + 跨协议不透传 anthropic-beta
        let r_slow = client
            .post(format!("{base_url}/app/claude-code/v1/messages"))
            .header("x-api-key", &token)
            .header("anthropic-beta", "oauth-2025-04-20,interleaved-thinking-2025-05-14")
            .json(&json!({"model":"slow-nonstream","stream":false,"max_tokens":16,"messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_slow.status(), StatusCode::OK);
        assert_eq!(seen_oai_beta.lock().unwrap()[0], None);

        // 5. 多候选均处于 HalfOpen 到期态：主站成功恢复后，备站不得留下 probe_in_flight=true 死锁；
        // 且当任一站有 probe_in_flight=true 时并发请求收到 503 circuit_open
        {
            let mut cb = router.breakers.lock().unwrap_or_else(|e| e.into_inner());
            cb.record_failure("p-oai", 1000, true, "err");
            cb.record_failure("p-gem", 1000, true, "err");
        }
        // 等待或测试同一套 lazy acquire：直接用未来时间模拟 HalfOpen 竞态不依赖真实 sleep
        // 验证：单站处于 HalfOpen 探测在途时，has_any_probe_in_flight 阻止并发击穿
        {
            let mut cb = router.breakers.lock().unwrap_or_else(|e| e.into_inner());
            let future_ms = now_ms() + 120_000;
            let lid = cb.try_acquire_attempt("p-oai", future_ms).unwrap();
            assert!(lid > 0);
            assert!(cb.is_probe_in_flight("p-oai"));
            assert!(!cb.is_probe_in_flight("p-gem"));
            cb.release_probe_lease("p-oai", lid);
            cb.record_success("p-oai");
            cb.record_success("p-gem");
        }

        // 6. Fail-Closed：清空数据库 token 并刷新缓存 -> 必须返回 401，绝不 Fail-Open
        {
            let conn = open_db_at(&dir).unwrap();
            conn.execute("UPDATE router_settings SET token = '' WHERE id = 1", [])
                .unwrap();
        }
        router.reload_settings().await;
        let r_unauth = client
            .get(format!("{base_url}/app/gemini-cli/v1/models"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_unauth.status(), StatusCode::UNAUTHORIZED);

        // 7. 聚合模式完整带斜杠模型名匹配保留 officialFallback 逻辑校验
        let mut p_off = normalize_provider_input(
            &json!({"id":"clawpanel-official","name":"Official","protocol":"openai-completions","baseUrl":"https://api.example/v1","apiKey":"sk-off"}),
            None,
            1,
        )
        .unwrap();
        p_off.id = OFFICIAL_PROVIDER_ID.into();
        let agg_cands = vec![
            normalize_provider_input(
                &json!({"id":"anthropic","name":"OtherAnth","protocol":"anthropic-messages","baseUrl":"https://a.example","apiKey":"k"}),
                None,
                5,
            )
            .unwrap(),
            normalize_provider_input(
                &json!({"id":"p-or","name":"OR","protocol":"openai-completions","baseUrl":"https://or.example","apiKey":"k","models":["anthropic/claude-sonnet-4"]}),
                None,
                10,
            )
            .unwrap(),
            p_off,
        ];
        let agg_binding = AppBindingRecord {
            official_fallback: true,
            ..Default::default()
        };
        let (eff_m, selected) = select_aggregate_candidates(
            "anthropic/claude-sonnet-4",
            &agg_cands,
            Some(&agg_binding),
        );
        assert_eq!(eff_m, "anthropic/claude-sonnet-4");
        assert_eq!(selected.len(), 2);
        assert_eq!(selected[0].id, "p-or");
        assert_eq!(selected[1].id, OFFICIAL_PROVIDER_ID);

        let _ = router.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn red_team_http_503_probe_in_flight_and_client_abort_releases_lease() {
        let up_aborted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let up_hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ab_flag = up_aborted.clone();
        let hits_cnt = up_hits.clone();

        let up_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |body: Bytes| {
                let ab_flag = ab_flag.clone();
                let hits_cnt = hits_cnt.clone();
                async move {
                    let hit = hits_cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
                    if hit == 0 {
                        return (
                            StatusCode::BAD_GATEWAY,
                            axum::Json(json!({"error":{"message":"trigger open"}})),
                        )
                            .into_response();
                    }
                    if parsed["model"] == "slow-probe" {
                        tokio::time::sleep(Duration::from_millis(450)).await;
                        return json_response(
                            StatusCode::OK,
                            json!({"id":"c1","object":"chat.completion","model":"slow-probe","choices":[{"index":0,"message":{"role":"assistant","content":"recovered"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":5}}),
                            &[],
                        );
                    }
                    // 慢速流式响应：若客户端半途断开，Router 必须通过 tx.closed() 尽快中止消费上游流
                    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(4);
                    tokio::spawn(async move {
                        struct AbortGuard(std::sync::Arc<std::sync::atomic::AtomicBool>, bool);
                        impl Drop for AbortGuard {
                            fn drop(&mut self) {
                                if !self.1 {
                                    self.0.store(true, std::sync::atomic::Ordering::SeqCst);
                                }
                            }
                        }
                        let mut guard = AbortGuard(ab_flag, false);
                        let _ = tx
                            .send(Ok(Bytes::from(
                                "data: {\"id\":\"s1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"chunk1\"},\"finish_reason\":null}]}\n\n",
                            )))
                            .await;
                        for _ in 0..40 {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            if tx
                                .send(Ok(Bytes::from(
                                    "data: {\"id\":\"s1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\".\"},\"finish_reason\":null}]}\n\n",
                                )))
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }
                        guard.1 = true;
                        let _ = tx.send(Ok(Bytes::from("data: [DONE]\n\n"))).await;
                    });
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "text/event-stream")
                        .body(Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)))
                        .unwrap()
                }
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(up_listener, app).await;
        });

        let dir = std::env::temp_dir().join(format!("cp-rust-503-abort-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db_at(&dir).unwrap();
        let token = get_router_settings_conn(&conn).unwrap().token;
        conn.execute(
            "UPDATE router_settings SET failover_threshold = 1, cooldown_secs = 1 WHERE id = 1",
            [],
        )
        .unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p1","name":"P1","protocol":"openai-completions",
                    "baseUrl":format!("http://127.0.0.1:{up_port}/v1"),
                    "apiKey":"sk-1",
                    "models":[{"id":"slow-probe"},{"id":"abort-stream"}],"defaultModel":"slow-probe"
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
                    "id":"p2","name":"P2","protocol":"openai-completions",
                    "baseUrl":format!("http://127.0.0.1:{up_port}/v1"),
                    "apiKey":"sk-2",
                    "models":[{"id":"slow-probe"}],"defaultModel":"slow-probe"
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
                app_id: "codex".into(),
                route_mode: "router".into(),
                active_provider_id: "p1".into(),
                failover_chain: vec![],
                failover_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();
        drop(conn);

        let router = Arc::new(LocalRouter::new(Some(dir.clone())));
        let st = router.start(Some(0)).await.unwrap();
        let base_url = st["baseUrl"].as_str().unwrap().to_string();
        let client = reqwest::Client::new();

        // 1. 触发 p1 Open（cooldown_secs 最小为 5s），重置 p1/p2 为已到期 Open 态模拟并发 HalfOpen 竞态
        let r_open = client
            .post(format!("{base_url}/app/codex/v1/chat/completions"))
            .bearer_auth(&token)
            .json(&json!({"model":"slow-probe","stream":false,"messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_open.status(), StatusCode::BAD_GATEWAY);

        {
            let mut cb = router.breakers.lock().unwrap_or_else(|e| e.into_inner());
            cb.reset("p1");
            cb.record_failure("p1", now_ms().saturating_sub(6000), false, "expired-open");
            cb.record_failure("p2", now_ms().saturating_sub(6000), false, "expired-open");
        }
        let hits_before_concurrent = up_hits.load(std::sync::atomic::Ordering::SeqCst);

        let c1 = client.clone();
        let b1 = base_url.clone();
        let t1 = token.clone();
        let probe_fut = tokio::spawn(async move {
            c1.post(format!("{b1}/app/codex/v1/chat/completions"))
                .bearer_auth(&t1)
                .json(&json!({"model":"slow-probe","stream":false,"messages":[{"role":"user","content":"hi"}]}))
                .send()
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        let r_blocked = client
            .post(format!("{base_url}/app/codex/v1/chat/completions"))
            .bearer_auth(&token)
            .json(&json!({"model":"slow-probe","stream":false,"messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_blocked.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            up_hits.load(std::sync::atomic::Ordering::SeqCst),
            hits_before_concurrent + 1,
            "在途半开探测期间并发请求不得击穿打向上游"
        );
        let r_probe_ok = probe_fut.await.unwrap();
        assert_eq!(r_probe_ok.status(), StatusCode::OK);
        {
            let cb = router.breakers.lock().unwrap_or_else(|e| e.into_inner());
            assert!(
                !cb.is_probe_in_flight("p2"),
                "备站 p2 不得遗留 probe_in_flight 死锁"
            );
        }

        // 2. 客户端流式半途断流：drop response 后路由器应迅速停止拉取上游流
        let mut r_stream = client
            .post(format!("{base_url}/app/codex/v1/chat/completions"))
            .bearer_auth(&token)
            .json(&json!({"model":"abort-stream","stream":true,"messages":[{"role":"user","content":"hi"}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_stream.status(), StatusCode::OK);
        let _first = r_stream.chunk().await.unwrap();
        drop(r_stream);
        for _ in 0..40 {
            if up_aborted.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            up_aborted.load(std::sync::atomic::Ordering::SeqCst),
            "客户端断开后本地路由必须通过 tx.closed() 尽快中止上游流消费"
        );

        let _ = router.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
