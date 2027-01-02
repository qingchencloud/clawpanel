//! 官方模型本机桥：凭据留在native，受管内核仅持有本安装/账号/epoch的局部能力。
use super::{identity, project, Platform, Value, PLATFORM};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, Semaphore},
};

pub(super) const ENGINES: &[&str] = &["pi", "deepseek-harness", "opencode", "openclaw", "hermes"];

#[derive(Default)]
pub(super) struct Gateway {
    port: Option<u16>,
    leases: Vec<Lease>,
}
pub(super) struct Lease {
    ordinary: bool,
    cap: String,
    engine: String,
    member: String,
    epoch: u64,
}
impl Drop for Lease {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.cap.zeroize();
    }
}

const PROXY_STATE: &str = "official-gateway.json";

fn proxy_state_path() -> std::path::PathBuf {
    super::super::openclaw_dir()
        .join("clawpanel")
        .join(PROXY_STATE)
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct ProxyState {
    port: Option<u16>,
    #[serde(default)]
    leases: Vec<LeaseState>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct LeaseState {
    #[serde(default)]
    ordinary: Option<bool>,
    cap: String,
    engine: String,
    member: String,
    epoch: u64,
}

fn load_proxy_state() -> Result<ProxyState, String> {
    match std::fs::read(proxy_state_path()) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "official_gateway_state_invalid".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ProxyState::default()),
        Err(_) => Err("official_gateway_storage_failed".into()),
    }
}

/// 端口与能力令牌落盘：客户端重启后引擎配置里的 provider baseUrl 仍然有效。
fn save_proxy_state(gateway: &Gateway) -> Result<(), String> {
    let port = gateway.port.ok_or("official_gateway_unavailable")?;
    let state = ProxyState {
        port: Some(port),
        leases: gateway
            .leases
            .iter()
            .map(|lease| LeaseState {
                ordinary: Some(lease.ordinary),
                cap: lease.cap.clone(),
                engine: lease.engine.clone(),
                member: lease.member.clone(),
                epoch: lease.epoch,
            })
            .collect(),
    };
    let value = serde_json::to_value(state).map_err(|_| "official_gateway_state_invalid")?;
    super::super::media::write_json_atomic(&proxy_state_path(), &value)
        .map_err(|_| "official_gateway_storage_failed".into())
}

/// 启动时若已有接入记录，则按持久化端口恢复本机代理监听。
pub async fn ensure_proxy() {
    if !proxy_state_path().exists() {
        return;
    }
    let Ok(platform) = PLATFORM.as_ref() else {
        return;
    };
    let _ = platform.clone().ensure_gateway_listener().await;
}

/// 只供本机native adapter；不能直接作为WebView IPC返回或普通渠道导出。
pub async fn engine_connection(engine: &str) -> Result<Value, String> {
    PLATFORM
        .as_ref()
        .map_err(Clone::clone)?
        .clone()
        .engine_connection(engine)
        .await
}

/// 仅记录本人当前内核的停止意图；资金是否释放由原请求终态决定。
pub async fn engine_cancel(engine: &str, expected: &Value) -> Result<Value, String> {
    PLATFORM
        .as_ref()
        .map_err(Clone::clone)?
        .clone()
        .engine_cancel(engine, expected)
        .await
}

/// 高频事件只核对本安装当前身份，不读取模型目录或发起网络请求。
pub async fn engine_identity_current(expected: &Value) -> bool {
    let Ok(platform) = PLATFORM.as_ref() else {
        return false;
    };
    let state = platform.state.lock().await;
    state.phase == "bound"
        && expected["epoch"].as_u64() == Some(state.epoch)
        && expected["memberId"].as_str()
            == state
                .vault
                .as_ref()
                .and_then(|vault| vault.member_id.as_deref())
}

/// 仅恢复当前本人内核的原请求；明确准入前拒绝的记录不伪造服务器请求。
pub async fn engine_recover_operation(
    engine: &str,
    expected: &Value,
    id: &str,
) -> Result<Value, String> {
    if !ENGINES.contains(&engine) {
        return Err("unsupported_official_engine".into());
    }
    let platform = PLATFORM.as_ref().map_err(Clone::clone)?.clone();
    let admission_rejected = {
        let state = platform.state.lock().await;
        let member = state
            .vault
            .as_ref()
            .and_then(|vault| vault.member_id.as_deref());
        if state.phase != "bound"
            || expected["epoch"].as_u64() != Some(state.epoch)
            || expected["memberId"].as_str() != member
        {
            return Err("platform_account_changed".into());
        }
        let op = state
            .operations
            .iter()
            .find(|op| {
                op.operation_id == id
                    && Some(op.member_id.as_str()) == member
                    && op.runtime == engine
            })
            .ok_or("platform_request_not_found")?;
        op.admission_rejected && op.state == "released"
    };
    if !admission_rejected {
        platform.control(id, false).await?;
    }
    if !engine_identity_current(expected).await {
        return Err("platform_account_changed".into());
    }
    let state = platform.state.lock().await;
    let op = state
        .operations
        .iter()
        .find(|op| op.operation_id == id)
        .ok_or("platform_request_not_found")?;
    Ok(json!({"operationId":id,"state":op.state,"replyComplete":op.reply_complete}))
}

impl Platform {
    pub(super) async fn engine_cancel(
        self: &Arc<Self>,
        engine: &str,
        expected: &Value,
    ) -> Result<Value, String> {
        if !ENGINES.contains(&engine) {
            return Err("unsupported_official_engine".into());
        }
        let operations = {
            let state = self.state.lock().await;
            if state.phase != "bound" {
                return Err("platform_binding_required".into());
            }
            let member = state
                .vault
                .as_ref()
                .and_then(|v| v.member_id.as_deref())
                .ok_or("platform_login_required")?;
            if expected["epoch"].as_u64() != Some(state.epoch)
                || expected["memberId"].as_str() != Some(member)
            {
                return Err("platform_account_changed".into());
            }
            state
                .operations
                .iter()
                .filter(|op| {
                    op.runtime == engine
                        && op.member_id == member
                        && op.epoch == state.epoch
                        && !matches!(op.state.as_str(), "settled" | "released")
                })
                .map(|op| op.operation_id.clone())
                .collect::<Vec<_>>()
        };
        let mut recovery_required = false;
        for id in &operations {
            if self.control(id, true).await.is_err() {
                recovery_required = true;
            }
        }
        Ok(
            json!({"requested":operations.len(),"cancellationRequested":true,"recoveryRequired":recovery_required}),
        )
    }

    /// 确保本机官方代理监听：优先复用持久化端口，并把持久化的能力令牌恢复为租约。
    pub(super) async fn ensure_gateway_listener(self: &Arc<Self>) -> Result<u16, String> {
        let mut gateway = self.gateway.lock().await;
        if let Some(port) = gateway.port {
            return Ok(port);
        }
        let saved = load_proxy_state()?;
        let mut bound = None;
        if let Some(saved_port) = saved.port {
            if let Ok(listener) =
                TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, saved_port)).await
            {
                bound = Some(listener);
            }
        }
        let listener = match bound {
            Some(listener) => listener,
            None => TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .map_err(|_| "official_gateway_unavailable")?,
        };
        let port = listener
            .local_addr()
            .map_err(|_| "official_gateway_unavailable")?
            .port();
        gateway.port = Some(port);
        gateway.leases = saved
            .leases
            .into_iter()
            .map(|lease| Lease {
                ordinary: lease.ordinary.unwrap_or_else(|| {
                    lease.engine == "openclaw"
                        && saved.port.is_some_and(|old_port| {
                            super::super::official_provider::recorded_endpoint(
                                lease.epoch,
                                &lease.member,
                                &format!("http://127.0.0.1:{old_port}/engine/{}/v1", lease.cap),
                            )
                        })
                }),
                cap: lease.cap,
                engine: lease.engine,
                member: lease.member,
                epoch: lease.epoch,
            })
            .collect();
        let weak = Arc::downgrade(self);
        let permits = Arc::new(Semaphore::new(32));
        tauri::async_runtime::spawn(async move {
            loop {
                let Ok((socket, peer)) = listener.accept().await else {
                    break;
                };
                if !peer.ip().is_loopback() {
                    continue;
                }
                let Ok(permit) = permits.clone().try_acquire_owned() else {
                    continue;
                };
                let Some(platform) = weak.upgrade() else {
                    break;
                };
                tauri::async_runtime::spawn(async move {
                    let _permit = permit;
                    let _ = platform.gateway_request(socket, port).await;
                });
            }
        });
        save_proxy_state(&gateway)?;
        Ok(port)
    }

    pub(super) async fn engine_connection(self: &Arc<Self>, engine: &str) -> Result<Value, String> {
        self.connection_for(engine, false).await
    }

    pub(super) async fn connection_for(
        self: &Arc<Self>,
        engine: &str,
        ordinary: bool,
    ) -> Result<Value, String> {
        if !ENGINES.contains(&engine) {
            return Err("unsupported_official_engine".into());
        }
        self.load(false).await?;
        let (epoch, member) = {
            let state = self.state.lock().await;
            if state.phase != "bound" {
                return Err("platform_binding_required".into());
            }
            (
                state.epoch,
                state
                    .vault
                    .as_ref()
                    .and_then(|v| v.member_id.clone())
                    .ok_or("platform_login_required")?,
            )
        };
        let catalog = self.models_for(engine, None).await?;
        self.current(epoch).await?;
        let port = self.ensure_gateway_listener().await?;
        let mut gateway = self.gateway.lock().await;
        gateway.leases.retain(|lease| {
            lease.epoch == epoch
                && lease.member == member
                && (!ordinary
                    || !lease.ordinary
                    || lease.engine != engine
                    || super::super::official_provider::active_endpoint(
                        epoch,
                        &member,
                        &format!("http://127.0.0.1:{port}/engine/{}/v1", lease.cap),
                    ))
        });
        if !gateway
            .leases
            .iter()
            .any(|lease| lease.engine == engine && lease.ordinary == ordinary)
        {
            gateway.leases.push(Lease {
                ordinary,
                cap: identity::random_id(),
                engine: engine.into(),
                member: member.clone(),
                epoch,
            });
        }
        save_proxy_state(&gateway)?;
        let lease = gateway
            .leases
            .iter()
            .find(|lease| lease.engine == engine && lease.ordinary == ordinary)
            .unwrap();
        Ok(
            json!({"engine":engine,"providerId":"clawpanel-official","baseUrl":format!("http://127.0.0.1:{}/engine/{}/v1",port,lease.cap),"apiKey":"clawpanel-local","models":catalog["data"],"memberId":member,"epoch":epoch}),
        )
    }

    async fn gateway_request(
        self: Arc<Self>,
        mut socket: TcpStream,
        port: u16,
    ) -> Result<(), String> {
        let parsed = tokio::time::timeout(Duration::from_secs(10), read_request(&mut socket)).await;
        let request = match parsed {
            Ok(Ok(value)) => value,
            _ => {
                let _ = error(&mut socket, 400, "invalid_official_http").await;
                return Ok(());
            }
        };
        if request.headers.get("host").map(String::as_str)
            != Some(format!("127.0.0.1:{port}").as_str())
            || request.headers.contains_key("origin")
        {
            return error(&mut socket, 403, "official_gateway_origin_denied").await;
        }
        if request.headers.get("authorization").map(String::as_str)
            != Some("Bearer clawpanel-local")
        {
            return error(&mut socket, 401, "official_gateway_auth_required").await;
        }
        let parts: Vec<&str> = request.path.split('/').collect();
        // 常驻Gateway的诊断会记录URL；局部能力只经私有Token头传递。
        let gateway_alias = parts.len() >= 4 && parts[1] == "openclaw-gateway" && parts[2] == "v1";
        let capability = if gateway_alias {
            request
                .headers
                .get("x-clawpanel-engine-token")
                .map(String::as_str)
                .unwrap_or("")
        } else if parts.len() >= 5 && parts[1] == "engine" && parts[3] == "v1" {
            parts[2]
        } else {
            return error(&mut socket, 404, "official_gateway_not_found").await;
        };
        let identity = {
            let gateway = self.gateway.lock().await;
            gateway
                .leases
                .iter()
                .find(|lease| lease.cap == capability)
                .map(|lease| {
                    (
                        lease.epoch,
                        lease.member.clone(),
                        lease.engine.clone(),
                        lease.ordinary,
                    )
                })
        };
        let Some((epoch, member, engine, ordinary)) = identity else {
            return error(&mut socket, 401, "official_gateway_expired").await;
        };
        // 普通接入关闭、切换身份或用户替换服务商后，旧运行进程不能再借用缓存端点发起请求。
        if ordinary
            && !super::super::official_provider::active_endpoint(
                epoch,
                &member,
                &format!("http://127.0.0.1:{port}/engine/{capability}/v1"),
            )
        {
            return error(&mut socket, 401, "official_gateway_expired").await;
        }
        if gateway_alias && (engine != "openclaw" || ordinary) {
            return error(&mut socket, 403, "official_gateway_engine_denied").await;
        }
        if !self.engine_current(epoch, &member).await {
            return error(&mut socket, 401, "official_gateway_expired").await;
        }
        let suffix = parts[if gateway_alias { 3 } else { 4 }..].join("/");
        if request.method == "GET" && suffix == "models" && request.body.is_empty() {
            return match self.models_for(&engine, None).await {
                Ok(value) if self.engine_current(epoch, &member).await => {
                    reply(&mut socket, 200, &value).await
                }
                Ok(_) => error(&mut socket, 401, "official_gateway_expired").await,
                Err(code) => error(&mut socket, status(&code), &code).await,
            };
        }
        if request.method != "POST" || suffix != "chat/completions" {
            return error(&mut socket, 404, "unsupported_official_endpoint").await;
        }
        if !request
            .headers
            .get("content-type")
            .is_some_and(|v| v.starts_with("application/json"))
        {
            return error(&mut socket, 400, "invalid_official_request").await;
        }
        // 普通 provider 不携带私有头：缺失时由本机代理生成操作 ID，显式提供则仍做校验。
        let id = match request.headers.get("x-clawpanel-operation-id") {
            Some(raw) => {
                let candidate = String::from_utf8_lossy(raw.as_bytes());
                if !(16..=128).contains(&candidate.len())
                    || !candidate
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                {
                    return error(&mut socket, 400, "official_operation_id_invalid").await;
                }
                candidate.into_owned()
            }
            None => identity::random_id(),
        };
        let mut body: Value = match serde_json::from_slice(&request.body) {
            Ok(value) => value,
            Err(_) => return error(&mut socket, 400, "invalid_official_request").await,
        };
        // 冷启动时先拉取一次模型目录，确保后续规整能读到真实的 max_output_tokens 与工具能力。
        let catalog_empty = {
            let state = self.state.lock().await;
            state.models["data"]
                .as_array()
                .is_none_or(|models| models.is_empty())
        };
        if catalog_empty {
            let _ = self.models_for(&engine, None).await;
        }
        let catalog = self.state.lock().await.models.clone();
        sanitize_official_chat_body(&mut body, &catalog);
        let (stream, upstream_stream) = match prepare_engine_transport(&mut body, &catalog) {
            Ok(value) => value,
            Err(code) => return error(&mut socket, 400, &code).await,
        };
        #[cfg(debug_assertions)]
        self.harness_engine_pause().await;
        let (sender, mut receiver) = mpsc::channel(128);
        {
            let mut sinks = self.engine_sinks.lock().await;
            if sinks.contains_key(&id) {
                return error(&mut socket, 409, "official_request_recovery_required").await;
            }
            sinks.insert(id.clone(), sender);
        }
        let accepted = self
            .begin_send_for(
                json!({"operationId":id,"body":body}),
                &engine,
                Some((epoch, &member)),
            )
            .await;
        match accepted {
            Ok(value) if value["accepted"] == true => {}
            other => {
                self.engine_sinks.lock().await.remove(&id);
                let code = match other {
                    Err(code) => code,
                    _ => {
                        let _ = self.control(&id, false).await;
                        "official_request_recovery_required".into()
                    }
                };
                return error(&mut socket, status(&code), &code).await;
            }
        }
        let result = async {
            let deadline=tokio::time::Instant::now()+Duration::from_secs(120);
            let mut started = false;
            let mut request_id = None;
            let mut peer = [0_u8;1];
            loop {
                if !self.engine_current(epoch,&member).await {
                    if started { let _=write_sse(&mut socket,&json!({"error":{"code":"platform_account_changed","message":"platform_account_changed"}})).await;return Ok(()); }
                    return error(&mut socket,401,"platform_account_changed").await;
                }
                let event = tokio::select! {
                    event = receiver.recv() => event,
                    _ = socket.read(&mut peer) => { let _=self.control(&id,true).await; return Ok(()); },
                    _ = tokio::time::sleep_until(deadline) => { let _=self.control(&id,true).await; return Err("official_gateway_timeout".into()); },
                    _ = tokio::time::sleep(Duration::from_millis(200)) => continue,
                };
                let Some(event) = event else { return Err("official_gateway_incomplete".into()); };
                if let Some(value)=event["requestId"].as_str() { request_id=Some(value.to_string()); }
                match event["type"].as_str() {
                    Some("delta") if stream => {
                        #[cfg(debug_assertions)]
                        if event["data"]["usage"].is_object() {
                            self.transport.engine_trace(json!({"phase":"engine_response_usage","operationId":id,"engine":engine,"stream":upstream_stream,"usage":project(&event["data"]["usage"],&["prompt_tokens","completion_tokens","total_tokens"])}));
                        }
                        if !started { write_headers(&mut socket,200,"text/event-stream",&id,request_id.as_deref()).await?;started=true; }
                        write_sse(&mut socket,&event["data"]).await?;
                    },
                    Some("complete") => {
                        #[cfg(debug_assertions)]
                        if event["data"]["usage"].is_object() {
                            self.transport.engine_trace(json!({"phase":"engine_response_usage","operationId":id,"engine":engine,"stream":upstream_stream,"usage":project(&event["data"]["usage"],&["prompt_tokens","completion_tokens","total_tokens"])}));
                        }
                        if stream {
                            // 部分SDK只接事件流；普通官网回复完整到达后再等价投影，不伪造上游流式。
                            let frames = if upstream_stream { Vec::new() } else { completion_frames(&event["data"])? };
                            if !started { write_headers(&mut socket,200,"text/event-stream",&id,request_id.as_deref()).await?; }
                            for frame in frames { write_sse(&mut socket,&frame).await?; }
                            socket.write_all(b"data: [DONE]\n\n").await.map_err(|_|"official_gateway_disconnected")?;
                            return Ok(());
                        }
                        let value=project(&event["data"],&["id","object","created","model","choices","usage"]);
                        return reply_with_id(&mut socket,200,&value,&id,request_id.as_deref()).await;
                    },
                    Some("error") => {
                        let code=event["data"]["code"].as_str().unwrap_or("official_request_unknown");
                        if started { return write_sse(&mut socket,&json!({"error":{"code":code,"message":code,"type":"official_model_error"}})).await; }
                        return reply_with_id(&mut socket,status(code),&json!({"error":{"code":code,"message":code,"type":"official_model_error"}}),&id,request_id.as_deref()).await;
                    },
                    _=>{},
                }
            }
        }.await;
        self.engine_sinks.lock().await.remove(&id);
        if result.is_err() {
            let _ = self.control(&id, true).await;
        }
        let _ = socket.shutdown().await;
        result
    }

    async fn engine_current(&self, epoch: u64, member: &str) -> bool {
        let state = self.state.lock().await;
        state.epoch == epoch
            && state.phase == "bound"
            && state.vault.as_ref().and_then(|v| v.member_id.as_deref()) == Some(member)
    }
}

// OpenClaw 回传历史消息时会将连续文本分块。仅合并没有额外语义的纯文本，
// 将图像、工具、未知字段及空数组原样交给既有的官网请求校验。
fn normalize_openclaw_text_parts(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    for message in messages {
        let Some(parts) = message["content"]
            .as_array()
            .filter(|parts| !parts.is_empty())
        else {
            continue;
        };
        let text: Option<String> = parts
            .iter()
            .map(|part| {
                let fields = part.as_object()?;
                if fields.len() == 2 && part["type"] == "text" {
                    part["text"].as_str()
                } else {
                    None
                }
            })
            .collect();
        if let Some(text) = text {
            message["content"] = Value::String(text);
        }
    }
}

/// 将 CLI / OpenClaw 负载收敛为官网严格 Chat Completions 模式：
/// 仅保留受支持的顶层字段，规整消息、Token 上限与工具声明，避免上游因非标准扩展字段整单拒绝。
fn sanitize_official_chat_body(body: &mut Value, catalog: &Value) {
    normalize_openclaw_text_parts(body);
    let Some(obj) = body.as_object_mut() else {
        return;
    };
    // 顶层严格白名单裁剪：store、prompt_cache_key、thinking 等上游不接受的扩展字段一律剥离。
    const ALLOWED_KEYS: [&str; 13] = [
        "model",
        "messages",
        "stream",
        "stream_options",
        "max_tokens",
        "max_completion_tokens",
        "temperature",
        "top_p",
        "stop",
        "tools",
        "tool_choice",
        "n",
        "parallel_tool_calls",
    ];
    obj.retain(|key, _| ALLOWED_KEYS.contains(&key.as_str()));

    // 按请求模型查目录：输出上限默认 8192 且最高 8192；工具能力缺省视为可用。
    let (max_out_cap, catalog_tool_calls) = {
        let requested_model = obj.get("model").and_then(Value::as_str);
        let entry = requested_model.and_then(|id| {
            catalog["data"]
                .as_array()
                .and_then(|models| models.iter().find(|model| model["id"].as_str() == Some(id)))
        });
        let cap = entry
            .and_then(|model| model["max_output_tokens"].as_u64())
            .unwrap_or(8192)
            .clamp(1, 8192);
        (
            cap,
            entry.and_then(|model| model["capabilities"]["tool_calls"].as_bool()),
        )
    };

    // Token 上限：优先 max_tokens，其次 max_completion_tokens；一律只保留 max_tokens。
    let requested_limit = obj
        .get("max_tokens")
        .and_then(Value::as_u64)
        .filter(|limit| *limit >= 1)
        .or_else(|| {
            obj.get("max_completion_tokens")
                .and_then(Value::as_u64)
                .filter(|limit| *limit >= 1)
        });
    obj.remove("max_completion_tokens");
    match requested_limit {
        Some(limit) => {
            obj.insert("max_tokens".into(), json!(limit.clamp(1, max_out_cap)));
        }
        None => {
            obj.remove("max_tokens");
        }
    }

    // stream_options 仅在流式请求下保留布尔 include_usage。
    if obj.get("stream").and_then(Value::as_bool) == Some(true) {
        let include_usage = obj
            .get("stream_options")
            .and_then(Value::as_object)
            .and_then(|options| options.get("include_usage"))
            .filter(|value| value.is_boolean())
            .cloned();
        match include_usage {
            Some(flag) => {
                obj.insert("stream_options".into(), json!({ "include_usage": flag }));
            }
            None => {
                obj.remove("stream_options");
            }
        }
    } else {
        obj.remove("stream_options");
    }

    // n: null 等价于未指定；非空非法值保留，交给既有校验拒绝。
    if obj.get("n").is_some_and(Value::is_null) {
        obj.remove("n");
    }

    if let Some(messages) = obj.get_mut("messages").and_then(Value::as_array_mut) {
        const STRIPPED_MESSAGE_KEYS: [&str; 8] = [
            "cache_control",
            "reasoning_content",
            "reasoning",
            "timestamp",
            "__openclaw",
            "annotations",
            "refusal",
            "provider_specific_fields",
        ];
        for message in messages.iter_mut() {
            let Some(msg) = message.as_object_mut() else {
                continue;
            };
            // developer 角色官网严格模式不接受，统一降级为 system。
            if msg.get("role").and_then(Value::as_str) == Some("developer") {
                msg.insert("role".into(), json!("system"));
            }
            for key in STRIPPED_MESSAGE_KEYS {
                msg.remove(key);
            }
            if msg
                .get("tool_calls")
                .and_then(Value::as_array)
                .is_some_and(|calls| calls.is_empty())
            {
                msg.remove("tool_calls");
            }
            // 仅保留带工具调用的 assistant 消息的 null content（官网工具回合约定）。
            let assistant_tool_turn = msg.get("role").and_then(Value::as_str) == Some("assistant")
                && msg
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .is_some_and(|calls| !calls.is_empty());
            let replacement = match msg.get("content") {
                Some(Value::Array(parts)) if parts.is_empty() => Some(Value::String(String::new())),
                // 全为纯文本分块时合并为字符串；含图片等真正多模态数组保持原样。
                Some(Value::Array(parts)) => parts
                    .iter()
                    .map(|part| {
                        let fields = part.as_object()?;
                        let kind = fields.get("type").and_then(Value::as_str)?;
                        if !matches!(kind, "text" | "input_text" | "output_text") {
                            return None;
                        }
                        if fields.contains_key("image_url")
                            || fields.contains_key("image")
                            || fields.contains_key("input_image")
                        {
                            return None;
                        }
                        fields.get("text").and_then(Value::as_str)
                    })
                    .collect::<Option<Vec<&str>>>()
                    .map(|parts| Value::String(parts.concat())),
                Some(Value::Null) if !assistant_tool_turn => Some(Value::String(String::new())),
                _ => None,
            };
            if let Some(content) = replacement {
                msg.insert("content".into(), content);
            }
        }
        // 合并连续的前置 system 字符串消息（含 developer 降级产生的 system）。
        let mut leading = 0;
        while let Some(message) = messages.get(leading) {
            let is_system_text = message.get("role").and_then(Value::as_str) == Some("system")
                && message.get("content").is_some_and(Value::is_string);
            if !is_system_text {
                break;
            }
            leading += 1;
        }
        if leading > 1 {
            let joined = messages[..leading]
                .iter()
                .filter_map(|message| message["content"].as_str())
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            if let Some(first) = messages[0].as_object_mut() {
                first.insert("content".into(), Value::String(joined));
            }
            messages.drain(1..leading);
        }
    }

    let tools_disabled = catalog_tool_calls == Some(false);
    if tools_disabled {
        obj.remove("tools");
        obj.remove("tool_choice");
        obj.remove("parallel_tool_calls");
    } else {
        let choice_tool = obj
            .get("tool_choice")
            .and_then(|choice| choice.pointer("/function/name"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let referenced_tools: HashSet<String> = obj
            .get("messages")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|message| message.get("tool_calls").and_then(Value::as_array))
            .flatten()
            .filter_map(|call| call.pointer("/function/name").and_then(Value::as_str))
            .map(str::to_string)
            .collect();
        let mut clear_tools = false;
        if let Some(tools) = obj.get_mut("tools") {
            match tools {
                Value::Null => clear_tools = true,
                Value::Array(items) if items.is_empty() => clear_tools = true,
                Value::Array(items) => {
                    for tool in items.iter_mut() {
                        if let Some(tool) = tool.as_object_mut() {
                            tool.remove("cache_control");
                            if let Some(function) =
                                tool.get_mut("function").and_then(Value::as_object_mut)
                            {
                                function.remove("cache_control");
                            }
                        }
                    }
                    if items.len() > 32 {
                        let function_name = |tool: &Value| {
                            tool.pointer("/function/name")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        };
                        let mut keep = vec![false; items.len()];
                        let mut kept = 0usize;
                        // 优先保留 tool_choice 指向的工具。
                        if let Some(name) = choice_tool.as_deref() {
                            if let Some(index) = items
                                .iter()
                                .position(|tool| function_name(tool).as_deref() == Some(name))
                            {
                                keep[index] = true;
                                kept += 1;
                            }
                        }
                        // 其次保留历史 tool_calls 引用过的工具，按原始顺序去重。
                        if kept < 32 {
                            for (index, tool) in items.iter().enumerate() {
                                if kept >= 32 {
                                    break;
                                }
                                if !keep[index]
                                    && function_name(tool)
                                        .is_some_and(|name| referenced_tools.contains(&name))
                                {
                                    keep[index] = true;
                                    kept += 1;
                                }
                            }
                        }
                        // 最后按原始顺序补足 32 个槽位。
                        for slot in keep.iter_mut() {
                            if kept >= 32 {
                                break;
                            }
                            if !*slot {
                                *slot = true;
                                kept += 1;
                            }
                        }
                        let mut cursor = 0usize;
                        items.retain(|_| {
                            let keep_current = keep[cursor];
                            cursor += 1;
                            keep_current
                        });
                    }
                }
                _ => {}
            }
        }
        if clear_tools {
            obj.remove("tools");
            obj.remove("tool_choice");
            obj.remove("parallel_tool_calls");
        } else if choice_tool.is_some() {
            // 裁剪后若 tool_choice 指向已不存在的工具，则丢弃该选择，避免上游拒绝。
            let present = choice_tool.as_deref().is_some_and(|name| {
                obj.get("tools")
                    .and_then(Value::as_array)
                    .is_some_and(|tools| {
                        tools.iter().any(|tool| {
                            tool.pointer("/function/name").and_then(Value::as_str) == Some(name)
                        })
                    })
            });
            if !present {
                obj.remove("tool_choice");
            }
        }
    }
    // tools 缺失时 tool_choice（对象或字符串）与 parallel_tool_calls 一并移除，避免无工具声明却携带选择。
    if !obj.contains_key("tools") {
        obj.remove("tool_choice");
    }
    // 仅当 tools 仍存在时保留显式 parallel_tool_calls: false，其余一律移除。
    if !obj.contains_key("tools")
        || obj.get("parallel_tool_calls").and_then(Value::as_bool) != Some(false)
    {
        obj.remove("parallel_tool_calls");
    }
}

fn prepare_engine_transport(body: &mut Value, catalog: &Value) -> Result<(bool, bool), String> {
    let object = body.as_object_mut().ok_or("invalid_official_request")?;
    let requested = match object.get("stream") {
        None => false,
        Some(value) => value.as_bool().ok_or("invalid_official_request")?,
    };
    let capability = catalog["data"]
        .as_array()
        .and_then(|models| {
            models
                .iter()
                .find(|model| model["id"].as_str() == object.get("model").and_then(Value::as_str))
        })
        .and_then(|model| model["capabilities"]["streaming"].as_bool());
    // 仅目录明确声明不支持流式时转普通请求；未知模型/能力仍由原校验拒绝。
    let upstream = requested && capability != Some(false);
    if requested && !upstream {
        object.insert("stream".into(), json!(false));
        object.remove("stream_options");
    }
    Ok((requested, upstream))
}

fn completion_frames(completion: &Value) -> Result<Vec<Value>, String> {
    let choices = completion["choices"]
        .as_array()
        .filter(|choices| choices.len() == 1)
        .ok_or("official_gateway_incomplete")?;
    let choice = &choices[0];
    let reason = choice["finish_reason"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or("official_gateway_incomplete")?;
    let mut message = choice["message"]
        .as_object()
        .filter(|message| message.get("role").and_then(Value::as_str) == Some("assistant"))
        .cloned()
        .ok_or("official_gateway_incomplete")?;
    if let Some(calls) = message.get_mut("tool_calls") {
        let calls = calls.as_array_mut().ok_or("official_gateway_incomplete")?;
        for (index, call) in calls.iter_mut().enumerate() {
            call.as_object_mut()
                .ok_or("official_gateway_incomplete")?
                .insert("index".into(), json!(index));
        }
    }
    let common = || json!({"id":completion["id"],"object":"chat.completion.chunk","created":completion["created"],"model":completion["model"]});
    let mut content = common();
    content["choices"] = json!([{"index":0,"delta":message,"finish_reason":null}]);
    let mut finish = common();
    finish["choices"] = json!([{"index":0,"delta":{},"finish_reason":reason}]);
    if completion["usage"].is_object() {
        finish["usage"] = completion["usage"].clone();
    }
    Ok(vec![content, finish])
}

struct Request {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}
async fn read_request(socket: &mut TcpStream) -> Result<Request, String> {
    let mut bytes = Vec::new();
    let mut buffer = [0_u8; 4096];
    let end = loop {
        if let Some(at) = bytes.windows(4).position(|v| v == b"\r\n\r\n") {
            if at > 16384 {
                return Err("header_limit".into());
            }
            break at + 4;
        }
        if bytes.len() > 16384 {
            return Err("header_limit".into());
        }
        let read = socket.read(&mut buffer).await.map_err(|_| "http_read")?;
        if read == 0 {
            return Err("http_eof".into());
        }
        bytes.extend_from_slice(&buffer[..read]);
    };
    let header = std::str::from_utf8(&bytes[..end]).map_err(|_| "invalid_header")?;
    let mut lines = header.split("\r\n");
    let first: Vec<_> = lines.next().ok_or("invalid_header")?.split(' ').collect();
    if first.len() != 3
        || first[2] != "HTTP/1.1"
        || !first[1].starts_with('/')
        || first[1].contains(['?', '#', '%', '\\'])
    {
        return Err("invalid_header".into());
    }
    let (method, path) = (first[0].to_string(), first[1].to_string());
    let mut headers = HashMap::new();
    for line in lines.filter(|line| !line.is_empty()) {
        let (key, value) = line.split_once(':').ok_or("invalid_header")?;
        if !key.bytes().all(|v| v.is_ascii_alphanumeric() || v == b'-')
            || value.chars().any(|v| v.is_control() && v != '\t')
        {
            return Err("invalid_header".into());
        }
        if headers
            .insert(key.to_ascii_lowercase(), value.trim().to_string())
            .is_some()
        {
            return Err("duplicate_header".into());
        }
    }
    if headers.contains_key("transfer-encoding") || headers.contains_key("expect") {
        return Err("unsupported_encoding".into());
    }
    let length = match headers.get("content-length") {
        Some(v) if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) => {
            v.parse::<usize>().map_err(|_| "invalid_length")?
        }
        Some(_) => return Err("invalid_length".into()),
        None => 0,
    };
    if length > 1024 * 1024 || bytes.len() > end + length {
        return Err("body_limit".into());
    }
    while bytes.len() < end + length {
        let read = socket.read(&mut buffer).await.map_err(|_| "http_read")?;
        if read == 0 {
            return Err("http_eof".into());
        }
        bytes.extend_from_slice(&buffer[..read]);
        if bytes.len() > end + length {
            return Err("http_pipeline".into());
        }
    }
    Ok(Request {
        method,
        path,
        headers,
        body: bytes[end..].to_vec(),
    })
}
fn status(code: &str) -> u16 {
    match code {
        "insufficient_credit" => 402,
        "model_not_allowed" | "account_restricted" => 403,
        "concurrency_limit_exceeded"
        | "rate_limited"
        | "daily_request_limit_exceeded"
        | "cost_budget_exceeded" => 429,
        "platform_login_required"
        | "platform_binding_required"
        | "platform_account_changed"
        | "invalid_token" => 401,
        "official_request_recovery_required"
        | "idempotency_conflict"
        | "official_request_id_unknown" => 409,
        "invalid_request"
        | "invalid_official_request"
        | "unsupported_official_request"
        | "official_request_too_large"
        | "context_limit_exceeded" => 400,
        _ => 503,
    }
}
async fn write_headers(
    socket: &mut TcpStream,
    status: u16,
    kind: &str,
    id: &str,
    request: Option<&str>,
) -> Result<(), String> {
    let reason = if status == 200 {
        "OK"
    } else {
        "Official model request failed"
    };
    let extra = if id.is_empty() {
        String::new()
    } else {
        format!("X-ClawPanel-Operation-ID: {id}\r\n")
    };
    let reference = request
        .map(|id| format!("X-Model-Request-ID: {id}\r\n"))
        .unwrap_or_default();
    let header=format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\nX-Should-Retry: false\r\n{extra}{reference}\r\n");
    socket
        .write_all(header.as_bytes())
        .await
        .map_err(|_| "official_gateway_disconnected".into())
}
async fn reply_with_id(
    socket: &mut TcpStream,
    status: u16,
    value: &Value,
    id: &str,
    request: Option<&str>,
) -> Result<(), String> {
    write_headers(socket, status, "application/json", id, request).await?;
    socket
        .write_all(&serde_json::to_vec(value).map_err(|_| "official_gateway_response")?)
        .await
        .map_err(|_| "official_gateway_disconnected".into())
}
async fn reply(socket: &mut TcpStream, status: u16, value: &Value) -> Result<(), String> {
    reply_with_id(socket, status, value, "", None).await
}
async fn error(socket: &mut TcpStream, status: u16, code: &str) -> Result<(), String> {
    reply(
        socket,
        status,
        &json!({"error":{"code":code,"message":code,"type":"official_model_error"}}),
    )
    .await
}
async fn write_sse(socket: &mut TcpStream, value: &Value) -> Result<(), String> {
    let frame = format!(
        "data: {}\n\n",
        serde_json::to_string(value).map_err(|_| "official_gateway_response")?
    );
    tokio::time::timeout(Duration::from_secs(15), socket.write_all(frame.as_bytes()))
        .await
        .map_err(|_| "official_gateway_slow_reader")?
        .map_err(|_| "official_gateway_disconnected".into())
}

#[cfg(test)]
mod openclaw_text_tests {
    use super::*;

    #[test]
    fn openclaw_history_joins_only_plain_text_parts() {
        let mut request = json!({"messages":[
            {"role":"user","content":[{"type":"text","text":"上轮："},{"type":"text","text":"保留\n空格 "}]},
            {"role":"assistant","content":null,"tool_calls":[]},
            {"role":"tool","content":"工具结果","tool_call_id":"t1"}
        ]});
        let original = request.clone();
        normalize_openclaw_text_parts(&mut request);
        assert_eq!(request["messages"][0]["content"], "上轮：保留\n空格 ");
        assert_eq!(request["messages"][1], original["messages"][1]);
        assert_eq!(request["messages"][2], original["messages"][2]);
        for parts in [
            json!([]),
            json!([{"type":"text","text":"前缀"},{"type":"image_url","image_url":{}}]),
            json!([{"type":"text","text":"内容","cache_control":{}}]),
            json!([{"type":"text","text":null}]),
        ] {
            let mut body = json!({"messages":[{"role":"user","content":parts}]});
            normalize_openclaw_text_parts(&mut body);
            assert_eq!(body["messages"][0]["content"], parts);
        }
    }
}

#[cfg(test)]
mod official_payload_tests {
    use super::*;

    // 构造含单个官方模型的目录夹具；max_output_tokens 与 tool_calls 能力按需写入。
    fn catalog(max_output_tokens: Option<u64>, tool_calls: Option<bool>) -> Value {
        let mut model = serde_json::Map::new();
        model.insert("id".into(), json!("official/deepseek-flash"));
        if let Some(max) = max_output_tokens {
            model.insert("max_output_tokens".into(), json!(max));
        }
        if let Some(tool_calls) = tool_calls {
            model.insert("capabilities".into(), json!({ "tool_calls": tool_calls }));
        }
        json!({ "data": [Value::Object(model)] })
    }

    fn tool(name: &str) -> Value {
        json!({
            "type": "function",
            "function": {
                "name": name,
                "parameters": { "type": "object", "properties": {} }
            }
        })
    }

    #[test]
    fn status_maps_official_and_admission_error_codes() {
        assert_eq!(status("invalid_request"), 400);
        assert_eq!(status("insufficient_credit"), 402);
        assert_eq!(status("daily_request_limit_exceeded"), 429);
        assert_eq!(status("cost_budget_exceeded"), 429);
        assert_eq!(status("account_restricted"), 403);
        // 既有错误码保持兼容
        assert_eq!(status("model_not_allowed"), 403);
        assert_eq!(status("rate_limited"), 429);
        assert_eq!(status("invalid_official_request"), 400);
        assert_eq!(status("unknown_official_error"), 503);
    }

    #[test]
    fn sanitizes_raw_openclaw_payload_for_strict_official_schema() {
        let mut body = json!({
            "model": "official/deepseek-flash",
            "store": false,
            "prompt_cache_key": "cache-1",
            "prompt_cache_retention": "24h",
            "reasoning_effort": "high",
            "reasoning": { "effort": "high" },
            "thinking": { "type": "enabled" },
            "enable_thinking": true,
            "chat_template_kwargs": { "enable_thinking": true },
            "metadata": { "trace": "x" },
            "user": "tester",
            "tool_stream": true,
            "service_tier": "auto",
            "stream": false,
            "stream_options": { "include_usage": true },
            "n": null,
            "max_completion_tokens": 8192,
            "parallel_tool_calls": true,
            "temperature": 0.2,
            "stop": ["END"],
            "tools": [{
                "type": "function",
                "cache_control": { "type": "ephemeral" },
                "function": {
                    "name": "lookup",
                    "cache_control": { "type": "ephemeral" },
                    "parameters": { "type": "object" }
                }
            }],
            "messages": [
                { "role": "system", "content": "系统提示" },
                { "role": "developer", "content": "开发者提示" },
                { "role": "user", "cache_control": { "type": "ephemeral" }, "content": [
                    { "type": "text", "text": "第一段", "cache_control": { "type": "ephemeral" } },
                    { "type": "text", "text": "第二段" }
                ]},
                { "role": "assistant", "reasoning_content": "思考", "content": null, "tool_calls": [] },
                { "role": "assistant", "reasoning": "思考", "content": null, "tool_calls": [
                    { "id": "call_1", "type": "function", "function": { "name": "lookup", "arguments": "{}" } }
                ]},
                { "role": "tool", "content": null, "tool_call_id": "call_1", "timestamp": 1, "annotations": [], "refusal": null, "provider_specific_fields": {}, "__openclaw": { "x": 1 } }
            ]
        });
        let original_tool_calls = body["messages"][4]["tool_calls"].clone();

        sanitize_official_chat_body(&mut body, &catalog(Some(2048), Some(true)));

        // 顶层非白名单字段全部剥离，合法字段保留
        for removed in [
            "store",
            "prompt_cache_key",
            "prompt_cache_retention",
            "reasoning_effort",
            "reasoning",
            "thinking",
            "enable_thinking",
            "chat_template_kwargs",
            "metadata",
            "user",
            "tool_stream",
            "service_tier",
            "stream_options",
            "n",
            "max_completion_tokens",
            "parallel_tool_calls",
        ] {
            assert!(body.get(removed).is_none(), "顶层字段 {removed} 必须被剥离");
        }
        assert_eq!(body["model"], "official/deepseek-flash");
        assert_eq!(body["temperature"], 0.2);
        assert_eq!(body["stop"], json!(["END"]));
        assert_eq!(body["stream"], false);
        // 请求上限按目录 max_output_tokens 收敛为 2048
        assert_eq!(body["max_tokens"], 2048);
        // tools 对象与 function 对象的 cache_control 都剥离
        let tools = body["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1);
        assert!(tools[0].get("cache_control").is_none());
        assert!(tools[0]["function"].get("cache_control").is_none());
        assert_eq!(tools[0]["function"]["name"], "lookup");

        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 5);
        // developer 降级为 system，并与前置 system 以双换行合并
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "系统提示\n\n开发者提示");
        // 数组纯文本分块（含 cache_control 元数据）合并为字符串，消息级 cache_control 移除
        assert_eq!(messages[1]["role"], "user");
        assert_eq!(messages[1]["content"], "第一段第二段");
        assert!(messages[1].get("cache_control").is_none());
        // 空 tool_calls 移除且 null content 修正为空字符串
        assert_eq!(messages[2]["role"], "assistant");
        assert_eq!(messages[2]["content"], "");
        assert!(messages[2].get("tool_calls").is_none());
        assert!(messages[2].get("reasoning_content").is_none());
        // 带工具调用的 assistant 保留 null content 与原工具调用
        assert_eq!(messages[3]["role"], "assistant");
        assert!(messages[3]["content"].is_null());
        assert_eq!(messages[3]["tool_calls"], original_tool_calls);
        assert!(messages[3].get("reasoning").is_none());
        // tool 消息的 null content 修正为空字符串，非标准字段全部移除
        assert_eq!(messages[4]["role"], "tool");
        assert_eq!(messages[4]["content"], "");
        assert_eq!(messages[4]["tool_call_id"], "call_1");
        for removed in [
            "timestamp",
            "annotations",
            "refusal",
            "provider_specific_fields",
            "__openclaw",
        ] {
            assert!(
                messages[4].get(removed).is_none(),
                "消息字段 {removed} 必须被移除"
            );
        }
    }

    #[test]
    fn uses_matching_catalog_model_metadata() {
        let catalog = json!({"data": [
            {"id": "official/deepseek-flash", "max_output_tokens": 2048, "capabilities": {"tool_calls": true}},
            {"id": "official/other", "max_output_tokens": 512, "capabilities": {"tool_calls": false}}
        ]});
        let mut body = json!({
            "model": "official/other",
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 4096,
            "tools": [tool("lookup")],
            "tool_choice": {"type": "function", "function": {"name": "lookup"}},
            "parallel_tool_calls": false
        });
        sanitize_official_chat_body(&mut body, &catalog);
        assert_eq!(body["max_tokens"], 512);
        assert!(body.get("tools").is_none());
        assert!(body.get("tool_choice").is_none());
        assert!(body.get("parallel_tool_calls").is_none());

        // 未知模型不套用其他模型的能力，按默认上限 8192 且不误删工具
        let mut body = json!({
            "model": "official/unknown",
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 4096,
            "tools": [tool("lookup")]
        });
        sanitize_official_chat_body(&mut body, &catalog);
        assert_eq!(body["max_tokens"], 4096);
        assert_eq!(body["tools"].as_array().unwrap().len(), 1);

        // 目录为空对象或 data 为空时同样按默认上限处理且不 panic
        for empty_catalog in [json!({}), json!({"data": []})] {
            let mut body = json!({
                "model": "official/deepseek-flash",
                "messages": [{"role": "user", "content": "hi"}],
                "max_completion_tokens": 8192
            });
            sanitize_official_chat_body(&mut body, &empty_catalog);
            assert_eq!(body["max_tokens"], 8192);
            assert!(body.get("max_completion_tokens").is_none());
        }
    }

    #[test]
    fn normalizes_token_limits_and_removes_invalid_ones() {
        let cap_2048 = catalog(Some(2048), Some(true));
        // max_tokens 优先于 max_completion_tokens，且 max_completion_tokens 始终移除
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "max_tokens": 100,
            "max_completion_tokens": 5000
        });
        sanitize_official_chat_body(&mut body, &cap_2048);
        assert_eq!(body["max_tokens"], 100);
        assert!(body.get("max_completion_tokens").is_none());

        // 仅 max_completion_tokens 时取用并按目录上限 2048 收敛
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "max_completion_tokens": 8192
        });
        sanitize_official_chat_body(&mut body, &cap_2048);
        assert_eq!(body["max_tokens"], 2048);
        assert!(body.get("max_completion_tokens").is_none());

        // 无目录时上限 8192
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "max_completion_tokens": 8192
        });
        sanitize_official_chat_body(&mut body, &json!({"data": []}));
        assert_eq!(body["max_tokens"], 8192);
        assert!(body.get("max_completion_tokens").is_none());

        // 目录上限高于 8192 时仍封顶 8192
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "max_tokens": 20000
        });
        sanitize_official_chat_body(&mut body, &catalog(Some(20000), Some(true)));
        assert_eq!(body["max_tokens"], 8192);

        // 0 / null / 负数 / 非数字一律视为未指定并移除 max_tokens
        for limit in [json!(0), json!(null), json!(-5), json!("100")] {
            let mut body = json!({
                "model": "official/deepseek-flash",
                "messages": [],
                "max_tokens": limit.clone()
            });
            sanitize_official_chat_body(&mut body, &cap_2048);
            assert!(
                body.get("max_tokens").is_none(),
                "非法上限 {limit} 应被移除"
            );
        }
    }

    #[test]
    fn normalizes_stream_options_and_null_n() {
        let cap = catalog(Some(4096), Some(true));
        // 非流式请求一律剥离 stream_options
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "stream": false,
            "stream_options": {"include_usage": true}
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(body.get("stream_options").is_none());

        // 流式请求仅保留布尔 include_usage
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "stream": true,
            "stream_options": {"include_usage": true, "extra": 1}
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["stream_options"], json!({"include_usage": true}));

        // 非布尔 include_usage 或非对象 stream_options 移除整个字段
        for options in [
            json!({"include_usage": "yes"}),
            json!({"include_usage": null}),
            json!({"other": true}),
            json!({}),
            json!("bad"),
            json!([]),
        ] {
            let mut body = json!({
                "model": "official/deepseek-flash",
                "messages": [],
                "stream": true,
                "stream_options": options
            });
            sanitize_official_chat_body(&mut body, &cap);
            assert!(
                body.get("stream_options").is_none(),
                "非法 stream_options 应被移除"
            );
        }

        // n: null 移除；非空非法值保留，交由既有校验拒绝
        let mut body = json!({"model": "official/deepseek-flash", "messages": [], "n": null});
        sanitize_official_chat_body(&mut body, &cap);
        assert!(body.get("n").is_none());
        let mut body = json!({"model": "official/deepseek-flash", "messages": [], "n": 2});
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["n"], 2);
    }

    #[test]
    fn keeps_parallel_false_only_when_tools_present() {
        let cap = catalog(Some(4096), Some(true));
        // 有工具时 true 被移除、false 保留
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "tools": [tool("a")],
            "parallel_tool_calls": true
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(body.get("parallel_tool_calls").is_none());

        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "tools": [tool("a")],
            "parallel_tool_calls": false
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["parallel_tool_calls"], false);

        // 工具为空数组或 null：tools、tool_choice、parallel_tool_calls 一并移除
        for tools in [json!([]), json!(null)] {
            let mut body = json!({
                "model": "official/deepseek-flash",
                "messages": [],
                "tools": tools,
                "tool_choice": {"type": "function", "function": {"name": "a"}},
                "parallel_tool_calls": false
            });
            sanitize_official_chat_body(&mut body, &cap);
            assert!(body.get("tools").is_none());
            assert!(body.get("tool_choice").is_none());
            assert!(body.get("parallel_tool_calls").is_none());
        }

        // 未携带 tools 时，即使 parallel_tool_calls 为 false 也不保留
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "parallel_tool_calls": false
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(body.get("parallel_tool_calls").is_none());

        // 非布尔 parallel_tool_calls 在工具存在时同样移除
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [],
            "tools": [tool("a")],
            "parallel_tool_calls": "no"
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(body.get("parallel_tool_calls").is_none());
    }

    #[test]
    fn platform_gateway_drops_tool_choice_without_tools_or_with_empty_tool_name() {
        let cap = catalog(Some(4096), Some(true));
        // tools 缺失时，字符串形式的 tool_choice 也必须移除
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tool_choice": "auto"
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(
            body.get("tool_choice").is_none(),
            "缺少 tools 时字符串 tool_choice 必须移除"
        );

        // tools 缺失时，对象形式的 tool_choice 同样移除
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tool_choice": {"type": "function", "function": {"name": "lookup"}}
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(
            body.get("tool_choice").is_none(),
            "缺少 tools 时对象 tool_choice 必须移除"
        );

        // tools 存在但 tool_choice 指向空函数名时移除，工具本身保留
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [tool("lookup")],
            "tool_choice": {"type": "function", "function": {"name": ""}}
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(
            body.get("tool_choice").is_none(),
            "空函数名的 tool_choice 必须移除"
        );
        assert_eq!(body["tools"].as_array().unwrap().len(), 1);

        // tools 存在时字符串 tool_choice 保持既有行为，不受本次修复影响
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [tool("lookup")],
            "tool_choice": "auto"
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["tool_choice"], "auto");
    }

    #[test]
    fn caps_tools_to_32_keeping_tool_choice_and_history_referenced_tools() {
        let cap = catalog(Some(4096), Some(true));
        let tools: Vec<Value> = (0..40)
            .map(|index| {
                let name = format!("tool_{index:02}");
                json!({
                    "type": "function",
                    "cache_control": {"type": "ephemeral"},
                    "function": {
                        "name": name,
                        "cache_control": {"type": "ephemeral"},
                        "parameters": {"type": "object"}
                    }
                })
            })
            .collect();
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": null, "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "tool_30", "arguments": "{}"}},
                    {"id": "c2", "type": "function", "function": {"name": "tool_38", "arguments": "{}"}},
                    {"id": "c3", "type": "function", "function": {"name": "tool_30", "arguments": "{}"}}
                ]},
                {"role": "tool", "content": "ok", "tool_call_id": "c1"}
            ],
            "tools": tools,
            "tool_choice": {"type": "function", "function": {"name": "tool_35"}},
            "parallel_tool_calls": false
        });
        sanitize_official_chat_body(&mut body, &cap);

        let kept = body["tools"].as_array().unwrap();
        assert_eq!(kept.len(), 32);
        let names: Vec<&str> = kept
            .iter()
            .filter_map(|tool| tool["function"]["name"].as_str())
            .collect();
        assert!(names.contains(&"tool_35"), "tool_choice 指定的工具必须保留");
        assert!(
            names.contains(&"tool_30"),
            "历史 tool_calls 引用的工具必须保留"
        );
        assert!(
            names.contains(&"tool_38"),
            "历史 tool_calls 引用的工具必须保留"
        );
        // 保留工具维持原始相对顺序，且重复引用只保留一次
        let mut expected: Vec<String> = (0..=28).map(|index| format!("tool_{index:02}")).collect();
        expected.push("tool_30".into());
        expected.push("tool_35".into());
        expected.push("tool_38".into());
        assert_eq!(
            names,
            expected.iter().map(String::as_str).collect::<Vec<_>>()
        );
        // 保留下来的工具对象及 function 内的 cache_control 都已剥离
        assert!(kept.iter().all(|tool| {
            tool.get("cache_control").is_none() && tool["function"].get("cache_control").is_none()
        }));
        // tool_choice 指向保留工具时保留
        assert_eq!(body["tool_choice"]["function"]["name"], "tool_35");
        assert_eq!(body["parallel_tool_calls"], false);

        // tool_choice 指向不存在的工具时移除
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [tool("a"), tool("b")],
            "tool_choice": {"type": "function", "function": {"name": "missing"}}
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert!(body.get("tool_choice").is_none());
        assert_eq!(body["tools"].as_array().unwrap().len(), 2);

        // tool_choice 引用存在工具时保留
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [tool("a"), tool("b")],
            "tool_choice": {"type": "function", "function": {"name": "b"}}
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["tool_choice"]["function"]["name"], "b");
    }

    #[test]
    fn disabled_tool_capability_strips_tools_choice_and_parallel_flag() {
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [tool("lookup")],
            "tool_choice": {"type": "function", "function": {"name": "lookup"}},
            "parallel_tool_calls": false
        });
        sanitize_official_chat_body(&mut body, &catalog(Some(4096), Some(false)));
        assert!(body.get("tools").is_none());
        assert!(body.get("tool_choice").is_none());
        assert!(body.get("parallel_tool_calls").is_none());
        assert_eq!(body["messages"][0]["content"], "hi");

        // 目录缺少 capabilities 时不误删工具
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [tool("lookup")],
            "tool_choice": {"type": "function", "function": {"name": "lookup"}},
            "parallel_tool_calls": false
        });
        sanitize_official_chat_body(&mut body, &catalog(Some(4096), None));
        assert_eq!(body["tools"].as_array().unwrap().len(), 1);
        assert_eq!(body["tool_choice"]["function"]["name"], "lookup");
        assert_eq!(body["parallel_tool_calls"], false);
    }

    #[test]
    fn normalizes_messages_roles_content_and_merges_leading_system_messages() {
        let cap = catalog(Some(4096), Some(true));
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [
                {"role": "system", "content": "A"},
                {"role": "developer", "content": "B"},
                {"role": "developer", "content": ""},
                {"role": "system", "content": "C"},
                {"role": "user", "content": []},
                {"role": "assistant", "content": null, "tool_calls": []},
                {"role": "assistant", "content": null, "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "lookup", "arguments": "{}"}}
                ]},
                {"role": "tool", "content": null, "tool_call_id": "c1"},
                {"role": "user", "content": [
                    {"type": "input_text", "text": "看"},
                    {"type": "output_text", "text": "图", "cache_control": {"type": "ephemeral"}}
                ]}
            ]
        });
        sanitize_official_chat_body(&mut body, &cap);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 6);
        // 前 4 条 system/developer 合并为一条，空字符串不参与拼接
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "A\n\nB\n\nC");
        // 空数组 content -> 空字符串
        assert_eq!(messages[1]["role"], "user");
        assert_eq!(messages[1]["content"], "");
        // 空 tool_calls 被移除后，非工具 assistant 的 null content 修正为空字符串
        assert_eq!(messages[2]["role"], "assistant");
        assert_eq!(messages[2]["content"], "");
        assert!(messages[2].get("tool_calls").is_none());
        // 带工具调用的 assistant 保留 null content
        assert_eq!(messages[3]["role"], "assistant");
        assert!(messages[3]["content"].is_null());
        assert_eq!(messages[3]["tool_calls"].as_array().unwrap().len(), 1);
        // tool 消息的 null content 修正为空字符串
        assert_eq!(messages[4]["role"], "tool");
        assert_eq!(messages[4]["content"], "");
        // input_text / output_text 纯文本分块也能合并
        assert_eq!(messages[5]["role"], "user");
        assert_eq!(messages[5]["content"], "看图");

        // 前置 system 全为空字符串时仍保留单条空 system 消息
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [
                {"role": "system", "content": ""},
                {"role": "developer", "content": ""},
                {"role": "user", "content": "hi"}
            ]
        });
        sanitize_official_chat_body(&mut body, &cap);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "");
        assert_eq!(messages[1]["content"], "hi");

        // 遇到非 system 消息即停止合并，后续 system 不参与前置合并
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [
                {"role": "system", "content": "A"},
                {"role": "developer", "content": "B"},
                {"role": "user", "content": "hi"},
                {"role": "system", "content": "C"},
                {"role": "developer", "content": "D"}
            ]
        });
        sanitize_official_chat_body(&mut body, &cap);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 4);
        assert_eq!(messages[0]["content"], "A\n\nB");
        assert_eq!(messages[2]["role"], "system");
        assert_eq!(messages[2]["content"], "C");
        assert_eq!(messages[3]["role"], "system");
        assert_eq!(messages[3]["content"], "D");
    }

    #[test]
    fn preserves_multimodal_image_content_arrays() {
        let cap = catalog(Some(4096), Some(true));
        for content in [
            json!([
                {"type": "text", "text": "看图"},
                {"type": "image_url", "image_url": {"url": "https://example.invalid/a.png"}}
            ]),
            json!([
                {"type": "text", "text": "内联", "image_url": {"url": "https://example.invalid/b.png"}},
                {"type": "text", "text": "继续"}
            ]),
            json!([{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AA=="}}]),
            json!([{"type": "input_image", "image_url": "https://example.invalid/c.png"}]),
            json!([
                {"type": "text", "text": "描述"},
                {"type": "input_image", "image_url": "https://example.invalid/d.png"}
            ]),
        ] {
            let mut body = json!({
                "model": "official/deepseek-flash",
                "messages": [{"role": "user", "content": content.clone()}]
            });
            sanitize_official_chat_body(&mut body, &cap);
            assert_eq!(
                body["messages"][0]["content"], content,
                "含图片的多模态数组必须保持原样"
            );
        }

        // 含图片的 system 内容保持数组，并阻断前置 system 合并
        let image_content = json!([
            {"type": "text", "text": "描述"},
            {"type": "image_url", "image_url": {"url": "https://example.invalid/e.png"}}
        ]);
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [
                {"role": "system", "content": image_content.clone()},
                {"role": "system", "content": "B"}
            ]
        });
        sanitize_official_chat_body(&mut body, &cap);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["content"], image_content);
        assert_eq!(messages[1]["content"], "B");

        // 恰好是 2 字段纯文本分块时由 normalize_openclaw_text_parts 先行合并为字符串
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": "A"},
                {"type": "text", "text": "B"}
            ]}]
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["messages"][0]["content"], "AB");
    }

    #[test]
    fn tolerates_non_object_or_partial_payloads() {
        let cap = catalog(Some(2048), Some(true));
        // 非对象请求体原样返回，不 panic
        let mut body = json!(["not", "object"]);
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body, json!(["not", "object"]));
        // messages 非数组时不触碰消息，仍完成顶层裁剪与 Token 规整
        let mut body = json!({
            "model": "official/deepseek-flash",
            "messages": "not-array",
            "max_tokens": 100,
            "store": false
        });
        sanitize_official_chat_body(&mut body, &cap);
        assert_eq!(body["max_tokens"], 100);
        assert!(body.get("store").is_none());
        assert_eq!(body["messages"], "not-array");
    }
}
