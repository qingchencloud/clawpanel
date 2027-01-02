//! Milestone 5：厂商预设目录、一键拉取上游模型、多端点并行测速、安全声明式余额查询、SSRF 防护与共享出站代理客户端（Rust 桌面端）

use super::db::{
    get_outbound_proxy_conn, get_provider_private_conn, set_meta_json_conn,
    update_provider_balance_only_conn, ProviderRecord,
};
use futures_util::future::join_all;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const PRESETS_JSON: &str = include_str!("../../../../scripts/switch/provider-presets.json");

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ClientCacheKey {
    enabled: bool,
    url: String,
    no_proxy: String,
    timeout_secs: Option<u64>,
}

static CLIENT_CACHE: OnceLock<Mutex<HashMap<ClientCacheKey, reqwest::Client>>> = OnceLock::new();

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

const MAX_OUTBOUND_REDIRECTS: usize = 5;
pub(crate) const MAX_API_RESPONSE_BYTES: usize = 10 * 1024 * 1024;
const MAX_PROBE_RESPONSE_BYTES: usize = 256 * 1024;

struct SsrfGuardedDnsResolver;

impl reqwest::dns::Resolve for SsrfGuardedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let host = name
                .as_str()
                .trim_matches(|c| c == '[' || c == ']')
                .to_ascii_lowercase();
            let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { Box::new(e) })?
                .collect();
            for addr in &addrs {
                if is_blocked_metadata_ip(addr.ip()) {
                    let err: Box<dyn std::error::Error + Send + Sync> =
                        Box::new(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            format!(
                                "安全拦截：域名 {host} 解析指向元数据或保留地址 ({})",
                                addr.ip()
                            ),
                        ));
                    return Err(err);
                }
            }
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// 复用按代理配置与超时键缓存的共享 `reqwest::Client`（禁用自动 30x 重定向并钉扎 DNS 防护，防 SSRF 绕过）
pub(crate) fn get_cached_http_client_for_proxy(
    proxy_cfg: &Value,
    timeout_secs: Option<u64>,
) -> Result<reqwest::Client, String> {
    let enabled = proxy_cfg
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let url = proxy_cfg
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let no_proxy = proxy_cfg
        .get("noProxy")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if enabled && !url.is_empty() && (url.starts_with("socks5://") || url.starts_with("socks5h://"))
    {
        return Err(
            "桌面端 Rust 传输层当前原生支持 http:// 与 https:// 出站代理；若使用 Clash/V2Ray 请填写其 HTTP 代理端口（如 http://127.0.0.1:7890）"
                .into(),
        );
    }

    let key = ClientCacheKey {
        enabled: enabled && !url.is_empty(),
        url: if enabled { url.clone() } else { String::new() },
        no_proxy: if enabled {
            no_proxy.clone()
        } else {
            String::new()
        },
        timeout_secs,
    };

    let cache = CLIENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(existing) = guard.get(&key) {
            return Ok(existing.clone());
        }
    }

    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(Arc::new(SsrfGuardedDnsResolver));
    if let Some(secs) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(secs.max(3)));
    }
    if key.enabled {
        let mut proxy =
            reqwest::Proxy::all(&key.url).map_err(|e| format!("出站代理地址无效: {e}"))?;
        if !key.no_proxy.is_empty() {
            proxy = proxy.no_proxy(reqwest::NoProxy::from_string(&key.no_proxy));
        }
        builder = builder.proxy(proxy);
    }
    let client = builder
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?;

    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 16 {
            guard.clear();
        }
        guard.insert(key, client.clone());
    }
    Ok(client)
}

/// 逐块读取有界 HTTP 响应体，超出字节上限立即截断并报错防 OOM
pub(crate) async fn read_response_text_bounded(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    let limit = max_bytes.max(1024);
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取响应数据流失败: {e}"))?
    {
        if buf.len().saturating_add(chunk.len()) > limit {
            return Err(format!("响应体超过 {limit} 字节上限"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn is_sensitive_redirect_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "authorization" | "x-api-key" | "api-key" | "cookie" | "proxy-authorization"
    )
}

fn url_origin_tuple(url: &reqwest::Url) -> (String, String, Option<u16>) {
    (
        url.scheme().to_ascii_lowercase(),
        url.host_str().unwrap_or("").to_ascii_lowercase(),
        url.port_or_known_default(),
    )
}

/// 带逐跳 SSRF 校验的手工重定向请求执行器（最多 5 跳，跨源自动剥离认证头）
pub(crate) async fn send_with_safe_redirects(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    basic_auth: Option<(&str, &str)>,
    body: Option<Vec<u8>>,
) -> Result<reqwest::Response, String> {
    let mut cur_url = url.to_string();
    let mut cur_method = method;
    let mut cur_headers: Vec<(String, String)> = headers.to_vec();
    let mut cur_bearer = bearer_token.map(str::to_string);
    let mut cur_basic = basic_auth.map(|(u, p)| (u.to_string(), p.to_string()));
    let mut cur_body = body;

    for hop in 0..=MAX_OUTBOUND_REDIRECTS {
        validate_outbound_url(&cur_url)?;
        let parsed_cur =
            reqwest::Url::parse(&cur_url).map_err(|e| format!("无效出站 URL ({cur_url}): {e}"))?;
        let mut req = client.request(cur_method.clone(), &cur_url);
        for (k, v) in &cur_headers {
            req = req.header(k.as_str(), v.as_str());
        }
        if let Some(tok) = cur_bearer.as_deref().filter(|s| !s.is_empty()) {
            req = req.bearer_auth(tok);
        }
        if let Some((u, p)) = cur_basic.as_ref() {
            if !u.is_empty() || !p.is_empty() {
                req = req.basic_auth(u, Some(p));
            }
        }
        if let Some(bytes) = cur_body.as_ref() {
            req = req.body(bytes.clone());
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("出站请求失败 ({cur_url}): {e}"))?;
        let status = resp.status().as_u16();
        if !matches!(status, 301 | 302 | 303 | 307 | 308) {
            return Ok(resp);
        }
        let Some(loc_val) = resp.headers().get(reqwest::header::LOCATION) else {
            return Ok(resp);
        };
        let loc_str = loc_val
            .to_str()
            .map_err(|_| "重定向 Location 头包含非法非 ASCII 字符".to_string())?;
        if hop >= MAX_OUTBOUND_REDIRECTS {
            return Err(format!(
                "出站请求重定向次数超过上限 ({MAX_OUTBOUND_REDIRECTS})"
            ));
        }
        let next_parsed = parsed_cur
            .join(loc_str)
            .map_err(|e| format!("解析重定向地址失败 ({loc_str}): {e}"))?;
        let next_url = next_parsed.to_string();
        validate_outbound_url(&next_url)?;

        if url_origin_tuple(&parsed_cur) != url_origin_tuple(&next_parsed) {
            cur_bearer = None;
            cur_basic = None;
            cur_headers.retain(|(k, _)| !is_sensitive_redirect_header(k));
        }
        if matches!(status, 301..=303)
            && cur_method != reqwest::Method::GET
            && cur_method != reqwest::Method::HEAD
        {
            cur_method = reqwest::Method::GET;
            cur_body = None;
        }
        cur_url = next_url;
    }
    Err(format!(
        "出站请求重定向次数超过上限 ({MAX_OUTBOUND_REDIRECTS})"
    ))
}

pub(crate) fn get_cached_http_client(
    conn: &Connection,
    timeout_secs: Option<u64>,
) -> Result<reqwest::Client, String> {
    let cfg = get_outbound_proxy_conn(conn).unwrap_or_else(|_| {
        json!({
            "enabled": false,
            "url": "",
            "noProxy": "localhost,127.0.0.1,::1",
        })
    });
    get_cached_http_client_for_proxy(&cfg, timeout_secs)
}

/// 校验外部 URL 防护 SSRF（拦截云元数据 IP 与链路本地元数据段，仍允许本地 Ollama/vLLM 回环）
pub fn validate_outbound_url(raw_url: &str) -> Result<(), String> {
    let trimmed = raw_url.trim();
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| format!("无效 URL: {trimmed}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => return Err(format!("不支持的协议 {other}，仅允许 http/https")),
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("URL 缺少主机名: {trimmed}"))?
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();

    if matches!(
        host.as_str(),
        "metadata.google.internal"
            | "metadata.goog"
            | "metadata"
            | "instance-data"
            | "metadata.azure.com"
            | "169.254.169.254"
            | "169.254.170.2"
            | "100.100.100.200"
    ) || host.ends_with(".metadata.google.internal")
    {
        return Err(format!("安全拦截：禁止访问云元数据地址 ({host})"));
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_blocked_metadata_ip(ip) {
            return Err(format!("安全拦截：禁止访问元数据或链路本地保留地址 ({ip})"));
        }
    }
    Ok(())
}

fn is_blocked_metadata_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_metadata_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_metadata_v4(mapped);
            }
            let segs = v6.segments();
            // 拦截 IPv4 兼容段 ::x.x.x.x
            if segs[0..6] == [0, 0, 0, 0, 0, 0] {
                let embedded = Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
                if is_blocked_metadata_v4(embedded) {
                    return true;
                }
            }
            // 拦截 NAT64 64:ff9b::/96 与 64:ff9b:1::/48，防止经 NAT64 转换绕过 IPv4 元数据封禁
            if (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0])
                || (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001)
            {
                return true;
            }
            // 仅拦截链路本地 fe80::/10 与 ULA 元数据段 fd00::/8（保留 ::1 回环）
            (segs[0] & 0xffc0) == 0xfe80 || (segs[0] & 0xff00) == 0xfd00
        }
    }
}

fn is_blocked_metadata_v4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    // 169.254.0.0/16 链路本地元数据 + 100.100.100.200 阿里云元数据
    (octets[0] == 169 && octets[1] == 254) || octets == [100, 100, 100, 200]
}

fn parse_dotenv_line(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let stripped = trimmed.strip_prefix("export ").unwrap_or(trimmed).trim();
    let (k, v) = stripped.split_once('=')?;
    let key = k.trim();
    if key.is_empty() {
        return None;
    }
    let mut val = v.trim().to_string();
    if val.len() >= 2
        && ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
    {
        val = val[1..val.len() - 1].to_string();
    }
    Some((key.to_string(), val))
}

fn is_valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 运行时解析 `ProviderRecord` 的真实 API Key（支持 `secret_ref` env 引用回退）
pub(crate) fn resolve_provider_api_key(
    provider: &ProviderRecord,
    openclaw_dir: &Path,
) -> Result<String, String> {
    if !provider.api_key.trim().is_empty() && provider.auth_mode != "secret_ref" {
        return Ok(provider.api_key.clone());
    }
    let Some(ref_val) = provider.api_key_ref.as_ref() else {
        return Ok(if provider.api_key.trim().is_empty() {
            String::new()
        } else {
            provider.api_key.clone()
        });
    };
    let source = ref_val
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let id = ref_val
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if source != "env" || !is_valid_env_key(id) {
        return Err(format!(
            "渠道「{}」使用了暂不支持直连解析的 SecretRef (source={source})",
            provider.name
        ));
    }

    // 1. openclaw.json -> env
    let oc_json_path = openclaw_dir.join("openclaw.json");
    if let Ok(raw) = std::fs::read_to_string(&oc_json_path) {
        if let Some(cfg) = crate::commands::config::parse_json_relaxed(&raw) {
            if let Some(val) = cfg.pointer(&format!("/env/{id}")) {
                if let Some(s) = val.as_str().filter(|s| !s.trim().is_empty()) {
                    return Ok(s.to_string());
                }
            }
        }
    }
    // 2. ~/.openclaw/.env
    let env_path = openclaw_dir.join(".env");
    if let Ok(raw) = std::fs::read_to_string(&env_path) {
        for line in raw.lines() {
            if let Some((k, v)) = parse_dotenv_line(line) {
                if k == id && !v.trim().is_empty() {
                    return Ok(v);
                }
            }
        }
    }
    // 3. 进程环境变量
    if let Ok(val) = std::env::var(id) {
        if !val.trim().is_empty() {
            return Ok(val);
        }
    }
    Err(format!(
        "渠道「{}」引用的环境变量 {id} 未在 openclaw.json env、.env 或进程环境中配置",
        provider.name
    ))
}

/// 将官网通道连接信息构造为标准 `ProviderRecord`（生产态仅读取原生 platform vault；仅测试隔离目录兼容测试夹具）
pub(crate) async fn resolve_official_provider(
    isolated_openclaw_dir: Option<&Path>,
) -> Result<ProviderRecord, String> {
    if let Some(dir) = isolated_openclaw_dir {
        // 测试/便携隔离目录：兼容既有单元测试夹具与 openclaw.json 官方通道条目
        let panel_path = dir.join("clawpanel.json");
        if let Ok(raw) = std::fs::read_to_string(&panel_path) {
            if let Some(doc) = crate::commands::config::parse_json_relaxed(&raw) {
                if let Some(rec) = official_provider_from_panel_doc(&doc) {
                    return Ok(rec);
                }
            }
        }
        let oc_path = dir.join("openclaw.json");
        if let Ok(raw) = std::fs::read_to_string(&oc_path) {
            if let Some(doc) = crate::commands::config::parse_json_relaxed(&raw) {
                if let Some(p) = doc.pointer("/models/providers/clawpanel-official") {
                    if let Some(rec) = official_provider_from_entry(p) {
                        return Ok(rec);
                    }
                }
            }
        }
        return Err("官网通道在当前测试目录中未配置".into());
    }

    let conn = crate::commands::platform::engine_connection("openclaw").await?;
    let base_url = conn["baseUrl"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("platform_gateway_unavailable")?
        .to_string();
    let api_key = conn["apiKey"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("platform_gateway_unavailable")?
        .to_string();
    let models = conn["models"].as_array().cloned().unwrap_or_default();
    let default_model = models
        .first()
        .and_then(|m| m.get("id").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    Ok(ProviderRecord {
        id: "clawpanel-official".into(),
        name: "ClawPanel 官方通道".into(),
        preset_key: "clawpanel-official".into(),
        protocol: "openai-completions".into(),
        base_url,
        auth_mode: "official_vault".into(),
        api_key,
        api_key_ref: None,
        provider_config: json!({}),
        models,
        default_model,
        priority: 0,
        enabled: true,
        credential_version: 0,
        cost_multiplier: 1.0,
        updated_at: String::new(),
    })
}

fn official_provider_from_panel_doc(doc: &Value) -> Option<ProviderRecord> {
    let sec = doc
        .get("officialChannel")
        .or_else(|| doc.get("official"))
        .or_else(|| doc.get("officialGateway"))
        .or_else(|| doc.get("platform"));
    let api_key = sec
        .and_then(|s| {
            s.get("apiKey")
                .or_else(|| s.get("token"))
                .or_else(|| s.get("accessToken"))
        })
        .or_else(|| doc.get("officialToken"))
        .or_else(|| doc.get("platformToken"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let base_url = sec
        .and_then(|s| {
            s.get("baseUrl")
                .or_else(|| s.get("gatewayUrl"))
                .or_else(|| s.get("endpoint"))
        })
        .or_else(|| doc.get("officialBaseUrl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://claw.qt.cool/v1")
        .to_string();
    let protocol = sec
        .and_then(|s| s.get("protocol"))
        .and_then(Value::as_str)
        .map(super::db::normalize_protocol)
        .unwrap_or_else(|| "openai-completions".into());
    let models_raw = sec
        .and_then(|s| s.get("models").or_else(|| s.get("eligible_model_ids")))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let models: Vec<Value> = models_raw
        .into_iter()
        .filter_map(|m| {
            if let Some(id) = m.as_str() {
                Some(json!({ "id": id }))
            } else if m.get("id").and_then(Value::as_str).is_some() {
                Some(m)
            } else {
                None
            }
        })
        .collect();
    let default_model = sec
        .and_then(|s| s.get("defaultModel"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            models
                .first()
                .and_then(|m| m.get("id").and_then(Value::as_str))
                .map(str::to_string)
        })
        .unwrap_or_default();
    Some(ProviderRecord {
        id: "clawpanel-official".into(),
        name: "ClawPanel 官方通道".into(),
        preset_key: "clawpanel-official".into(),
        protocol,
        base_url,
        auth_mode: "official_vault".into(),
        api_key: api_key.to_string(),
        api_key_ref: None,
        provider_config: json!({}),
        models,
        default_model,
        priority: 0,
        enabled: true,
        credential_version: 0,
        cost_multiplier: 1.0,
        updated_at: String::new(),
    })
}

fn official_provider_from_entry(entry: &Value) -> Option<ProviderRecord> {
    let base_url = entry
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("http://127.0.0.1:1/"))?;
    let api_key = entry
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let models = entry
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let default_model = models
        .first()
        .and_then(|m| m.get("id").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    Some(ProviderRecord {
        id: "clawpanel-official".into(),
        name: "ClawPanel 官方通道".into(),
        preset_key: "clawpanel-official".into(),
        protocol: entry
            .get("api")
            .and_then(Value::as_str)
            .map(super::db::normalize_protocol)
            .unwrap_or_else(|| "openai-completions".into()),
        base_url: base_url.to_string(),
        auth_mode: "official_vault".into(),
        api_key: api_key.to_string(),
        api_key_ref: None,
        provider_config: json!({}),
        models,
        default_model,
        priority: 0,
        enabled: true,
        credential_version: 0,
        cost_multiplier: 1.0,
        updated_at: String::new(),
    })
}

fn resolve_credentials(
    conn: &Connection,
    req: &Value,
) -> Result<(String, String, String, Option<ProviderRecord>), String> {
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
        if let Some(ref p) = saved {
            resolve_provider_api_key(p, &crate::commands::openclaw_dir())?
        } else {
            String::new()
        }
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
    validate_outbound_url(&base_url)?;
    Ok((
        base_url.trim_end_matches('/').to_string(),
        api_key,
        protocol,
        saved,
    ))
}

fn build_models_probe_request(
    client: &reqwest::Client,
    base: &str,
    protocol: &str,
    api_key: &str,
) -> (String, reqwest::RequestBuilder) {
    match protocol {
        "google-generative-ai" => {
            let u = if api_key.is_empty() {
                format!("{base}/models")
            } else {
                format!("{base}/models?key={}", urlencoding::encode(api_key))
            };
            (u.clone(), client.get(&u))
        }
        "anthropic-messages" => {
            let u = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            let mut b = client.get(&u).header("anthropic-version", "2023-06-01");
            if !api_key.is_empty() {
                b = b.header("x-api-key", api_key);
            }
            (u, b)
        }
        "azure-openai-responses" => {
            let u = format!("{base}/models");
            let mut b = client.get(&u);
            if !api_key.is_empty() {
                b = b.header("api-key", api_key);
            }
            (u, b)
        }
        _ => {
            let u = format!("{base}/models");
            let mut b = client.get(&u);
            if !api_key.is_empty() {
                b = b.bearer_auth(api_key);
            }
            (u, b)
        }
    }
}

fn extract_model_entry(item: &Value) -> Option<(String, Value)> {
    let raw_id = item
        .get("id")
        .and_then(Value::as_str)
        .or_else(|| item.get("name").and_then(Value::as_str))
        .or_else(|| item.as_str())
        .unwrap_or("")
        .trim();
    if raw_id.is_empty() {
        return None;
    }
    let cleaned = raw_id.strip_prefix("models/").unwrap_or(raw_id).to_string();
    if cleaned.is_empty() {
        return None;
    }
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), Value::String(cleaned.clone()));

    if let Some(name) = item
        .get("displayName")
        .or_else(|| item.get("display_name"))
        .or_else(|| item.get("name"))
        .and_then(Value::as_str)
        .map(|s| s.trim().strip_prefix("models/").unwrap_or(s.trim()))
        .filter(|s| !s.is_empty() && *s != cleaned)
    {
        obj.insert("name".into(), Value::String(name.to_string()));
    }
    if let Some(cw) = item
        .get("contextWindow")
        .or_else(|| item.get("context_window"))
        .or_else(|| item.get("context_length"))
        .or_else(|| item.get("inputTokenLimit"))
        .or_else(|| item.get("input_token_limit"))
        .or_else(|| item.pointer("/top_provider/context_length"))
        .and_then(Value::as_u64)
        .filter(|v| *v > 0)
    {
        obj.insert("contextWindow".into(), Value::Number(cw.into()));
    }
    if let Some(mt) = item
        .get("maxTokens")
        .or_else(|| item.get("max_tokens"))
        .or_else(|| item.get("max_output_tokens"))
        .or_else(|| item.get("outputTokenLimit"))
        .or_else(|| item.get("output_token_limit"))
        .or_else(|| item.pointer("/top_provider/max_completion_tokens"))
        .and_then(Value::as_u64)
        .filter(|v| *v > 0)
    {
        obj.insert("maxTokens".into(), Value::Number(mt.into()));
    }
    if let Some(r) = item
        .get("reasoning")
        .or_else(|| item.get("thinking"))
        .or_else(|| item.pointer("/capabilities/reasoning"))
        .and_then(Value::as_bool)
    {
        obj.insert("reasoning".into(), Value::Bool(r));
    }
    Some((cleaned, Value::Object(obj)))
}

/// 一键从上游拉取可用模型列表（保留上下文窗口 / 最大输出 / 推理元数据）
pub async fn fetch_provider_models(req: &Value) -> Result<Value, String> {
    let (base_url, api_key, protocol, client) = {
        let conn = super::db::open_default_db()?;
        let (b, k, p, _) = resolve_credentials(&conn, req)?;
        let c = get_cached_http_client(&conn, Some(20))?;
        (b, k, p, c)
    };

    let (url, builder) = build_models_probe_request(&client, &base_url, &protocol, &api_key);
    let started = Instant::now();
    let built = builder
        .header("accept", "application/json")
        .build()
        .map_err(|e| format!("构造上游模型请求失败 ({url}): {e}"))?;
    let mut req_headers: Vec<(String, String)> = Vec::new();
    for (k, v) in built.headers() {
        if let Ok(vs) = v.to_str() {
            req_headers.push((k.as_str().to_string(), vs.to_string()));
        }
    }
    let resp = send_with_safe_redirects(
        &client,
        built.method().clone(),
        built.url().as_str(),
        &req_headers,
        None,
        None,
        None,
    )
    .await
    .map_err(|e| format!("拉取上游模型失败 ({url}): {e}"))?;
    let status = resp.status().as_u16();
    let latency_ms = started.elapsed().as_millis() as u64;
    let body_text = read_response_text_bounded(resp, MAX_API_RESPONSE_BYTES)
        .await
        .unwrap_or_default();
    if status >= 400 {
        let preview: String = body_text.chars().take(240).collect();
        return Err(format!("上游返回 HTTP {status}: {preview}"));
    }

    let doc: Value =
        serde_json::from_str(&body_text).map_err(|e| format!("解析模型列表 JSON 失败: {e}"))?;
    let mut map: BTreeMap<String, Value> = BTreeMap::new();
    let arr = doc
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| doc.get("models").and_then(Value::as_array));
    if let Some(items) = arr {
        for item in items {
            if let Some((id, entry)) = extract_model_entry(item) {
                map.entry(id).or_insert(entry);
            }
        }
    }

    let models: Vec<Value> = map.into_values().collect();
    Ok(json!({
        "ok": true,
        "endpoint": url,
        "status": status,
        "latencyMs": latency_ms,
        "count": models.len(),
        "models": models,
    }))
}

/// 单渠道多端点并行延迟测速优选（先去尾斜杠再去重，且仅 2xx/3xx 可成为 `fastestUrl`）
pub async fn test_provider_endpoints(req: &Value) -> Result<Value, String> {
    let (primary_url, api_key, protocol, client) = {
        let conn = super::db::open_default_db()?;
        let (b, k, p, _) = resolve_credentials(&conn, req)?;
        let c = get_cached_http_client(&conn, Some(12))?;
        (b, k, p, c)
    };

    let mut urls: Vec<(String, String)> = Vec::new();
    if let Some(list) = req.get("endpoints").and_then(Value::as_array) {
        for (i, item) in list.iter().enumerate() {
            let (raw_u, label) = if let Some(s) = item.as_str() {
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
            let normalized = raw_u.trim_end_matches('/').to_string();
            if normalized.is_empty() {
                continue;
            }
            validate_outbound_url(&normalized)?;
            if !urls.iter().any(|(ex, _)| ex == &normalized) {
                urls.push((
                    normalized,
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
            let (_, b) = build_models_probe_request(&client, &base, &protocol, &api_key);
            let started = Instant::now();
            match b.header("accept", "application/json").send().await {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let latency = started.elapsed().as_millis() as u64;
                    let ok = (200..400).contains(&status);
                    json!({
                        "url": base,
                        "label": label,
                        "ok": ok,
                        "reachable": status > 0 && status < 500,
                        "status": status,
                        "latencyMs": latency,
                        "error": if ok { "".to_string() } else { format!("HTTP {status}") },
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
    // 严禁把 401/403/404/5xx 选为 fastestUrl
    let fastest_url = results
        .first()
        .filter(|r| r["ok"].as_bool().unwrap_or(false))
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

/// 安全声明式余额 / 额度查询（内置常见厂商/中转模板 + 自定义 JSON 路径 + 原子写回不覆盖并发编辑）
pub async fn query_provider_balance(req: &Value) -> Result<Value, String> {
    let (base_url, api_key, saved_opt, client) = {
        let conn = super::db::open_default_db()?;
        let (b, k, _, s) = resolve_credentials(&conn, req)?;
        let c = get_cached_http_client(&conn, Some(15))?;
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
    validate_outbound_url(&primary_url)?;

    let auth_mode = cfg_override
        .get("authMode")
        .and_then(Value::as_str)
        .or_else(|| tpl.get("authMode").and_then(Value::as_str))
        .unwrap_or("bearer");

    let extra_headers = cfg_override.get("headers").and_then(Value::as_object);
    let build_auth_headers = || -> Vec<(String, String)> {
        let mut hdrs = vec![("accept".to_string(), "application/json".to_string())];
        if auth_mode == "x-api-key" {
            if !api_key.is_empty() {
                hdrs.push(("x-api-key".to_string(), api_key.clone()));
            }
        } else if !api_key.is_empty() {
            hdrs.push(("authorization".to_string(), format!("Bearer {api_key}")));
        }
        if let Some(extra) = extra_headers {
            for (k, v) in extra {
                if let Some(s) = v.as_str() {
                    hdrs.push((k.clone(), s.to_string()));
                }
            }
        }
        hdrs
    };

    let req_hdrs = build_auth_headers();
    let resp = send_with_safe_redirects(
        &client,
        reqwest::Method::GET,
        &primary_url,
        &req_hdrs,
        None,
        None,
        None,
    )
    .await
    .map_err(|e| format!("余额请求失败: {e}"))?;
    let status = resp.status().as_u16();
    let text = read_response_text_bounded(resp, MAX_API_RESPONSE_BYTES)
        .await
        .unwrap_or_default();
    if status >= 400 {
        let snippet: String = text.chars().take(180).collect();
        return Err(format!("余额接口返回 HTTP {status}: {snippet}"));
    }
    let doc: Value =
        serde_json::from_str(&text).map_err(|e| format!("余额接口返回非 JSON: {e}"))?;

    let used_path = cfg_override
        .get("usedPath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| tpl.get("usedPath").and_then(Value::as_str))
        .unwrap_or("");

    let mut secondary_doc: Option<Value> = None;
    if let Some(sec_tpl) = tpl
        .get("secondaryUrlTemplate")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let sec_url = sec_tpl
            .replace("{{origin}}", &origin)
            .replace("{{baseUrl}}", &base_url);
        if validate_outbound_url(&sec_url).is_ok() {
            if let Ok(sr) = send_with_safe_redirects(
                &client,
                reqwest::Method::GET,
                &sec_url,
                &req_hdrs,
                None,
                None,
                None,
            )
            .await
            {
                if sr.status().is_success() {
                    if let Ok(st) = read_response_text_bounded(sr, MAX_API_RESPONSE_BYTES).await {
                        secondary_doc = serde_json::from_str(&st).ok();
                    }
                }
            }
            // 部分网关要求 /dashboard/billing/usage 必须携带 start_date/end_date 查询参数
            let has_used = secondary_doc
                .as_ref()
                .and_then(|sd| value_as_f64(extract_json_path(sd, used_path)))
                .is_some();
            if !has_used && sec_url.contains("/dashboard/billing/usage") && !sec_url.contains('?') {
                let today = chrono::Utc::now().date_naive();
                let start = today - chrono::Duration::days(90);
                let end = today + chrono::Duration::days(1);
                let dated_url = format!("{sec_url}?start_date={start}&end_date={end}");
                if let Ok(sr) = send_with_safe_redirects(
                    &client,
                    reqwest::Method::GET,
                    &dated_url,
                    &req_hdrs,
                    None,
                    None,
                    None,
                )
                .await
                {
                    if sr.status().is_success() {
                        if let Ok(st) = read_response_text_bounded(sr, MAX_API_RESPONSE_BYTES).await
                        {
                            secondary_doc = serde_json::from_str(&st).ok();
                        }
                    }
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
    let used_scale = cfg_override
        .get("usedScale")
        .and_then(Value::as_f64)
        .or_else(|| tpl.get("usedScale").and_then(Value::as_f64))
        .unwrap_or(1.0);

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

    let sanitize_currency = |raw: &str| -> Option<String> {
        let trimmed = raw.trim();
        let valid = !trimmed.is_empty()
            && trimmed.chars().count() <= 16
            && trimmed.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(
                        c,
                        '$' | '¥' | '€' | '£' | '₩' | '₹' | '฿' | '₿' | '.' | '_' | '-'
                    )
            });
        valid.then(|| trimmed.to_string())
    };
    let currency = cfg_override
        .get("currencyPath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .and_then(|cp| extract_json_path(&doc, cp))
        .and_then(Value::as_str)
        .and_then(sanitize_currency)
        .or_else(|| {
            tpl.get("currencyPath")
                .and_then(Value::as_str)
                .and_then(|cp| extract_json_path(&doc, cp))
                .and_then(Value::as_str)
                .and_then(sanitize_currency)
        })
        .or_else(|| {
            cfg_override
                .get("currency")
                .and_then(Value::as_str)
                .and_then(sanitize_currency)
        })
        .or_else(|| {
            tpl.get("currency")
                .and_then(Value::as_str)
                .and_then(sanitize_currency)
        })
        .unwrap_or_else(|| "USD".to_string());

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

    if let Some(ref prov) = saved_opt {
        if let Ok(conn) = super::db::open_default_db() {
            let _ = update_provider_balance_only_conn(&conn, &prov.id, &snapshot);
        }
    }

    Ok(snapshot)
}

#[derive(Debug, Clone)]
pub struct NormalizedBaseUrl {
    pub original_url: String,
    pub trimmed: String,
    pub stripped: String,
    pub base_root: String,
    pub v1_base: String,
    pub gemini_base: String,
    pub had_suffix: bool,
    pub had_v1: bool,
    pub had_v1_beta: bool,
    pub endpoint_hint: String,
}

const PROTOCOL_URL_SUFFIXES: &[(&str, &str, bool, bool)] = &[
    ("/v1beta/models", "google-generative-ai", false, true),
    ("/v1/chat/completions", "openai-completions", true, false),
    ("/v1/responses", "openai-responses", true, false),
    ("/v1/messages", "anthropic-messages", true, false),
    ("/v1/models", "", true, false),
    ("/chat/completions", "openai-completions", false, false),
    ("/responses", "openai-responses", false, false),
    ("/messages", "anthropic-messages", false, false),
    ("/models", "", false, false),
];

/// 规范化用户粘贴的接口地址，剥离尾部常见端点路径并推导各协议探测基址
pub fn normalize_provider_base_url(raw_url: &str) -> Result<NormalizedBaseUrl, String> {
    let original_url = raw_url.trim().to_string();
    if original_url.is_empty() {
        return Err("请先填写 Base URL".into());
    }
    validate_outbound_url(&original_url)?;
    let trimmed = original_url.trim_end_matches('/').to_string();
    let lower = trimmed.to_ascii_lowercase();

    let mut stripped = trimmed.clone();
    let mut had_suffix = false;
    let mut endpoint_hint = String::new();
    let mut had_v1 = false;
    let mut had_v1_beta = false;

    if let Some(pos) = lower.find("/v1beta/models/") {
        let rest = &lower[pos + "/v1beta/models/".len()..];
        if !rest.contains('/')
            && (rest.ends_with(":generatecontent") || rest.ends_with(":streamgeneratecontent"))
        {
            stripped = trimmed[..pos].trim_end_matches('/').to_string();
            had_suffix = true;
            endpoint_hint = "google-generative-ai".into();
            had_v1_beta = true;
        }
    }

    if !had_suffix {
        for (suffix, hint, v1, v1_beta) in PROTOCOL_URL_SUFFIXES {
            if lower.ends_with(suffix) {
                stripped = trimmed[..trimmed.len() - suffix.len()]
                    .trim_end_matches('/')
                    .to_string();
                had_suffix = true;
                endpoint_hint = (*hint).to_string();
                had_v1 = *v1;
                had_v1_beta = *v1_beta;
                break;
            }
        }
    }

    let lower_stripped = stripped.to_ascii_lowercase();
    let base_root = if lower_stripped.ends_with("/v1beta") {
        had_v1_beta = true;
        stripped[..stripped.len() - "/v1beta".len()].to_string()
    } else if lower_stripped.ends_with("/v1") {
        had_v1 = true;
        stripped[..stripped.len() - "/v1".len()].to_string()
    } else {
        stripped.clone()
    };

    let v1_base = if lower_stripped.ends_with("/v1") {
        stripped.clone()
    } else {
        format!("{base_root}/v1")
    };
    let gemini_base = if lower_stripped.ends_with("/v1beta") {
        stripped.clone()
    } else {
        format!("{base_root}/v1beta")
    };

    Ok(NormalizedBaseUrl {
        original_url,
        trimmed,
        stripped,
        base_root,
        v1_base,
        gemini_base,
        had_suffix,
        had_v1,
        had_v1_beta,
        endpoint_hint,
    })
}

fn classify_http_probe(status: u16, text: &str) -> (bool, i32) {
    if (200..300).contains(&status) {
        return (true, 100);
    }
    let lower = text.to_ascii_lowercase();
    if status == 400 || status == 422 {
        let looks_like_not_found = lower.contains("invalid url")
            || lower.contains("unknown endpoint")
            || lower.contains("cannot post");
        if !looks_like_not_found {
            return (false, 40);
        }
    }
    if status == 401 || status == 403 {
        return (false, 30);
    }
    (false, 0)
}

fn url_domain_hint(url: &str) -> &'static str {
    let lower = url.to_ascii_lowercase();
    if lower.contains("anthropic") || lower.contains("claude") {
        return "anthropic-messages";
    }
    if lower.contains("generativelanguage.googleapis.com") || lower.contains("gemini") {
        return "google-generative-ai";
    }
    if lower.contains("api.openai.com") {
        return "openai-completions";
    }
    ""
}

fn build_probe_detail(method: &str, url: &str, status: u16, text: &str, extra: &str) -> String {
    let pathname = reqwest::Url::parse(url)
        .map(|u| u.path().to_string())
        .unwrap_or_else(|_| url.to_string());
    if (200..300).contains(&status) {
        if extra.is_empty() {
            format!("{method} {pathname} -> HTTP {status}")
        } else {
            format!("{method} {pathname} -> HTTP {status} ({extra})")
        }
    } else {
        let snippet: String = text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(80)
            .collect();
        if snippet.is_empty() {
            format!("{method} {pathname} -> HTTP {status}")
        } else {
            format!("{method} {pathname} -> HTTP {status}: {snippet}")
        }
    }
}

struct ProtoProbeCandidate {
    protocol: &'static str,
    ok: bool,
    status_code: u16,
    latency_ms: u64,
    detail: String,
    score: i32,
    claude_only: bool,
    used_root_no_v1: bool,
}

/// 自动探测上游 API 协议与规范化 Base URL（支持隔离测试目录）
pub async fn detect_provider_protocol_in(
    isolated_openclaw_dir: Option<&Path>,
    req: &Value,
) -> Result<Value, String> {
    let real_dir = isolated_openclaw_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(crate::commands::openclaw_dir);
    let provider_id = req
        .get("providerId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let saved = if !provider_id.is_empty() && provider_id != "clawpanel-official" {
        let conn = super::db::open_db_at(&real_dir)?;
        get_provider_private_conn(&conn, provider_id)?
    } else {
        None
    };
    let official = if provider_id == "clawpanel-official" {
        Some(resolve_official_provider(isolated_openclaw_dir).await?)
    } else {
        None
    };
    let ref_provider = saved.as_ref().or(official.as_ref());

    let raw_base = req
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| ref_provider.map(|p| p.base_url.clone()))
        .unwrap_or_default();
    let norm = normalize_provider_base_url(&raw_base)?;

    let raw_key = req
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let api_key = if !raw_key.is_empty() && !super::db::is_keep_sentinel(raw_key) {
        raw_key.to_string()
    } else if let Some(p) = ref_provider {
        resolve_provider_api_key(p, &real_dir)?
    } else {
        String::new()
    };

    let client = {
        let conn = super::db::open_db_at(&real_dir)?;
        get_cached_http_client(&conn, Some(6))?
    };

    let fut_openai = {
        let client = client.clone();
        let api_key = api_key.clone();
        let norm = norm.clone();
        async move {
            let started = Instant::now();
            let models_url = format!("{}/models", norm.v1_base);
            let mut b = client.get(&models_url).header("accept", "application/json");
            if !api_key.is_empty() {
                b = b.bearer_auth(&api_key);
            }
            match b.send().await {
                Ok(resp) => {
                    let st = resp.status().as_u16();
                    let text = read_response_text_bounded(resp, MAX_PROBE_RESPONSE_BYTES)
                        .await
                        .unwrap_or_default();
                    let (ok, tier) = classify_http_probe(st, &text);
                    if ok {
                        let mut model_count = 0usize;
                        let mut claude_only = false;
                        if let Ok(doc) = serde_json::from_str::<Value>(&text) {
                            if let Some(arr) = doc
                                .get("data")
                                .and_then(Value::as_array)
                                .or_else(|| doc.get("models").and_then(Value::as_array))
                            {
                                model_count = arr.len();
                                if !arr.is_empty() {
                                    claude_only = arr.iter().all(|m| {
                                        m.get("id")
                                            .or_else(|| m.get("name"))
                                            .and_then(Value::as_str)
                                            .or_else(|| m.as_str())
                                            .unwrap_or("")
                                            .to_ascii_lowercase()
                                            .contains("claude")
                                    });
                                }
                            }
                        }
                        let extra = if model_count > 0 {
                            format!("{model_count} 个模型")
                        } else {
                            String::new()
                        };
                        return ProtoProbeCandidate {
                            protocol: "openai-completions",
                            ok: true,
                            status_code: st,
                            latency_ms: started.elapsed().as_millis() as u64,
                            detail: build_probe_detail("GET", &models_url, st, &text, &extra),
                            score: tier,
                            claude_only,
                            used_root_no_v1: false,
                        };
                    }
                    if st == 404 || st == 405 || st == 501 {
                        let body = json!({
                            "model": "gpt-4o-mini",
                            "max_tokens": 1,
                            "stream": false,
                            "messages": [{ "role": "user", "content": "hi" }],
                        });
                        let v1_chat_url = format!("{}/chat/completions", norm.v1_base);
                        let mut cb = client
                            .post(&v1_chat_url)
                            .header("accept", "application/json")
                            .json(&body);
                        if !api_key.is_empty() {
                            cb = cb.bearer_auth(&api_key);
                        }
                        if let Ok(r2) = cb.send().await {
                            let st2 = r2.status().as_u16();
                            let t2 = read_response_text_bounded(r2, MAX_PROBE_RESPONSE_BYTES)
                                .await
                                .unwrap_or_default();
                            let (ok2, tier2) = classify_http_probe(st2, &t2);
                            if tier2 > 0 || norm.v1_base == norm.base_root {
                                return ProtoProbeCandidate {
                                    protocol: "openai-completions",
                                    ok: ok2,
                                    status_code: st2,
                                    latency_ms: started.elapsed().as_millis() as u64,
                                    detail: build_probe_detail("POST", &v1_chat_url, st2, &t2, ""),
                                    score: tier2,
                                    claude_only: false,
                                    used_root_no_v1: false,
                                };
                            }
                            let root_chat_url = format!("{}/chat/completions", norm.base_root);
                            let mut cb3 = client
                                .post(&root_chat_url)
                                .header("accept", "application/json")
                                .json(&body);
                            if !api_key.is_empty() {
                                cb3 = cb3.bearer_auth(&api_key);
                            }
                            if let Ok(r3) = cb3.send().await {
                                let st3 = r3.status().as_u16();
                                let t3 = read_response_text_bounded(r3, MAX_PROBE_RESPONSE_BYTES)
                                    .await
                                    .unwrap_or_default();
                                let (ok3, tier3) = classify_http_probe(st3, &t3);
                                return ProtoProbeCandidate {
                                    protocol: "openai-completions",
                                    ok: ok3,
                                    status_code: st3,
                                    latency_ms: started.elapsed().as_millis() as u64,
                                    detail: build_probe_detail(
                                        "POST",
                                        &root_chat_url,
                                        st3,
                                        &t3,
                                        "",
                                    ),
                                    score: tier3,
                                    claude_only: false,
                                    used_root_no_v1: tier3 > 0,
                                };
                            }
                        }
                    }
                    ProtoProbeCandidate {
                        protocol: "openai-completions",
                        ok: false,
                        status_code: st,
                        latency_ms: started.elapsed().as_millis() as u64,
                        detail: build_probe_detail("GET", &models_url, st, &text, ""),
                        score: tier,
                        claude_only: false,
                        used_root_no_v1: false,
                    }
                }
                Err(e) => ProtoProbeCandidate {
                    protocol: "openai-completions",
                    ok: false,
                    status_code: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    detail: if e.is_timeout() {
                        "连接超时".into()
                    } else {
                        e.to_string().chars().take(140).collect()
                    },
                    score: 0,
                    claude_only: false,
                    used_root_no_v1: false,
                },
            }
        }
    };

    let fut_responses = {
        let client = client.clone();
        let api_key = api_key.clone();
        let norm = norm.clone();
        async move {
            let started = Instant::now();
            let url = format!("{}/responses", norm.v1_base);
            let body = json!({
                "model": "gpt-5",
                "input": "hi",
                "max_output_tokens": 16,
                "stream": false,
            });
            let mut b = client
                .post(&url)
                .header("accept", "application/json")
                .json(&body);
            if !api_key.is_empty() {
                b = b.bearer_auth(&api_key);
            }
            match b.send().await {
                Ok(resp) => {
                    let st = resp.status().as_u16();
                    let text = read_response_text_bounded(resp, MAX_PROBE_RESPONSE_BYTES)
                        .await
                        .unwrap_or_default();
                    let (ok, tier) = classify_http_probe(st, &text);
                    if tier == 0
                        && (st == 404 || st == 405)
                        && !norm.had_v1
                        && norm.base_root != norm.v1_base
                    {
                        let root_url = format!("{}/responses", norm.base_root);
                        let mut rb = client
                            .post(&root_url)
                            .header("accept", "application/json")
                            .json(&body);
                        if !api_key.is_empty() {
                            rb = rb.bearer_auth(&api_key);
                        }
                        if let Ok(r2) = rb.send().await {
                            let st2 = r2.status().as_u16();
                            let t2 = read_response_text_bounded(r2, MAX_PROBE_RESPONSE_BYTES)
                                .await
                                .unwrap_or_default();
                            let (ok2, tier2) = classify_http_probe(st2, &t2);
                            return ProtoProbeCandidate {
                                protocol: "openai-responses",
                                ok: ok2,
                                status_code: st2,
                                latency_ms: started.elapsed().as_millis() as u64,
                                detail: build_probe_detail("POST", &root_url, st2, &t2, ""),
                                score: tier2,
                                claude_only: false,
                                used_root_no_v1: tier2 > 0,
                            };
                        }
                    }
                    ProtoProbeCandidate {
                        protocol: "openai-responses",
                        ok,
                        status_code: st,
                        latency_ms: started.elapsed().as_millis() as u64,
                        detail: build_probe_detail("POST", &url, st, &text, ""),
                        score: tier,
                        claude_only: false,
                        used_root_no_v1: false,
                    }
                }
                Err(e) => ProtoProbeCandidate {
                    protocol: "openai-responses",
                    ok: false,
                    status_code: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    detail: if e.is_timeout() {
                        "连接超时".into()
                    } else {
                        e.to_string().chars().take(140).collect()
                    },
                    score: 0,
                    claude_only: false,
                    used_root_no_v1: false,
                },
            }
        }
    };

    let fut_anthropic = {
        let client = client.clone();
        let api_key = api_key.clone();
        let norm = norm.clone();
        async move {
            let started = Instant::now();
            let models_url = format!("{}/models", norm.v1_base);
            let mut b = client
                .get(&models_url)
                .header("accept", "application/json")
                .header("anthropic-version", "2023-06-01");
            if !api_key.is_empty() {
                b = b.header("x-api-key", &api_key);
            }
            match b.send().await {
                Ok(resp) => {
                    let st = resp.status().as_u16();
                    let text = read_response_text_bounded(resp, MAX_PROBE_RESPONSE_BYTES)
                        .await
                        .unwrap_or_default();
                    let (ok, tier) = classify_http_probe(st, &text);
                    if ok {
                        let mut model_count = 0usize;
                        let mut has_claude = false;
                        if let Ok(doc) = serde_json::from_str::<Value>(&text) {
                            if let Some(arr) = doc.get("data").and_then(Value::as_array) {
                                model_count = arr.len();
                                has_claude = arr.iter().any(|m| {
                                    m.get("id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_ascii_lowercase()
                                        .contains("claude")
                                });
                            }
                        }
                        let extra = if model_count > 0 {
                            format!("{model_count} 个模型")
                        } else {
                            String::new()
                        };
                        return ProtoProbeCandidate {
                            protocol: "anthropic-messages",
                            ok: true,
                            status_code: st,
                            latency_ms: started.elapsed().as_millis() as u64,
                            detail: build_probe_detail("GET", &models_url, st, &text, &extra),
                            score: tier + if has_claude { 6 } else { 0 },
                            claude_only: has_claude,
                            used_root_no_v1: false,
                        };
                    }
                    if st == 404 || st == 405 || st == 501 {
                        let msg_url = format!("{}/messages", norm.v1_base);
                        let body = json!({
                            "model": "claude-3-5-sonnet-20241022",
                            "max_tokens": 1,
                            "stream": false,
                            "messages": [{ "role": "user", "content": "hi" }],
                        });
                        let mut mb = client
                            .post(&msg_url)
                            .header("accept", "application/json")
                            .header("anthropic-version", "2023-06-01")
                            .json(&body);
                        if !api_key.is_empty() {
                            mb = mb.header("x-api-key", &api_key);
                        }
                        if let Ok(r2) = mb.send().await {
                            let st2 = r2.status().as_u16();
                            let t2 = read_response_text_bounded(r2, MAX_PROBE_RESPONSE_BYTES)
                                .await
                                .unwrap_or_default();
                            let (ok2, tier2) = classify_http_probe(st2, &t2);
                            return ProtoProbeCandidate {
                                protocol: "anthropic-messages",
                                ok: ok2,
                                status_code: st2,
                                latency_ms: started.elapsed().as_millis() as u64,
                                detail: build_probe_detail("POST", &msg_url, st2, &t2, ""),
                                score: tier2,
                                claude_only: false,
                                used_root_no_v1: false,
                            };
                        }
                    }
                    ProtoProbeCandidate {
                        protocol: "anthropic-messages",
                        ok: false,
                        status_code: st,
                        latency_ms: started.elapsed().as_millis() as u64,
                        detail: build_probe_detail("GET", &models_url, st, &text, ""),
                        score: tier,
                        claude_only: false,
                        used_root_no_v1: false,
                    }
                }
                Err(e) => ProtoProbeCandidate {
                    protocol: "anthropic-messages",
                    ok: false,
                    status_code: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    detail: if e.is_timeout() {
                        "连接超时".into()
                    } else {
                        e.to_string().chars().take(140).collect()
                    },
                    score: 0,
                    claude_only: false,
                    used_root_no_v1: false,
                },
            }
        }
    };

    let fut_gemini = {
        let client = client.clone();
        let api_key = api_key.clone();
        let norm = norm.clone();
        async move {
            let started = Instant::now();
            let display_url = format!("{}/models", norm.gemini_base);
            let url = if api_key.is_empty() {
                display_url.clone()
            } else {
                format!("{display_url}?key={}", urlencoding::encode(&api_key))
            };
            match client
                .get(&url)
                .header("accept", "application/json")
                .send()
                .await
            {
                Ok(resp) => {
                    let st = resp.status().as_u16();
                    let text = read_response_text_bounded(resp, MAX_PROBE_RESPONSE_BYTES)
                        .await
                        .unwrap_or_default();
                    let (ok, tier) = classify_http_probe(st, &text);
                    let mut model_count = 0usize;
                    if ok {
                        if let Ok(doc) = serde_json::from_str::<Value>(&text) {
                            if let Some(arr) = doc.get("models").and_then(Value::as_array) {
                                model_count = arr.len();
                            }
                        }
                    }
                    let extra = if model_count > 0 {
                        format!("{model_count} 个模型")
                    } else {
                        String::new()
                    };
                    ProtoProbeCandidate {
                        protocol: "google-generative-ai",
                        ok,
                        status_code: st,
                        latency_ms: started.elapsed().as_millis() as u64,
                        detail: build_probe_detail("GET", &display_url, st, &text, &extra),
                        score: tier + if model_count > 0 { 5 } else { 0 },
                        claude_only: false,
                        used_root_no_v1: false,
                    }
                }
                Err(e) => ProtoProbeCandidate {
                    protocol: "google-generative-ai",
                    ok: false,
                    status_code: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    detail: if e.is_timeout() {
                        "连接超时".into()
                    } else {
                        e.to_string().chars().take(140).collect()
                    },
                    score: 0,
                    claude_only: false,
                    used_root_no_v1: false,
                },
            }
        }
    };

    let (c1, c2, c3, c4) = tokio::join!(fut_openai, fut_responses, fut_anthropic, fut_gemini);
    let raw_candidates = [c1, c2, c3, c4];
    let domain_hint = url_domain_hint(&norm.original_url);

    let mut best_idx = 0usize;
    let mut best_score = -1i32;
    for (idx, c) in raw_candidates.iter().enumerate() {
        let mut s = c.score;
        if !norm.endpoint_hint.is_empty() && c.protocol == norm.endpoint_hint {
            s += 15;
        } else if !domain_hint.is_empty() && c.protocol == domain_hint {
            s += 10;
        }
        if c.protocol == "openai-completions" && s > 0 && !c.claude_only {
            s += 4;
        }
        if s > best_score {
            best_score = s;
            best_idx = idx;
        }
    }

    let best = &raw_candidates[best_idx];
    let recommended_protocol = if best_score > 0 {
        best.protocol
    } else if !norm.endpoint_hint.is_empty() {
        norm.endpoint_hint.as_str()
    } else if !domain_hint.is_empty() {
        domain_hint
    } else {
        "openai-completions"
    };

    let normalized_url = if norm.had_suffix {
        if recommended_protocol == "anthropic-messages" {
            norm.base_root.clone()
        } else if recommended_protocol == "google-generative-ai" {
            norm.gemini_base.clone()
        } else {
            let winner = raw_candidates
                .iter()
                .find(|c| c.protocol == recommended_protocol);
            if winner.is_some_and(|w| w.used_root_no_v1)
                || (!norm.had_v1 && norm.stripped == norm.base_root)
            {
                norm.base_root.clone()
            } else if norm.had_v1 || norm.v1_base != norm.base_root {
                norm.v1_base.clone()
            } else {
                norm.base_root.clone()
            }
        }
    } else if recommended_protocol == "google-generative-ai"
        && !norm.had_v1_beta
        && best.score >= 100
    {
        norm.gemini_base.clone()
    } else {
        norm.trimmed.clone()
    };

    let candidates: Vec<Value> = raw_candidates
        .iter()
        .map(|c| {
            json!({
                "protocol": c.protocol,
                "ok": c.ok,
                "statusCode": c.status_code,
                "latencyMs": c.latency_ms,
                "detail": c.detail,
            })
        })
        .collect();

    Ok(json!({
        "ok": true,
        "originalUrl": norm.original_url,
        "normalizedUrl": normalized_url,
        "wasNormalized": normalized_url != norm.original_url,
        "recommendedProtocol": recommended_protocol,
        "candidates": candidates,
    }))
}

pub async fn detect_provider_protocol(req: &Value) -> Result<Value, String> {
    detect_provider_protocol_in(None, req).await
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
        assert_eq!(templates.len(), 6);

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

    #[test]
    fn ssrf_guard_blocks_cloud_metadata_but_allows_loopback() {
        assert!(validate_outbound_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_outbound_url("http://metadata.google.internal/computeMetadata").is_err());
        assert!(validate_outbound_url("http://[fd00:ec2::254]/latest").is_err());
        assert!(validate_outbound_url("http://[fe80::1]/").is_err());
        assert!(validate_outbound_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(validate_outbound_url("http://localhost:8000/v1").is_ok());
        assert!(validate_outbound_url("https://api.openai.com/v1").is_ok());
    }

    #[tokio::test]
    async fn detect_provider_protocol_normalizes_urls_and_probes_endpoints() {
        use axum::{
            routing::{get, post},
            Router,
        };
        use std::net::Ipv4Addr;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new()
            .route(
                "/v1/responses",
                post(|| async { axum::Json(json!({ "id": "resp_1", "output_text": "ok" })) }),
            )
            .route(
                "/v1beta/models",
                get(|| async {
                    axum::Json(json!({ "models": [{ "name": "models/gemini-2.5-flash" }] }))
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = std::env::temp_dir().join(format!(
            "clawpanel-rs-proto-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let _conn = super::super::db::open_db_at(&dir).unwrap();

        let base = format!("http://127.0.0.1:{port}");
        let res_resp = detect_provider_protocol_in(
            Some(&dir),
            &json!({ "baseUrl": format!("{base}/v1/responses/"), "apiKey": "sk-resp" }),
        )
        .await
        .unwrap();
        assert_eq!(res_resp["wasNormalized"], true);
        assert_eq!(res_resp["normalizedUrl"], format!("{base}/v1"));
        assert_eq!(res_resp["recommendedProtocol"], "openai-responses");

        let res_gem = detect_provider_protocol_in(
            Some(&dir),
            &json!({ "baseUrl": format!("{base}/v1beta/models"), "apiKey": "sk-gem" }),
        )
        .await
        .unwrap();
        assert_eq!(res_gem["wasNormalized"], true);
        assert_eq!(res_gem["normalizedUrl"], format!("{base}/v1beta"));
        assert_eq!(res_gem["recommendedProtocol"], "google-generative-ai");

        // SSRF 与重定向拦截验证
        assert!(validate_outbound_url("http://[::ffff:100.100.100.200]/latest").is_err());
        assert!(validate_outbound_url("http://[64:ff9b::a9fe:a9fe]/latest").is_err());
        assert!(validate_outbound_url("http://[64:ff9b::6464:64c8]/latest").is_err());

        let redirect_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let rport = redirect_listener.local_addr().unwrap().port();
        let r_app = Router::new().route(
            "/v1/models",
            get(|| async { axum::response::Redirect::temporary("http://169.254.169.254/latest") }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(redirect_listener, r_app).await;
        });
        let redir_err = fetch_provider_models(&json!({
            "baseUrl": format!("http://127.0.0.1:{rport}/v1"),
            "apiKey": "sk-test"
        }))
        .await
        .unwrap_err();
        assert!(redir_err.contains("安全拦截"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
