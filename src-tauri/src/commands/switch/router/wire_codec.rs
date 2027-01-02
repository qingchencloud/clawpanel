//! 四协议双向转换器（Canonical IR WireCodec，Rust 桌面端）
//!
//! 与 Node 端 `scripts/switch/wire-codec.js` 遵循同一 Canonical IR 规范：
//! - 支持 4 协议全矩阵 12 组实时 SSE 流转译（`CrossProtocolSseTranslator`）；
//! - 正确映射 `tool_use_id -> function_name`、Gemini 并行同名工具唯一 ID、Responses `reasoning` 跳过；
//! - 完整采集并透传 `cache_read_tokens` / `cache_write_tokens`；
//! - 提供增量 UTF-8 分片解码器 `Utf8StreamDecoder` 与跨包行缓冲 `SseUsageSniffer`。

use crate::commands::switch::db::{AppBindingRecord, ProviderRecord};
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};

fn rand_id(prefix: &str) -> String {
    let mut buf = [0u8; 6];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    let hex: String = buf.iter().map(|b| format!("{b:02x}")).collect();
    format!("{prefix}_{hex}")
}

/// 跨 TCP 分片的增量 UTF-8 解码器（避免切分多字节字符导致 `\u{FFFD}` 或丢包）
#[derive(Debug, Default)]
pub struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        self.pending.extend_from_slice(chunk);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid_len = err.valid_up_to();
                    if valid_len > 0 {
                        if let Ok(prefix) = std::str::from_utf8(&self.pending[..valid_len]) {
                            out.push_str(prefix);
                        }
                        self.pending.drain(..valid_len);
                    }
                    if let Some(err_len) = err.error_len() {
                        // 真正的非法 UTF-8 字节序列：替换一个 U+FFFD 并继续消费
                        out.push('\u{FFFD}');
                        let drop_n = err_len.min(self.pending.len());
                        self.pending.drain(..drop_n);
                    } else {
                        // 尾部是不完整的多字节 UTF-8 序列，等待下一个 TCP 分片
                        break;
                    }
                }
            }
        }
        out
    }

    pub fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let tail = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        tail
    }
}

pub fn resolve_mapped_model(
    requested_model: &str,
    binding: Option<&AppBindingRecord>,
    provider: Option<&ProviderRecord>,
) -> String {
    let req = requested_model.trim();
    if let Some(tiers) = binding.and_then(|b| b.tier_models.as_object()) {
        if !req.is_empty() {
            if let Some(exact) = tiers
                .get(req)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return exact.to_string();
            }
        }
        let low = req.to_ascii_lowercase();
        for (needle, key) in [("haiku", "haiku"), ("sonnet", "sonnet"), ("opus", "opus")] {
            if low.contains(needle) {
                if let Some(mapped) = tiers
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return mapped.to_string();
                }
            }
        }
        if tiers
            .get("overrideAll")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            if let Some(active) = binding
                .map(|b| b.active_model_id.trim())
                .filter(|s| !s.is_empty())
            {
                return active.to_string();
            }
        }
    }
    if !req.is_empty() {
        return req.to_string();
    }
    binding
        .map(|b| b.active_model_id.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            provider
                .map(|p| p.default_model.trim())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("")
        .to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IrImage {
    pub media_type: String,
    pub data: String,
    pub url: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone)]
pub enum IrPart {
    Text(String),
    Image(IrImage),
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        name: String,
        content: String,
        is_error: bool,
        images: Vec<IrImage>,
    },
}

#[derive(Debug, Clone)]
pub struct IrMessage {
    pub role: String,
    pub parts: Vec<IrPart>,
}

#[derive(Debug, Clone)]
pub struct IrTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub struct IrRequest {
    pub model: String,
    pub system: String,
    pub messages: Vec<IrMessage>,
    pub tools: Vec<IrTool>,
    pub stream: bool,
    pub max_tokens: Option<u64>,
    pub temperature: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct IrToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, Default)]
pub struct IrUsage {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
}

#[derive(Debug, Clone)]
pub struct IrResponse {
    pub id: String,
    pub model: String,
    pub text: String,
    pub reasoning: String,
    pub tool_calls: Vec<IrToolCall>,
    pub stop_reason: String,
    pub usage: IrUsage,
}

fn extract_anthropic_text(val: Option<&Value>) -> String {
    match val {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn json_value_to_string(val: Option<&Value>) -> String {
    match val {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn parse_data_uri(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.len() < 5 || !trimmed[..5].eq_ignore_ascii_case("data:") {
        return None;
    }
    let rest = &trimmed[5..];
    let comma = rest.find(',')?;
    let meta = &rest[..comma];
    let payload = rest[comma + 1..].trim();
    if !meta.to_ascii_lowercase().contains(";base64") || payload.is_empty() {
        return None;
    }
    let mime = meta
        .split(';')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("image/png")
        .to_string();
    Some((mime, payload.to_string()))
}

fn infer_mime_from_url(url: &str) -> &'static str {
    let clean = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    if clean.ends_with(".png") {
        "image/png"
    } else if clean.ends_with(".webp") {
        "image/webp"
    } else if clean.ends_with(".gif") {
        "image/gif"
    } else {
        "image/jpeg"
    }
}

fn image_from_url_or_data(
    raw_url: &str,
    detail: Option<String>,
    hint_mime: Option<&str>,
) -> Option<IrImage> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((mime, data)) = parse_data_uri(trimmed) {
        return Some(IrImage {
            media_type: mime,
            data,
            url: String::new(),
            detail,
        });
    }
    Some(IrImage {
        media_type: hint_mime
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string(),
        data: String::new(),
        url: trimmed.to_string(),
        detail,
    })
}

fn image_to_data_or_url(img: &IrImage) -> String {
    if !img.data.is_empty() {
        let mime = if img.media_type.is_empty() {
            "image/png"
        } else {
            img.media_type.as_str()
        };
        format!("data:{mime};base64,{}", img.data)
    } else {
        img.url.clone()
    }
}

fn decode_anthropic_image_block(blk: &Value) -> Option<IrImage> {
    if let Some(src) = blk.get("source") {
        let stype = src.get("type").and_then(Value::as_str).unwrap_or("");
        if stype == "base64" {
            let data = src
                .get("data")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if data.is_empty() {
                return None;
            }
            let media_type = src
                .get("media_type")
                .and_then(Value::as_str)
                .unwrap_or("image/png")
                .trim()
                .to_string();
            return Some(IrImage {
                media_type,
                data,
                url: String::new(),
                detail: None,
            });
        }
        if stype == "url" {
            let url = src.get("url").and_then(Value::as_str).unwrap_or("");
            return image_from_url_or_data(url, None, None);
        }
    }
    decode_openai_image_block(blk)
}

fn decode_openai_image_block(blk: &Value) -> Option<IrImage> {
    let detail = blk
        .get("detail")
        .and_then(Value::as_str)
        .or_else(|| blk.pointer("/image_url/detail").and_then(Value::as_str))
        .map(str::to_string);
    let url = blk
        .pointer("/image_url/url")
        .and_then(Value::as_str)
        .or_else(|| blk.get("image_url").and_then(Value::as_str))
        .or_else(|| blk.get("url").and_then(Value::as_str))
        .unwrap_or("");
    image_from_url_or_data(url, detail, None)
}

fn encode_anthropic_image_block(img: &IrImage) -> Option<Value> {
    if !img.data.is_empty() {
        let mime = if img.media_type.is_empty() {
            "image/png"
        } else {
            img.media_type.as_str()
        };
        Some(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": mime,
                "data": img.data,
            }
        }))
    } else if !img.url.is_empty() {
        Some(json!({
            "type": "image",
            "source": {
                "type": "url",
                "url": img.url,
            }
        }))
    } else {
        None
    }
}

fn encode_openai_chat_image_block(img: &IrImage) -> Value {
    let mut inner = json!({ "url": image_to_data_or_url(img) });
    if let Some(ref d) = img.detail {
        if !d.is_empty() {
            inner["detail"] = json!(d);
        }
    }
    json!({
        "type": "image_url",
        "image_url": inner,
    })
}

fn encode_responses_image_block(img: &IrImage) -> Value {
    let mut obj = json!({
        "type": "input_image",
        "image_url": image_to_data_or_url(img),
    });
    if let Some(ref d) = img.detail {
        if !d.is_empty() {
            obj["detail"] = json!(d);
        }
    }
    obj
}

fn encode_gemini_image_part(img: &IrImage) -> Option<Value> {
    if !img.data.is_empty() {
        let mime = if img.media_type.is_empty() {
            "image/png"
        } else {
            img.media_type.as_str()
        };
        Some(json!({
            "inlineData": {
                "mimeType": mime,
                "data": img.data,
            }
        }))
    } else if !img.url.is_empty() {
        let mime = if img.media_type.is_empty() {
            infer_mime_from_url(&img.url)
        } else {
            img.media_type.as_str()
        };
        Some(json!({
            "fileData": {
                "mimeType": mime,
                "fileUri": img.url,
            }
        }))
    } else {
        None
    }
}

pub fn decode_request_to_ir(
    protocol: &str,
    body: &Value,
    model_from_path: Option<&str>,
    stream_from_path: bool,
) -> IrRequest {
    let mut id_to_name: HashMap<String, String> = HashMap::new();

    match protocol {
        "anthropic-messages" => {
            let mut sys_parts = Vec::new();
            let top_sys = extract_anthropic_text(body.get("system"));
            if !top_sys.is_empty() {
                sys_parts.push(top_sys);
            }
            let mut messages = Vec::new();
            if let Some(arr) = body.get("messages").and_then(Value::as_array) {
                for msg in arr {
                    let raw_role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
                    if raw_role == "system" || raw_role == "developer" {
                        let txt = extract_anthropic_text(msg.get("content"));
                        if !txt.trim().is_empty() {
                            sys_parts.push(txt.trim().to_string());
                        }
                        continue;
                    }
                    let role = if raw_role == "assistant" {
                        "assistant"
                    } else {
                        "user"
                    };
                    let mut parts = Vec::new();
                    match msg.get("content") {
                        Some(Value::String(s)) => parts.push(IrPart::Text(s.clone())),
                        Some(Value::Array(blocks)) => {
                            for blk in blocks {
                                match blk.get("type").and_then(Value::as_str) {
                                    Some("text") => parts.push(IrPart::Text(
                                        blk.get("text")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .into(),
                                    )),
                                    Some("image" | "image_url" | "input_image") => {
                                        if let Some(img) = decode_anthropic_image_block(blk) {
                                            parts.push(IrPart::Image(img));
                                        }
                                    }
                                    Some("tool_use") => {
                                        let id = blk
                                            .get("id")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                            .map(str::to_string)
                                            .unwrap_or_else(|| rand_id("call"));
                                        let name = blk
                                            .get("name")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_string();
                                        if !id.is_empty() && !name.is_empty() {
                                            id_to_name.insert(id.clone(), name.clone());
                                        }
                                        parts.push(IrPart::ToolUse {
                                            id,
                                            name,
                                            input: blk
                                                .get("input")
                                                .cloned()
                                                .unwrap_or_else(|| json!({})),
                                        });
                                    }
                                    Some("tool_result") => {
                                        let tid = blk
                                            .get("tool_use_id")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_string();
                                        let is_error = blk
                                            .get("is_error")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        let mut tr_images = Vec::new();
                                        let content = match blk.get("content") {
                                            Some(Value::String(s)) => s.clone(),
                                            Some(Value::Array(sub_blocks)) => {
                                                let mut texts = Vec::new();
                                                for sb in sub_blocks {
                                                    match sb.get("type").and_then(Value::as_str) {
                                                        Some("text") => {
                                                            if let Some(t) = sb
                                                                .get("text")
                                                                .and_then(Value::as_str)
                                                            {
                                                                texts.push(t);
                                                            }
                                                        }
                                                        Some(
                                                            "image" | "image_url" | "input_image",
                                                        ) => {
                                                            if let Some(img) =
                                                                decode_anthropic_image_block(sb)
                                                            {
                                                                tr_images.push(img);
                                                            }
                                                        }
                                                        _ => {}
                                                    }
                                                }
                                                texts.join("")
                                            }
                                            other => extract_anthropic_text(other),
                                        };
                                        let name =
                                            id_to_name.get(&tid).cloned().unwrap_or_default();
                                        parts.push(IrPart::ToolResult {
                                            tool_use_id: tid,
                                            name,
                                            content,
                                            is_error,
                                            images: tr_images,
                                        });
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                    if !parts.is_empty() {
                        messages.push(IrMessage {
                            role: role.into(),
                            parts,
                        });
                    }
                }
            }
            let tools =
                body.get("tools")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|t| {
                                let name = t.get("name").and_then(Value::as_str)?.trim();
                                if name.is_empty() {
                                    return None;
                                }
                                Some(IrTool {
                                    name: name.into(),
                                    description: t
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .into(),
                                    input_schema: t.get("input_schema").cloned().unwrap_or_else(
                                        || json!({"type":"object","properties":{}}),
                                    ),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
            IrRequest {
                model: body
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                system: sys_parts.join("\n\n"),
                messages,
                tools,
                stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
                max_tokens: body.get("max_tokens").and_then(Value::as_u64),
                temperature: body.get("temperature").and_then(Value::as_f64),
            }
        }
        "openai-responses" => {
            let mut sys_parts = Vec::new();
            if let Some(inst) = body
                .get("instructions")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                sys_parts.push(inst.to_string());
            }
            let mut messages = Vec::new();
            match body.get("input") {
                Some(Value::String(s)) => messages.push(IrMessage {
                    role: "user".into(),
                    parts: vec![IrPart::Text(s.clone())],
                }),
                Some(Value::Array(items)) => {
                    for item in items {
                        let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                        // 跳过 Responses 内部推理/引用项，严禁生成空 user 消息
                        if matches!(itype, "reasoning" | "item_reference") {
                            continue;
                        }
                        match itype {
                            "function_call" => {
                                let args_str = item
                                    .get("arguments")
                                    .and_then(Value::as_str)
                                    .unwrap_or("{}");
                                let input =
                                    serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                                let id = item
                                    .get("call_id")
                                    .or_else(|| item.get("id"))
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| rand_id("call"));
                                let name = item
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                if !id.is_empty() && !name.is_empty() {
                                    id_to_name.insert(id.clone(), name.clone());
                                }
                                messages.push(IrMessage {
                                    role: "assistant".into(),
                                    parts: vec![IrPart::ToolUse { id, name, input }],
                                });
                            }
                            "function_call_output" => {
                                let tid = item
                                    .get("call_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let name = id_to_name.get(&tid).cloned().unwrap_or_default();
                                messages.push(IrMessage {
                                    role: "user".into(),
                                    parts: vec![IrPart::ToolResult {
                                        tool_use_id: tid,
                                        name,
                                        content: json_value_to_string(item.get("output")),
                                        is_error: false,
                                        images: Vec::new(),
                                    }],
                                });
                            }
                            _ => {
                                let Some(role) = item.get("role").and_then(Value::as_str) else {
                                    continue;
                                };
                                if role == "system" || role == "developer" {
                                    let txt = match item.get("content") {
                                        Some(Value::String(s)) => s.clone(),
                                        Some(Value::Array(arr)) => arr
                                            .iter()
                                            .filter_map(|c| c.get("text").and_then(Value::as_str))
                                            .collect::<Vec<_>>()
                                            .join(""),
                                        _ => String::new(),
                                    };
                                    if !txt.is_empty() {
                                        sys_parts.push(txt);
                                    }
                                    continue;
                                }
                                let mut parts = Vec::new();
                                match item.get("content") {
                                    Some(Value::String(s)) if !s.is_empty() => {
                                        parts.push(IrPart::Text(s.clone()));
                                    }
                                    Some(Value::Array(arr)) => {
                                        for c in arr {
                                            let ct =
                                                c.get("type").and_then(Value::as_str).unwrap_or("");
                                            if matches!(ct, "input_image" | "image_url" | "image") {
                                                if let Some(img) = decode_anthropic_image_block(c) {
                                                    parts.push(IrPart::Image(img));
                                                }
                                            } else if matches!(
                                                ct,
                                                "input_text" | "output_text" | "text" | ""
                                            ) {
                                                if let Some(t) =
                                                    c.get("text").and_then(Value::as_str)
                                                {
                                                    if !t.is_empty() {
                                                        parts.push(IrPart::Text(t.to_string()));
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                                if !parts.is_empty() {
                                    messages.push(IrMessage {
                                        role: if role == "assistant" {
                                            "assistant".into()
                                        } else {
                                            "user".into()
                                        },
                                        parts,
                                    });
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
            let tools = body
                .get("tools")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            let name = t
                                .get("name")
                                .or_else(|| t.pointer("/function/name"))
                                .and_then(Value::as_str)?
                                .trim();
                            if name.is_empty() {
                                return None;
                            }
                            Some(IrTool {
                                name: name.into(),
                                description: t
                                    .get("description")
                                    .or_else(|| t.pointer("/function/description"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .into(),
                                input_schema: t
                                    .get("parameters")
                                    .or_else(|| t.pointer("/function/parameters"))
                                    .cloned()
                                    .unwrap_or_else(|| json!({"type":"object","properties":{}})),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            IrRequest {
                model: body
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                system: sys_parts.join("\n\n"),
                messages,
                tools,
                stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
                max_tokens: body.get("max_output_tokens").and_then(Value::as_u64),
                temperature: body.get("temperature").and_then(Value::as_f64),
            }
        }
        "google-generative-ai" => {
            let mut sys_parts = Vec::new();
            if let Some(arr) = body
                .pointer("/systemInstruction/parts")
                .or_else(|| body.pointer("/system_instruction/parts"))
                .and_then(Value::as_array)
            {
                let top_sys = arr
                    .iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("");
                if !top_sys.is_empty() {
                    sys_parts.push(top_sys);
                }
            }
            let mut messages = Vec::new();
            let mut fc_seq = 0usize;
            let mut pending_by_name: HashMap<String, VecDeque<String>> = HashMap::new();
            if let Some(contents) = body.get("contents").and_then(Value::as_array) {
                for c in contents {
                    let raw_role = c.get("role").and_then(Value::as_str).unwrap_or("user");
                    if raw_role == "system" || raw_role == "developer" {
                        if let Some(plist) = c.get("parts").and_then(Value::as_array) {
                            let txt = plist
                                .iter()
                                .filter_map(|p| p.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n");
                            if !txt.trim().is_empty() {
                                sys_parts.push(txt.trim().to_string());
                            }
                        }
                        continue;
                    }
                    let role = if raw_role == "model" {
                        "assistant"
                    } else {
                        "user"
                    };
                    let mut parts = Vec::new();
                    if let Some(plist) = c.get("parts").and_then(Value::as_array) {
                        for p in plist {
                            if let Some(txt) = p.get("text").and_then(Value::as_str) {
                                parts.push(IrPart::Text(txt.into()));
                            } else if let Some(inline) =
                                p.get("inlineData").or_else(|| p.get("inline_data"))
                            {
                                let data = inline
                                    .get("data")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                if !data.is_empty() {
                                    let mime = inline
                                        .get("mimeType")
                                        .or_else(|| inline.get("mime_type"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("image/png")
                                        .to_string();
                                    parts.push(IrPart::Image(IrImage {
                                        media_type: mime,
                                        data,
                                        url: String::new(),
                                        detail: None,
                                    }));
                                }
                            } else if let Some(file_d) =
                                p.get("fileData").or_else(|| p.get("file_data"))
                            {
                                let furi = file_d
                                    .get("fileUri")
                                    .or_else(|| file_d.get("file_uri"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let mime = file_d
                                    .get("mimeType")
                                    .or_else(|| file_d.get("mime_type"))
                                    .and_then(Value::as_str);
                                if let Some(img) = image_from_url_or_data(furi, None, mime) {
                                    parts.push(IrPart::Image(img));
                                }
                            } else if let Some(fc) = p.get("functionCall") {
                                let name = fc.get("name").and_then(Value::as_str).unwrap_or("fn");
                                let uid = format!("call_{name}_{fc_seq}");
                                fc_seq += 1;
                                pending_by_name
                                    .entry(name.to_string())
                                    .or_default()
                                    .push_back(uid.clone());
                                parts.push(IrPart::ToolUse {
                                    id: uid,
                                    name: name.into(),
                                    input: fc.get("args").cloned().unwrap_or_else(|| json!({})),
                                });
                            } else if let Some(fr) = p.get("functionResponse") {
                                let name = fr.get("name").and_then(Value::as_str).unwrap_or("fn");
                                let uid = pending_by_name
                                    .get_mut(name)
                                    .and_then(VecDeque::pop_front)
                                    .unwrap_or_else(|| format!("call_{name}"));
                                let resp_val = fr.get("response");
                                let is_error = resp_val.is_some_and(|rv| {
                                    rv.get("is_error").and_then(Value::as_bool) == Some(true)
                                        || rv.get("error").is_some()
                                });
                                let content = match resp_val {
                                    Some(Value::String(s)) => s.clone(),
                                    Some(Value::Object(obj)) => obj
                                        .get("error")
                                        .or_else(|| obj.get("content"))
                                        .and_then(|v| {
                                            v.as_str()
                                                .map(str::to_string)
                                                .or_else(|| Some(v.to_string()))
                                        })
                                        .unwrap_or_else(|| Value::Object(obj.clone()).to_string()),
                                    Some(v) => v.to_string(),
                                    None => "{}".into(),
                                };
                                parts.push(IrPart::ToolResult {
                                    tool_use_id: uid,
                                    name: name.into(),
                                    content,
                                    is_error,
                                    images: Vec::new(),
                                });
                            }
                        }
                    }
                    if !parts.is_empty() {
                        messages.push(IrMessage {
                            role: role.into(),
                            parts,
                        });
                    }
                }
            }
            let mut tools = Vec::new();
            if let Some(groups) = body.get("tools").and_then(Value::as_array) {
                for g in groups {
                    if let Some(decls) = g.get("functionDeclarations").and_then(Value::as_array) {
                        for d in decls {
                            if let Some(name) = d.get("name").and_then(Value::as_str) {
                                tools.push(IrTool {
                                    name: name.into(),
                                    description: d
                                        .get("description")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .into(),
                                    input_schema: d.get("parameters").cloned().unwrap_or_else(
                                        || json!({"type":"object","properties":{}}),
                                    ),
                                });
                            }
                        }
                    }
                }
            }
            IrRequest {
                model: model_from_path
                    .or_else(|| body.get("model").and_then(Value::as_str))
                    .unwrap_or("")
                    .into(),
                system: sys_parts.join("\n\n"),
                messages,
                tools,
                stream: stream_from_path,
                max_tokens: body
                    .pointer("/generationConfig/maxOutputTokens")
                    .and_then(Value::as_u64),
                temperature: body
                    .pointer("/generationConfig/temperature")
                    .and_then(Value::as_f64),
            }
        }
        _ => {
            // openai-completions
            let mut sys_parts = Vec::new();
            let mut messages = Vec::new();
            if let Some(arr) = body.get("messages").and_then(Value::as_array) {
                for msg in arr {
                    let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
                    if role == "system" || role == "developer" {
                        let txt = extract_anthropic_text(msg.get("content"));
                        if !txt.is_empty() {
                            sys_parts.push(txt);
                        }
                        continue;
                    }
                    if role == "tool" {
                        let tid = msg
                            .get("tool_call_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let name = id_to_name.get(&tid).cloned().unwrap_or_default();
                        let content = json_value_to_string(msg.get("content"));
                        messages.push(IrMessage {
                            role: "user".into(),
                            parts: vec![IrPart::ToolResult {
                                tool_use_id: tid,
                                name,
                                content,
                                is_error: false,
                                images: Vec::new(),
                            }],
                        });
                        continue;
                    }
                    let mut parts = Vec::new();
                    match msg.get("content") {
                        Some(Value::String(s)) if !s.is_empty() => {
                            parts.push(IrPart::Text(s.clone()));
                        }
                        Some(Value::Array(blocks)) => {
                            for blk in blocks {
                                match blk.get("type").and_then(Value::as_str) {
                                    Some("text" | "input_text" | "output_text") => {
                                        if let Some(t) = blk.get("text").and_then(Value::as_str) {
                                            if !t.is_empty() {
                                                parts.push(IrPart::Text(t.to_string()));
                                            }
                                        }
                                    }
                                    Some("image_url" | "input_image" | "image") => {
                                        if let Some(img) = decode_anthropic_image_block(blk) {
                                            parts.push(IrPart::Image(img));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                    if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                        for tc in tcs {
                            let args_str = tc
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}");
                            let input =
                                serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                            let id = tc
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| rand_id("call"));
                            let name = tc
                                .pointer("/function/name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            if !id.is_empty() && !name.is_empty() {
                                id_to_name.insert(id.clone(), name.clone());
                            }
                            parts.push(IrPart::ToolUse { id, name, input });
                        }
                    }
                    if !parts.is_empty() {
                        messages.push(IrMessage {
                            role: if role == "assistant" {
                                "assistant".into()
                            } else {
                                "user".into()
                            },
                            parts,
                        });
                    }
                }
            }
            let tools = body
                .get("tools")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            let name = t
                                .pointer("/function/name")
                                .or_else(|| t.get("name"))
                                .and_then(Value::as_str)?
                                .trim();
                            if name.is_empty() {
                                return None;
                            }
                            Some(IrTool {
                                name: name.into(),
                                description: t
                                    .pointer("/function/description")
                                    .or_else(|| t.get("description"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .into(),
                                input_schema: t
                                    .pointer("/function/parameters")
                                    .or_else(|| t.get("parameters"))
                                    .cloned()
                                    .unwrap_or_else(|| json!({"type":"object","properties":{}})),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            IrRequest {
                model: body
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                system: sys_parts.join("\n\n"),
                messages,
                tools,
                stream: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
                max_tokens: body
                    .get("max_tokens")
                    .or_else(|| body.get("max_completion_tokens"))
                    .and_then(Value::as_u64),
                temperature: body.get("temperature").and_then(Value::as_f64),
            }
        }
    }
}

pub fn encode_ir_to_request(target_protocol: &str, ir: &IrRequest) -> Value {
    match target_protocol {
        "anthropic-messages" => {
            let mut messages: Vec<Value> = Vec::new();
            for msg in &ir.messages {
                let mut blocks = Vec::new();
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => blocks.push(json!({"type": "text", "text": t})),
                        IrPart::Image(img) => {
                            if let Some(blk) = encode_anthropic_image_block(img) {
                                blocks.push(blk);
                            }
                        }
                        IrPart::ToolUse { id, name, input } => blocks.push(json!({
                            "type": "tool_use", "id": id, "name": name, "input": input
                        })),
                        IrPart::ToolResult {
                            tool_use_id,
                            content,
                            is_error,
                            images,
                            ..
                        } => {
                            let content_val = if images.is_empty() {
                                Value::String(content.clone())
                            } else {
                                let mut sub = Vec::new();
                                if !content.is_empty() {
                                    sub.push(json!({ "type": "text", "text": content }));
                                }
                                for img in images {
                                    if let Some(ib) = encode_anthropic_image_block(img) {
                                        sub.push(ib);
                                    }
                                }
                                Value::Array(sub)
                            };
                            let mut obj = json!({
                                "type": "tool_result",
                                "tool_use_id": tool_use_id,
                                "content": content_val,
                            });
                            if *is_error {
                                obj["is_error"] = json!(true);
                            }
                            blocks.push(obj);
                        }
                    }
                }
                if blocks.is_empty() {
                    continue;
                }
                // Anthropic 严格要求角色交替：合并相邻同角色（如并行多路 tool_result 转 user）
                if let Some(prev) = messages.last_mut() {
                    if prev.get("role").and_then(Value::as_str) == Some(msg.role.as_str()) {
                        if let Some(prev_blocks) =
                            prev.get_mut("content").and_then(Value::as_array_mut)
                        {
                            prev_blocks.extend(blocks);
                            continue;
                        }
                    }
                }
                messages.push(json!({"role": msg.role, "content": blocks}));
            }
            let mut out = json!({
                "model": ir.model,
                "max_tokens": ir.max_tokens.unwrap_or(4096),
                "messages": messages,
                "stream": ir.stream,
            });
            if !ir.system.is_empty() {
                out["system"] = json!(ir.system);
            }
            if let Some(temp) = ir.temperature {
                out["temperature"] = json!(temp);
            }
            if !ir.tools.is_empty() {
                out["tools"] = Value::Array(
                    ir.tools
                        .iter()
                        .map(|t| {
                            json!({
                                "name": t.name,
                                "description": t.description,
                                "input_schema": t.input_schema
                            })
                        })
                        .collect(),
                );
            }
            out
        }
        "openai-responses" => {
            let mut input = Vec::new();
            for msg in &ir.messages {
                let mut content_items: Vec<&IrPart> = Vec::new();
                let flush_content = |items: &mut Vec<&IrPart>, out: &mut Vec<Value>| {
                    if items.is_empty() {
                        return;
                    }
                    if items.len() == 1 {
                        if let IrPart::Text(t) = items[0] {
                            out.push(json!({"role": msg.role, "content": t}));
                            items.clear();
                            return;
                        }
                    }
                    let mut blocks = Vec::with_capacity(items.len());
                    let text_type = if msg.role == "assistant" {
                        "output_text"
                    } else {
                        "input_text"
                    };
                    for part in items.iter() {
                        match part {
                            IrPart::Text(t) => blocks.push(json!({"type": text_type, "text": t})),
                            IrPart::Image(img) => blocks.push(encode_responses_image_block(img)),
                            _ => {}
                        }
                    }
                    if !blocks.is_empty() {
                        out.push(json!({"role": msg.role, "content": blocks}));
                    }
                    items.clear();
                };

                for p in &msg.parts {
                    match p {
                        IrPart::Text(_) | IrPart::Image(_) => content_items.push(p),
                        IrPart::ToolUse {
                            id,
                            name,
                            input: args,
                        } => {
                            flush_content(&mut content_items, &mut input);
                            input.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": args.to_string(),
                            }));
                        }
                        IrPart::ToolResult {
                            tool_use_id,
                            content,
                            is_error,
                            ..
                        } => {
                            flush_content(&mut content_items, &mut input);
                            let final_out = if *is_error {
                                if content.is_empty() {
                                    "[Tool Execution Error]".to_string()
                                } else {
                                    format!("[Tool Error] {content}")
                                }
                            } else {
                                content.clone()
                            };
                            input.push(json!({
                                "type": "function_call_output",
                                "call_id": tool_use_id,
                                "output": final_out,
                            }));
                        }
                    }
                }
                flush_content(&mut content_items, &mut input);
            }
            let mut out = json!({"model": ir.model, "input": input, "stream": ir.stream});
            if !ir.system.is_empty() {
                out["instructions"] = json!(ir.system);
            }
            if let Some(mt) = ir.max_tokens {
                out["max_output_tokens"] = json!(mt);
            }
            if let Some(temp) = ir.temperature {
                out["temperature"] = json!(temp);
            }
            if !ir.tools.is_empty() {
                out["tools"] = Value::Array(
                    ir.tools
                        .iter()
                        .map(|t| {
                            json!({
                                "type": "function",
                                "name": t.name,
                                "description": t.description,
                                "parameters": t.input_schema
                            })
                        })
                        .collect(),
                );
            }
            out
        }
        "google-generative-ai" => {
            let mut id_to_name: HashMap<&str, &str> = HashMap::new();
            for msg in &ir.messages {
                for p in &msg.parts {
                    if let IrPart::ToolUse { id, name, .. } = p {
                        if !id.is_empty() && !name.is_empty() {
                            id_to_name.insert(id.as_str(), name.as_str());
                        }
                    }
                }
            }
            let mut contents: Vec<Value> = Vec::new();
            for msg in &ir.messages {
                let mut parts = Vec::new();
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => parts.push(json!({"text": t})),
                        IrPart::Image(img) => {
                            if let Some(gp) = encode_gemini_image_part(img) {
                                parts.push(gp);
                            }
                        }
                        IrPart::ToolUse { name, input, .. } => {
                            parts.push(json!({"functionCall": {"name": name, "args": input}}))
                        }
                        IrPart::ToolResult {
                            tool_use_id,
                            name,
                            content,
                            is_error,
                            images,
                        } => {
                            let fname = if !name.is_empty() {
                                name.as_str()
                            } else {
                                id_to_name
                                    .get(tool_use_id.as_str())
                                    .copied()
                                    .unwrap_or(tool_use_id.as_str())
                            };
                            let resp_obj = if *is_error {
                                json!({
                                    "error": if content.is_empty() { "Tool execution failed" } else { content.as_str() },
                                    "is_error": true,
                                })
                            } else {
                                json!({ "content": content })
                            };
                            parts.push(json!({
                                "functionResponse": {"name": fname, "response": resp_obj}
                            }));
                            for img in images {
                                if let Some(gp) = encode_gemini_image_part(img) {
                                    parts.push(gp);
                                }
                            }
                        }
                    }
                }
                if !parts.is_empty() {
                    let role = if msg.role == "assistant" {
                        "model"
                    } else {
                        "user"
                    };
                    // 内置合并连续同角色零件（如多路并行 functionResponse），关闭 Rectifier 时依然符合 Gemini 严格角色交替
                    if let Some(prev) = contents.last_mut() {
                        if prev.get("role").and_then(Value::as_str) == Some(role) {
                            if let Some(prev_parts) =
                                prev.get_mut("parts").and_then(Value::as_array_mut)
                            {
                                prev_parts.extend(parts);
                                continue;
                            }
                        }
                    }
                    contents.push(json!({"role": role, "parts": parts}));
                }
            }
            let mut out = json!({"contents": contents});
            if !ir.system.is_empty() {
                out["systemInstruction"] = json!({"parts": [{"text": ir.system}]});
            }
            let mut gen = serde_json::Map::new();
            if let Some(mt) = ir.max_tokens {
                gen.insert("maxOutputTokens".into(), json!(mt));
            }
            if let Some(temp) = ir.temperature {
                gen.insert("temperature".into(), json!(temp));
            }
            if !gen.is_empty() {
                out["generationConfig"] = Value::Object(gen);
            }
            if !ir.tools.is_empty() {
                out["tools"] = json!([{
                    "functionDeclarations": ir.tools.iter().map(|t| json!({
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema
                    })).collect::<Vec<_>>()
                }]);
            }
            out
        }
        _ => {
            // openai-completions
            let mut messages = Vec::new();
            if !ir.system.is_empty() {
                messages.push(json!({"role": "system", "content": ir.system}));
            }
            for msg in &ir.messages {
                let mut texts = Vec::new();
                let mut images = Vec::new();
                let mut tool_uses = Vec::new();
                let mut tool_results = Vec::new();
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => texts.push(t.as_str()),
                        IrPart::Image(img) => images.push(img),
                        IrPart::ToolUse { id, name, input } => tool_uses.push((id, name, input)),
                        IrPart::ToolResult {
                            tool_use_id,
                            content,
                            is_error,
                            images: tr_images,
                            ..
                        } => tool_results.push((tool_use_id, content, *is_error, tr_images)),
                    }
                }
                if msg.role == "assistant" && !tool_uses.is_empty() {
                    let content = if texts.is_empty() {
                        Value::Null
                    } else {
                        Value::String(texts.join(""))
                    };
                    let tcs: Vec<Value> = tool_uses
                        .into_iter()
                        .map(|(id, name, input)| {
                            json!({
                                "id": id,
                                "type": "function",
                                "function": {"name": name, "arguments": input.to_string()}
                            })
                        })
                        .collect();
                    messages.push(json!({
                        "role": "assistant", "content": content, "tool_calls": tcs
                    }));
                } else if !tool_results.is_empty() {
                    let mut extra_imgs: Vec<&IrImage> = Vec::new();
                    for (tid, content, is_err, tr_imgs) in tool_results {
                        let final_content = if is_err {
                            if content.is_empty() {
                                "[Tool Execution Error]".to_string()
                            } else {
                                format!("[Tool Error] {content}")
                            }
                        } else {
                            content.clone()
                        };
                        messages.push(
                            json!({"role": "tool", "tool_call_id": tid, "content": final_content}),
                        );
                        for img in tr_imgs {
                            extra_imgs.push(img);
                        }
                    }
                    if !texts.is_empty() || !images.is_empty() || !extra_imgs.is_empty() {
                        if images.is_empty() && extra_imgs.is_empty() {
                            messages.push(json!({"role": "user", "content": texts.join("")}));
                        } else {
                            let mut blocks = Vec::new();
                            let joined_text = texts.join("");
                            if !joined_text.is_empty() {
                                blocks.push(json!({"type": "text", "text": joined_text}));
                            }
                            for img in images.into_iter().chain(extra_imgs) {
                                blocks.push(encode_openai_chat_image_block(img));
                            }
                            messages.push(json!({"role": "user", "content": blocks}));
                        }
                    }
                } else if !images.is_empty() {
                    let mut blocks = Vec::new();
                    let joined_text = texts.join("");
                    if !joined_text.is_empty() {
                        blocks.push(json!({"type": "text", "text": joined_text}));
                    }
                    for img in images {
                        blocks.push(encode_openai_chat_image_block(img));
                    }
                    messages.push(json!({"role": msg.role, "content": blocks}));
                } else {
                    messages.push(json!({"role": msg.role, "content": texts.join("")}));
                }
            }
            let mut out = json!({"model": ir.model, "messages": messages, "stream": ir.stream});
            if let Some(mt) = ir.max_tokens {
                out["max_tokens"] = json!(mt);
            }
            if let Some(temp) = ir.temperature {
                out["temperature"] = json!(temp);
            }
            if ir.stream {
                out["stream_options"] = json!({"include_usage": true});
            }
            if !ir.tools.is_empty() {
                out["tools"] = Value::Array(
                    ir.tools
                        .iter()
                        .map(|t| {
                            json!({
                                "type": "function",
                                "function": {
                                    "name": t.name,
                                    "description": t.description,
                                    "parameters": t.input_schema
                                }
                            })
                        })
                        .collect(),
                );
            }
            out
        }
    }
}

pub fn decode_response_to_ir(protocol: &str, body: &Value) -> IrResponse {
    match protocol {
        "anthropic-messages" => {
            let mut text = String::new();
            let mut reasoning = String::new();
            let mut tool_calls = Vec::new();
            if let Some(arr) = body.get("content").and_then(Value::as_array) {
                for blk in arr {
                    match blk.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            text.push_str(blk.get("text").and_then(Value::as_str).unwrap_or(""))
                        }
                        Some("thinking") => reasoning
                            .push_str(blk.get("thinking").and_then(Value::as_str).unwrap_or("")),
                        Some("tool_use") => tool_calls.push(IrToolCall {
                            id: blk.get("id").and_then(Value::as_str).unwrap_or("").into(),
                            name: blk.get("name").and_then(Value::as_str).unwrap_or("").into(),
                            arguments: blk
                                .get("input")
                                .map(Value::to_string)
                                .unwrap_or_else(|| "{}".into()),
                        }),
                        _ => {}
                    }
                }
            }
            let stop_reason = match body.get("stop_reason").and_then(Value::as_str) {
                Some("tool_use") => "tool_use",
                Some("max_tokens") => "max_tokens",
                _ => "end_turn",
            };
            IrResponse {
                id: body
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| rand_id("msg")),
                model: body
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                text,
                reasoning,
                tool_calls,
                stop_reason: stop_reason.into(),
                usage: IrUsage {
                    input_tokens: body
                        .pointer("/usage/input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    output_tokens: body
                        .pointer("/usage/output_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    cache_read_tokens: body
                        .pointer("/usage/cache_read_input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    cache_write_tokens: body
                        .pointer("/usage/cache_creation_input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                },
            }
        }
        "openai-responses" => {
            let mut text = body
                .get("output_text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut reasoning = String::new();
            let mut tool_calls = Vec::new();
            if let Some(arr) = body.get("output").and_then(Value::as_array) {
                for item in arr {
                    match item.get("type").and_then(Value::as_str) {
                        Some("message") if text.is_empty() => {
                            if let Some(cs) = item.get("content").and_then(Value::as_array) {
                                for c in cs {
                                    if matches!(
                                        c.get("type").and_then(Value::as_str),
                                        Some("output_text" | "text")
                                    ) {
                                        text.push_str(
                                            c.get("text").and_then(Value::as_str).unwrap_or(""),
                                        );
                                    }
                                }
                            }
                        }
                        Some("reasoning") => {
                            if let Some(sum) = item.get("summary").and_then(Value::as_array) {
                                for s in sum {
                                    if let Some(t) = s.get("text").and_then(Value::as_str) {
                                        reasoning.push_str(t);
                                    }
                                }
                            }
                        }
                        Some("function_call") => tool_calls.push(IrToolCall {
                            id: item
                                .get("call_id")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .into(),
                            name: item
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .into(),
                            arguments: item
                                .get("arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}")
                                .into(),
                        }),
                        _ => {}
                    }
                }
            }
            let stop_reason = if tool_calls.is_empty() {
                "end_turn"
            } else {
                "tool_use"
            };
            let raw_in = body
                .pointer("/usage/input_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let cached = body
                .pointer("/usage/input_tokens_details/cached_tokens")
                .or_else(|| body.pointer("/usage/prompt_tokens_details/cached_tokens"))
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            IrResponse {
                id: body
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| rand_id("resp")),
                model: body
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                text,
                reasoning,
                tool_calls,
                stop_reason: stop_reason.into(),
                usage: IrUsage {
                    input_tokens: raw_in.saturating_sub(cached).max(0),
                    output_tokens: body
                        .pointer("/usage/output_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    cache_read_tokens: cached,
                    cache_write_tokens: 0,
                },
            }
        }
        "google-generative-ai" => {
            let mut text = String::new();
            let mut reasoning = String::new();
            let mut tool_calls = Vec::new();
            if let Some(parts) = body
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
            {
                for p in parts {
                    if p.get("thought").and_then(Value::as_bool) == Some(true) {
                        if let Some(t) = p.get("text").and_then(Value::as_str) {
                            reasoning.push_str(t);
                        }
                    } else if let Some(t) = p.get("text").and_then(Value::as_str) {
                        text.push_str(t);
                    } else if let Some(fc) = p.get("functionCall") {
                        tool_calls.push(IrToolCall {
                            id: rand_id("call"),
                            name: fc.get("name").and_then(Value::as_str).unwrap_or("").into(),
                            arguments: fc
                                .get("args")
                                .map(Value::to_string)
                                .unwrap_or_else(|| "{}".into()),
                        });
                    }
                }
            }
            let finish = body
                .pointer("/candidates/0/finishReason")
                .and_then(Value::as_str);
            let stop_reason = if !tool_calls.is_empty() {
                "tool_use"
            } else if finish == Some("MAX_TOKENS") {
                "max_tokens"
            } else {
                "end_turn"
            };
            let raw_in = body
                .pointer("/usageMetadata/promptTokenCount")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let cached = body
                .pointer("/usageMetadata/cachedContentTokenCount")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            // Gemini 2.5 / 3 思考输出 Token 计入 thoughtsTokenCount（与 candidatesTokenCount 独立，按输出价计费）
            let candidates_out = body
                .pointer("/usageMetadata/candidatesTokenCount")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let thoughts_out = body
                .pointer("/usageMetadata/thoughtsTokenCount")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            IrResponse {
                id: rand_id("gem"),
                model: body
                    .get("modelVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                text,
                reasoning,
                tool_calls,
                stop_reason: stop_reason.into(),
                usage: IrUsage {
                    input_tokens: raw_in.saturating_sub(cached).max(0),
                    output_tokens: candidates_out.saturating_add(thoughts_out),
                    cache_read_tokens: cached,
                    cache_write_tokens: 0,
                },
            }
        }
        _ => {
            let choice = body.pointer("/choices/0").unwrap_or(&Value::Null);
            let msg = choice.get("message").unwrap_or(&Value::Null);
            let tool_calls = msg
                .get("tool_calls")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|tc| IrToolCall {
                            id: tc
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| rand_id("call")),
                            name: tc
                                .pointer("/function/name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .into(),
                            arguments: tc
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}")
                                .into(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let stop_reason = match choice.get("finish_reason").and_then(Value::as_str) {
                Some("tool_calls") => "tool_use",
                Some("length") => "max_tokens",
                _ => "end_turn",
            };
            let raw_in = body
                .pointer("/usage/prompt_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let cached = body
                .pointer("/usage/prompt_tokens_details/cached_tokens")
                .or_else(|| body.pointer("/usage/input_tokens_details/cached_tokens"))
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            IrResponse {
                id: body
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| rand_id("chatcmpl")),
                model: body
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                text: msg
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                reasoning: msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                tool_calls,
                stop_reason: stop_reason.into(),
                usage: IrUsage {
                    input_tokens: raw_in.saturating_sub(cached).max(0),
                    output_tokens: body
                        .pointer("/usage/completion_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    cache_read_tokens: cached,
                    cache_write_tokens: 0,
                },
            }
        }
    }
}

pub fn encode_ir_to_response(client_protocol: &str, ir: &IrResponse) -> Value {
    match client_protocol {
        "anthropic-messages" => {
            let mut content = Vec::new();
            if !ir.reasoning.is_empty() {
                content.push(json!({"type": "thinking", "thinking": ir.reasoning}));
            }
            if !ir.text.is_empty() {
                content.push(json!({"type": "text", "text": ir.text}));
            }
            for tc in &ir.tool_calls {
                let input: Value =
                    serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({}));
                content.push(json!({
                    "type": "tool_use", "id": tc.id, "name": tc.name, "input": input
                }));
            }
            if content.is_empty() {
                content.push(json!({"type": "text", "text": ""}));
            }
            let mut usage = json!({
                "input_tokens": ir.usage.input_tokens,
                "output_tokens": ir.usage.output_tokens,
            });
            if ir.usage.cache_read_tokens > 0 {
                usage["cache_read_input_tokens"] = json!(ir.usage.cache_read_tokens);
            }
            if ir.usage.cache_write_tokens > 0 {
                usage["cache_creation_input_tokens"] = json!(ir.usage.cache_write_tokens);
            }
            json!({
                "id": ir.id,
                "type": "message",
                "role": "assistant",
                "model": ir.model,
                "content": content,
                "stop_reason": ir.stop_reason,
                "stop_sequence": null,
                "usage": usage,
            })
        }
        "openai-responses" => {
            let mut output = Vec::new();
            if !ir.reasoning.is_empty() {
                output.push(json!({
                    "id": rand_id("rs"),
                    "type": "reasoning",
                    "status": "completed",
                    "summary": [{"type": "summary_text", "text": ir.reasoning}]
                }));
            }
            if !ir.text.is_empty() {
                output.push(json!({
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": ir.text}]
                }));
            }
            for tc in &ir.tool_calls {
                let cid = if tc.id.is_empty() {
                    rand_id("fc")
                } else {
                    tc.id.clone()
                };
                output.push(json!({
                    "type": "function_call",
                    "id": cid,
                    "call_id": cid,
                    "name": tc.name,
                    "arguments": tc.arguments
                }));
            }
            let total_in = ir.usage.input_tokens + ir.usage.cache_read_tokens;
            let mut usage = json!({
                "input_tokens": total_in,
                "output_tokens": ir.usage.output_tokens,
                "total_tokens": total_in + ir.usage.output_tokens,
            });
            if ir.usage.cache_read_tokens > 0 {
                usage["input_tokens_details"] =
                    json!({"cached_tokens": ir.usage.cache_read_tokens});
            }
            json!({
                "id": ir.id,
                "object": "response",
                "status": "completed",
                "model": ir.model,
                "output_text": ir.text,
                "output": output,
                "usage": usage,
            })
        }
        "google-generative-ai" => {
            let mut parts = Vec::new();
            if !ir.reasoning.is_empty() {
                parts.push(json!({"thought": true, "text": ir.reasoning}));
            }
            if !ir.text.is_empty() {
                parts.push(json!({"text": ir.text}));
            }
            for tc in &ir.tool_calls {
                let args: Value = serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({}));
                parts.push(json!({"functionCall": {"name": tc.name, "args": args}}));
            }
            if parts.is_empty() {
                parts.push(json!({"text": ""}));
            }
            let total_in = ir.usage.input_tokens + ir.usage.cache_read_tokens;
            let mut meta = json!({
                "promptTokenCount": total_in,
                "candidatesTokenCount": ir.usage.output_tokens,
                "totalTokenCount": total_in + ir.usage.output_tokens,
            });
            if ir.usage.cache_read_tokens > 0 {
                meta["cachedContentTokenCount"] = json!(ir.usage.cache_read_tokens);
            }
            json!({
                "candidates": [{
                    "index": 0,
                    "content": {"role": "model", "parts": parts},
                    "finishReason": if ir.stop_reason == "max_tokens" { "MAX_TOKENS" } else { "STOP" }
                }],
                "usageMetadata": meta,
            })
        }
        _ => {
            let mut message = json!({
                "role": "assistant",
                "content": if !ir.text.is_empty() { Value::String(ir.text.clone()) } else if ir.tool_calls.is_empty() { Value::String(String::new()) } else { Value::Null }
            });
            if !ir.reasoning.is_empty() {
                message["reasoning_content"] = json!(ir.reasoning);
            }
            if !ir.tool_calls.is_empty() {
                message["tool_calls"] = Value::Array(
                    ir.tool_calls
                        .iter()
                        .map(|tc| {
                            json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {"name": tc.name, "arguments": tc.arguments}
                            })
                        })
                        .collect(),
                );
            }
            let finish = match ir.stop_reason.as_str() {
                "tool_use" => "tool_calls",
                "max_tokens" => "length",
                _ => "stop",
            };
            let total_in = ir.usage.input_tokens + ir.usage.cache_read_tokens;
            let mut usage = json!({
                "prompt_tokens": total_in,
                "completion_tokens": ir.usage.output_tokens,
                "total_tokens": total_in + ir.usage.output_tokens,
            });
            if ir.usage.cache_read_tokens > 0 {
                usage["prompt_tokens_details"] =
                    json!({"cached_tokens": ir.usage.cache_read_tokens});
            }
            json!({
                "id": ir.id,
                "object": "chat.completion",
                "created": chrono::Utc::now().timestamp(),
                "model": ir.model,
                "choices": [{
                    "index": 0,
                    "message": message,
                    "finish_reason": finish,
                }],
                "usage": usage,
            })
        }
    }
}

pub fn encode_ir_to_sse_frames(client_protocol: &str, ir: &IrResponse) -> Vec<String> {
    match client_protocol {
        "anthropic-messages" => {
            let mut frames = Vec::new();
            let mut start_usage =
                json!({"input_tokens": ir.usage.input_tokens, "output_tokens": 0});
            if ir.usage.cache_read_tokens > 0 {
                start_usage["cache_read_input_tokens"] = json!(ir.usage.cache_read_tokens);
            }
            if ir.usage.cache_write_tokens > 0 {
                start_usage["cache_creation_input_tokens"] = json!(ir.usage.cache_write_tokens);
            }
            frames.push(format!(
                "event: message_start\ndata: {}\n\n",
                json!({
                    "type": "message_start",
                    "message": {
                        "id": ir.id, "type": "message", "role": "assistant", "model": ir.model,
                        "content": [], "stop_reason": null, "stop_sequence": null,
                        "usage": start_usage
                    }
                })
            ));
            let mut idx = 0usize;
            if !ir.reasoning.is_empty() {
                frames.push(format!(
                    "event: content_block_start\ndata: {}\n\n",
                    json!({"type":"content_block_start","index":idx,"content_block":{"type":"thinking","thinking":""}})
                ));
                frames.push(format!(
                    "event: content_block_delta\ndata: {}\n\n",
                    json!({"type":"content_block_delta","index":idx,"delta":{"type":"thinking_delta","thinking":ir.reasoning}})
                ));
                frames.push(format!(
                    "event: content_block_stop\ndata: {}\n\n",
                    json!({"type":"content_block_stop","index":idx})
                ));
                idx += 1;
            }
            if !ir.text.is_empty() || ir.tool_calls.is_empty() {
                frames.push(format!(
                    "event: content_block_start\ndata: {}\n\n",
                    json!({"type":"content_block_start","index":idx,"content_block":{"type":"text","text":""}})
                ));
                if !ir.text.is_empty() {
                    frames.push(format!(
                        "event: content_block_delta\ndata: {}\n\n",
                        json!({"type":"content_block_delta","index":idx,"delta":{"type":"text_delta","text":ir.text}})
                    ));
                }
                frames.push(format!(
                    "event: content_block_stop\ndata: {}\n\n",
                    json!({"type":"content_block_stop","index":idx})
                ));
                idx += 1;
            }
            for tc in &ir.tool_calls {
                frames.push(format!(
                    "event: content_block_start\ndata: {}\n\n",
                    json!({"type":"content_block_start","index":idx,"content_block":{"type":"tool_use","id":tc.id,"name":tc.name,"input":{}}})
                ));
                frames.push(format!(
                    "event: content_block_delta\ndata: {}\n\n",
                    json!({"type":"content_block_delta","index":idx,"delta":{"type":"input_json_delta","partial_json":tc.arguments}})
                ));
                frames.push(format!(
                    "event: content_block_stop\ndata: {}\n\n",
                    json!({"type":"content_block_stop","index":idx})
                ));
                idx += 1;
            }
            let mut md_usage = json!({
                "input_tokens": ir.usage.input_tokens,
                "output_tokens": ir.usage.output_tokens,
            });
            if ir.usage.cache_read_tokens > 0 {
                md_usage["cache_read_input_tokens"] = json!(ir.usage.cache_read_tokens);
            }
            if ir.usage.cache_write_tokens > 0 {
                md_usage["cache_creation_input_tokens"] = json!(ir.usage.cache_write_tokens);
            }
            frames.push(format!(
                "event: message_delta\ndata: {}\n\n",
                json!({
                    "type":"message_delta",
                    "delta":{"stop_reason":ir.stop_reason,"stop_sequence":null},
                    "usage":md_usage
                })
            ));
            frames.push("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".into());
            frames
        }
        "openai-responses" => {
            let resp = encode_ir_to_response("openai-responses", ir);
            let mut frames = Vec::new();
            frames.push(format!(
                "event: response.created\ndata: {}\n\n",
                json!({"type":"response.created","response":{"id":ir.id,"object":"response","status":"in_progress","model":ir.model,"output":[]}})
            ));
            let mut out_idx = 0usize;
            if !ir.reasoning.is_empty() {
                let rs_item_id = rand_id("rs");
                frames.push(format!(
                    "event: response.output_item.added\ndata: {}\n\n",
                    json!({"type":"response.output_item.added","output_index":out_idx,"item":{"id":rs_item_id,"type":"reasoning","status":"in_progress","summary":[]}})
                ));
                frames.push(format!(
                    "event: response.reasoning_summary_text.delta\ndata: {}\n\n",
                    json!({"type":"response.reasoning_summary_text.delta","item_id":rs_item_id,"output_index":out_idx,"summary_index":0,"delta":ir.reasoning})
                ));
                frames.push(format!(
                    "event: response.reasoning_summary_text.done\ndata: {}\n\n",
                    json!({"type":"response.reasoning_summary_text.done","item_id":rs_item_id,"output_index":out_idx,"summary_index":0,"text":ir.reasoning})
                ));
                frames.push(format!(
                    "event: response.output_item.done\ndata: {}\n\n",
                    json!({"type":"response.output_item.done","output_index":out_idx,"item":{"id":rs_item_id,"type":"reasoning","status":"completed","summary":[{"type":"summary_text","text":ir.reasoning}]}})
                ));
                out_idx += 1;
            }
            if !ir.text.is_empty() {
                let msg_item_id = rand_id("msg");
                frames.push(format!(
                    "event: response.output_item.added\ndata: {}\n\n",
                    json!({"type":"response.output_item.added","output_index":out_idx,"item":{"id":msg_item_id,"type":"message","status":"in_progress","role":"assistant","content":[]}})
                ));
                frames.push(format!(
                    "event: response.output_text.delta\ndata: {}\n\n",
                    json!({"type":"response.output_text.delta","item_id":msg_item_id,"output_index":out_idx,"content_index":0,"delta":ir.text})
                ));
                frames.push(format!(
                    "event: response.output_text.done\ndata: {}\n\n",
                    json!({"type":"response.output_text.done","item_id":msg_item_id,"output_index":out_idx,"content_index":0,"text":ir.text})
                ));
                frames.push(format!(
                    "event: response.output_item.done\ndata: {}\n\n",
                    json!({"type":"response.output_item.done","output_index":out_idx,"item":{"id":msg_item_id,"type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":ir.text}]}})
                ));
                out_idx += 1;
            }
            for tc in &ir.tool_calls {
                let fc_item_id = if tc.id.is_empty() {
                    rand_id("fc")
                } else {
                    tc.id.clone()
                };
                frames.push(format!(
                    "event: response.output_item.added\ndata: {}\n\n",
                    json!({"type":"response.output_item.added","output_index":out_idx,"item":{"id":fc_item_id,"type":"function_call","status":"in_progress","call_id":fc_item_id,"name":tc.name,"arguments":""}})
                ));
                if !tc.arguments.is_empty() {
                    frames.push(format!(
                        "event: response.function_call_arguments.delta\ndata: {}\n\n",
                        json!({"type":"response.function_call_arguments.delta","item_id":fc_item_id,"output_index":out_idx,"delta":tc.arguments})
                    ));
                }
                frames.push(format!(
                    "event: response.function_call_arguments.done\ndata: {}\n\n",
                    json!({"type":"response.function_call_arguments.done","item_id":fc_item_id,"output_index":out_idx,"arguments":tc.arguments})
                ));
                frames.push(format!(
                    "event: response.output_item.done\ndata: {}\n\n",
                    json!({"type":"response.output_item.done","output_index":out_idx,"item":{"id":fc_item_id,"type":"function_call","status":"completed","call_id":fc_item_id,"name":tc.name,"arguments":tc.arguments}})
                ));
                out_idx += 1;
            }
            frames.push(format!(
                "event: response.completed\ndata: {}\n\n",
                json!({"type":"response.completed","response":resp})
            ));
            frames
        }
        "google-generative-ai" => vec![format!(
            "data: {}\n\n",
            encode_ir_to_response("google-generative-ai", ir)
        )],
        _ => {
            let created = chrono::Utc::now().timestamp();
            let mut delta = json!({"role": "assistant"});
            if !ir.text.is_empty() {
                delta["content"] = json!(ir.text);
            }
            if !ir.reasoning.is_empty() {
                delta["reasoning_content"] = json!(ir.reasoning);
            }
            if !ir.tool_calls.is_empty() {
                delta["tool_calls"] = Value::Array(
                    ir.tool_calls
                        .iter()
                        .enumerate()
                        .map(|(i, tc)| {
                            json!({
                                "index": i, "id": tc.id, "type": "function",
                                "function": {"name": tc.name, "arguments": tc.arguments}
                            })
                        })
                        .collect(),
                );
            }
            let finish = match ir.stop_reason.as_str() {
                "tool_use" => "tool_calls",
                "max_tokens" => "length",
                _ => "stop",
            };
            let total_in = ir.usage.input_tokens + ir.usage.cache_read_tokens;
            let mut usage = json!({
                "prompt_tokens": total_in,
                "completion_tokens": ir.usage.output_tokens,
                "total_tokens": total_in + ir.usage.output_tokens
            });
            if ir.usage.cache_read_tokens > 0 {
                usage["prompt_tokens_details"] =
                    json!({"cached_tokens": ir.usage.cache_read_tokens});
            }
            vec![
                format!(
                    "data: {}\n\n",
                    json!({"id":ir.id,"object":"chat.completion.chunk","created":created,"model":ir.model,"choices":[{"index":0,"delta":delta,"finish_reason":null}]})
                ),
                format!(
                    "data: {}\n\n",
                    json!({
                        "id":ir.id,"object":"chat.completion.chunk","created":created,"model":ir.model,
                        "choices":[{"index":0,"delta":{},"finish_reason":finish}],
                        "usage": usage
                    })
                ),
                "data: [DONE]\n\n".into(),
            ]
        }
    }
}

pub fn sniff_usage_from_sse_payload(protocol: &str, payload: &str, acc: &mut IrUsage) {
    let payload = payload.trim();
    if payload.is_empty() || payload == "[DONE]" {
        return;
    }
    let Ok(obj) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    match protocol {
        "anthropic-messages" => {
            if let Some(u) = obj.pointer("/message/usage").or_else(|| obj.get("usage")) {
                if let Some(i) = u.get("input_tokens").and_then(Value::as_i64) {
                    acc.input_tokens = acc.input_tokens.max(i);
                }
                if let Some(o) = u.get("output_tokens").and_then(Value::as_i64) {
                    acc.output_tokens = acc.output_tokens.max(o);
                }
                if let Some(cr) = u.get("cache_read_input_tokens").and_then(Value::as_i64) {
                    acc.cache_read_tokens = acc.cache_read_tokens.max(cr);
                }
                if let Some(cw) = u.get("cache_creation_input_tokens").and_then(Value::as_i64) {
                    acc.cache_write_tokens = acc.cache_write_tokens.max(cw);
                }
            }
        }
        "google-generative-ai" => {
            if let Some(um) = obj.get("usageMetadata") {
                let prev_cached = acc.cache_read_tokens;
                if let Some(cr) = um.get("cachedContentTokenCount").and_then(Value::as_i64) {
                    acc.cache_read_tokens = acc.cache_read_tokens.max(cr.max(0));
                }
                if let Some(i) = um.get("promptTokenCount").and_then(Value::as_i64) {
                    if i > 0 {
                        let uncached = i.saturating_sub(acc.cache_read_tokens).max(0);
                        if acc.cache_read_tokens > prev_cached {
                            acc.input_tokens = uncached;
                        } else {
                            acc.input_tokens = acc.input_tokens.max(uncached);
                        }
                    }
                }
                let cand = um.get("candidatesTokenCount").and_then(Value::as_i64);
                let thoughts = um.get("thoughtsTokenCount").and_then(Value::as_i64);
                if cand.is_some() || thoughts.is_some() {
                    let total_out = cand
                        .unwrap_or(0)
                        .max(0)
                        .saturating_add(thoughts.unwrap_or(0).max(0));
                    acc.output_tokens = acc.output_tokens.max(total_out);
                }
            }
        }
        _ => {
            let u = obj.get("usage").or_else(|| obj.pointer("/response/usage"));
            if let Some(u) = u {
                let prev_cached = acc.cache_read_tokens;
                let cached = u
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .or_else(|| u.pointer("/input_tokens_details/cached_tokens"))
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                if cached > 0 {
                    acc.cache_read_tokens = acc.cache_read_tokens.max(cached);
                }
                if let Some(i) = u
                    .get("prompt_tokens")
                    .or_else(|| u.get("input_tokens"))
                    .and_then(Value::as_i64)
                {
                    // 严防尾包携带 prompt_tokens: 0 覆盖前帧已采集的非零输入 Token
                    if i > 0 {
                        let uncached = i.saturating_sub(acc.cache_read_tokens).max(0);
                        if acc.cache_read_tokens > prev_cached {
                            acc.input_tokens = uncached;
                        } else {
                            acc.input_tokens = acc.input_tokens.max(uncached);
                        }
                    }
                }
                if let Some(o) = u
                    .get("completion_tokens")
                    .or_else(|| u.get("output_tokens"))
                    .and_then(Value::as_i64)
                {
                    acc.output_tokens = acc.output_tokens.max(o);
                }
            }
        }
    }
}

#[allow(dead_code)]
pub fn sniff_usage_from_sse_chunk(protocol: &str, chunk_text: &str, acc: &mut IrUsage) {
    let mut data_lines: Vec<String> = Vec::new();
    for raw_line in chunk_text.lines() {
        let trimmed = raw_line.trim_end_matches('\r');
        if trimmed.trim().is_empty() {
            if !data_lines.is_empty() {
                let joined = data_lines.join("\n");
                data_lines.clear();
                sniff_usage_from_sse_payload(protocol, &joined, acc);
            }
            continue;
        }
        if trimmed.starts_with(':') {
            continue;
        }
        if let Some(rest) = trimmed.trim_start().strip_prefix("data:") {
            let part = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(part.to_string());
        }
    }
    if !data_lines.is_empty() {
        let joined = data_lines.join("\n");
        sniff_usage_from_sse_payload(protocol, &joined, acc);
    }
}

/// 跨 TCP 分片的行缓冲 SSE Usage 嗅探器（避免 `data: {...}` 被截断或跨行拆包丢失统计）
#[derive(Debug, Default)]
pub struct SseUsageSniffer {
    protocol: String,
    utf8: Utf8StreamDecoder,
    line_buf: String,
    data_lines: Vec<String>,
    pub usage: IrUsage,
}

impl SseUsageSniffer {
    pub fn new(protocol: &str) -> Self {
        Self {
            protocol: protocol.to_string(),
            utf8: Utf8StreamDecoder::new(),
            line_buf: String::new(),
            data_lines: Vec::new(),
            usage: IrUsage::default(),
        }
    }

    fn process_line(&mut self, raw_line: &str) {
        let line = raw_line.trim_end_matches('\r');
        if line.trim().is_empty() {
            if !self.data_lines.is_empty() {
                let joined = self.data_lines.join("\n");
                self.data_lines.clear();
                sniff_usage_from_sse_payload(&self.protocol, &joined, &mut self.usage);
            }
            return;
        }
        if line.starts_with(':') {
            return;
        }
        if let Some(rest) = line.trim_start().strip_prefix("data:") {
            let part = rest.strip_prefix(' ').unwrap_or(rest);
            self.data_lines.push(part.to_string());
        }
    }

    pub fn push_bytes(&mut self, bytes: &[u8]) {
        let text = self.utf8.push(bytes);
        if text.is_empty() {
            return;
        }
        self.line_buf.push_str(&text);
        while let Some(pos) = self.line_buf.find('\n') {
            let line = self.line_buf[..pos].trim_end_matches('\r').to_string();
            self.line_buf.drain(..=pos);
            self.process_line(&line);
        }
    }

    pub fn finish(&mut self) {
        let tail = self.utf8.finish();
        if !tail.is_empty() {
            self.line_buf.push_str(&tail);
        }
        if !self.line_buf.trim().is_empty() {
            let rem = std::mem::take(&mut self.line_buf);
            self.process_line(&rem);
        }
        if !self.data_lines.is_empty() {
            let joined = self.data_lines.join("\n");
            self.data_lines.clear();
            sniff_usage_from_sse_payload(&self.protocol, &joined, &mut self.usage);
        }
    }
}

#[derive(Debug, Clone)]
enum IrStreamEvent {
    Start {
        model: String,
    },
    ThinkingDelta(String),
    TextDelta(String),
    ToolCallStart {
        slot: usize,
        id: String,
        name: String,
    },
    ToolCallArgsDelta {
        slot: usize,
        delta: String,
    },
    Finish {
        stop_reason: String,
    },
    Error(String),
}

#[derive(Debug, Clone)]
struct OpenBlock {
    kind: BlockKind,
    index: usize,
    slot: Option<usize>,
    closed: bool,
    name: String,
    args: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BlockKind {
    Thinking,
    Text,
    ToolUse,
}

/// 统一实时跨协议 SSE 翻译器（支持全部 4x3 = 12 组跨协议实时流式输出）
pub struct CrossProtocolSseTranslator {
    upstream_proto: String,
    inbound_proto: String,
    model: String,
    msg_id: String,
    created: i64,
    utf8: Utf8StreamDecoder,
    line_buf: String,
    current_event: String,
    data_lines: Vec<String>,
    started: bool,
    finished: bool,
    stop_reason: String,
    pub usage: IrUsage,
    pub stream_error: Option<String>,
    // 上游解码跟踪
    up_tool_map: HashMap<String, usize>,
    up_tool_has_args: std::collections::HashSet<usize>,
    next_up_slot: usize,
    saw_tool_call: bool,
    // 下游编码跟踪
    next_block_index: usize,
    active_block: Option<OpenBlock>,
    down_tool_blocks: BTreeMap<usize, OpenBlock>,
    accumulated_text: String,
    accumulated_reasoning: String,
    // OpenAI Chat 下游首帧标记
    oai_role_sent: bool,
    // Responses 下游 item id
    resp_reasoning_item_id: String,
    resp_reasoning_idx: Option<usize>,
    resp_text_item_id: String,
    resp_text_idx: Option<usize>,
    resp_tool_items: BTreeMap<usize, (usize, String, String, String)>,
    // Gemini 下游是否已发过非空零件（避免收尾帧发出空 parts: []）
    gemini_emitted_part: bool,
}

impl CrossProtocolSseTranslator {
    pub fn new(upstream_proto: &str, inbound_proto: &str, model: String) -> Self {
        Self {
            upstream_proto: upstream_proto.to_string(),
            inbound_proto: inbound_proto.to_string(),
            model,
            msg_id: rand_id("msg"),
            created: chrono::Utc::now().timestamp(),
            utf8: Utf8StreamDecoder::new(),
            line_buf: String::new(),
            current_event: String::new(),
            data_lines: Vec::new(),
            started: false,
            finished: false,
            stop_reason: "end_turn".into(),
            usage: IrUsage::default(),
            stream_error: None,
            up_tool_map: HashMap::new(),
            up_tool_has_args: std::collections::HashSet::new(),
            next_up_slot: 0,
            saw_tool_call: false,
            next_block_index: 0,
            active_block: None,
            down_tool_blocks: BTreeMap::new(),
            accumulated_text: String::new(),
            accumulated_reasoning: String::new(),
            oai_role_sent: false,
            resp_reasoning_item_id: rand_id("rs"),
            resp_reasoning_idx: None,
            resp_text_item_id: rand_id("msg"),
            resp_text_idx: None,
            resp_tool_items: BTreeMap::new(),
            gemini_emitted_part: false,
        }
    }

    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<String> {
        let text = self.utf8.push(bytes);
        if text.is_empty() {
            return Vec::new();
        }
        self.push(&text)
    }

    pub fn push(&mut self, chunk: &str) -> Vec<String> {
        self.line_buf.push_str(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.line_buf.find('\n') {
            let line = self.line_buf[..pos].trim_end_matches('\r').to_string();
            self.line_buf.drain(..=pos);
            self.process_line(&line, &mut out);
        }
        out
    }

    pub fn finish(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        let tail = self.utf8.finish();
        if !tail.is_empty() {
            self.line_buf.push_str(&tail);
        }
        if !self.line_buf.trim().is_empty() {
            let rem = std::mem::take(&mut self.line_buf);
            self.process_line(&rem, &mut out);
        }
        if !self.data_lines.is_empty() {
            let joined = self.data_lines.join("\n");
            self.data_lines.clear();
            self.dispatch_sse_event(&joined, &mut out);
            self.current_event.clear();
        }
        if self.finished {
            return out;
        }
        self.finished = true;
        self.emit_finish(&mut out);
        out
    }

    fn process_line(&mut self, raw_line: &str, out: &mut Vec<String>) {
        if self.finished {
            return;
        }
        let line = raw_line.trim_end_matches('\r');
        // WHATWG SSE 规范：空行触发事件派发，拼接同事件内的多行 data:
        if line.trim().is_empty() {
            if !self.data_lines.is_empty() {
                let joined = self.data_lines.join("\n");
                self.data_lines.clear();
                self.dispatch_sse_event(&joined, out);
            }
            self.current_event.clear();
            return;
        }
        // SSE 注释行（如 `: keepalive`）按规范忽略
        if line.starts_with(':') {
            return;
        }
        let trimmed = line.trim_start();
        if let Some(ev) = trimmed.strip_prefix("event:") {
            self.current_event = ev.trim().to_string();
            return;
        }
        if let Some(rest) = trimmed.strip_prefix("data:") {
            let part = rest.strip_prefix(' ').unwrap_or(rest);
            self.data_lines.push(part.to_string());
        }
    }

    fn dispatch_sse_event(&mut self, raw_data: &str, out: &mut Vec<String>) {
        if self.finished {
            return;
        }
        let data = raw_data.trim();
        if data.is_empty() || data == "[DONE]" {
            return;
        }
        // 更新统一用量统计
        sniff_usage_from_sse_payload(&self.upstream_proto, data, &mut self.usage);

        let Ok(obj) = serde_json::from_str::<Value>(data) else {
            return;
        };

        // 透传上游中途 SSE error / response.failed 事件，绝不静默吞掉输出伪 200
        let ev_name = obj
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(&self.current_event);
        if ev_name == "error" || ev_name == "response.failed" {
            let raw_msg = obj
                .pointer("/error/message")
                .or_else(|| obj.pointer("/response/error/message"))
                .or_else(|| obj.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("upstream stream error");
            let clean = super::rectifier::sanitize_error_text(raw_msg)
                .chars()
                .take(240)
                .collect();
            self.encode_downstream_event(IrStreamEvent::Error(clean), out);
            return;
        }
        if let Some(fake_err) = super::rectifier::detect_fake_200_error(data) {
            self.encode_downstream_event(IrStreamEvent::Error(fake_err), out);
            return;
        }

        let events = self.decode_upstream_event(&obj);
        for ev in events {
            if self.finished {
                break;
            }
            self.encode_downstream_event(ev, out);
        }
    }

    fn alloc_up_slot(&mut self, key: String) -> usize {
        if let Some(&slot) = self.up_tool_map.get(&key) {
            slot
        } else {
            let slot = self.next_up_slot;
            self.next_up_slot += 1;
            self.up_tool_map.insert(key, slot);
            slot
        }
    }

    fn decode_upstream_event(&mut self, obj: &Value) -> Vec<IrStreamEvent> {
        let mut events = Vec::new();
        match self.upstream_proto.as_str() {
            "anthropic-messages" => {
                let etype = obj
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or(&self.current_event);
                match etype {
                    "message_start" => {
                        let m = obj
                            .pointer("/message/model")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        events.push(IrStreamEvent::Start { model: m });
                    }
                    "content_block_start" => {
                        let idx = obj.get("index").and_then(Value::as_u64).unwrap_or(0);
                        if let Some(cb) = obj.get("content_block") {
                            if cb.get("type").and_then(Value::as_str) == Some("tool_use") {
                                self.saw_tool_call = true;
                                let slot = self.alloc_up_slot(format!("anth_{idx}"));
                                let id = cb
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| rand_id("call"));
                                let name = cb
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                events.push(IrStreamEvent::ToolCallStart { slot, id, name });
                                // 若兼容层直接在 content_block_start.content_block.input 塞入完整参数（不发 delta），立即提取
                                if let Some(inp) = cb.get("input") {
                                    let non_empty = match inp {
                                        Value::Object(map) => !map.is_empty(),
                                        Value::String(s) => {
                                            !s.trim().is_empty() && s.trim() != "{}"
                                        }
                                        Value::Null => false,
                                        _ => true,
                                    };
                                    if non_empty {
                                        let delta = match inp {
                                            Value::String(s) => s.clone(),
                                            other => other.to_string(),
                                        };
                                        self.up_tool_has_args.insert(slot);
                                        events
                                            .push(IrStreamEvent::ToolCallArgsDelta { slot, delta });
                                    }
                                }
                            }
                        }
                    }
                    "content_block_delta" => {
                        let idx = obj.get("index").and_then(Value::as_u64).unwrap_or(0);
                        if let Some(delta) = obj.get("delta") {
                            match delta.get("type").and_then(Value::as_str) {
                                Some("thinking_delta") => {
                                    if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                        if !t.is_empty() {
                                            events
                                                .push(IrStreamEvent::ThinkingDelta(t.to_string()));
                                        }
                                    }
                                }
                                Some("text_delta") => {
                                    if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                        if !t.is_empty() {
                                            events.push(IrStreamEvent::TextDelta(t.to_string()));
                                        }
                                    }
                                }
                                Some("input_json_delta") => {
                                    if let Some(pj) =
                                        delta.get("partial_json").and_then(Value::as_str)
                                    {
                                        if !pj.is_empty() {
                                            let slot = self.alloc_up_slot(format!("anth_{idx}"));
                                            self.up_tool_has_args.insert(slot);
                                            events.push(IrStreamEvent::ToolCallArgsDelta {
                                                slot,
                                                delta: pj.to_string(),
                                            });
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "content_block_stop" => {
                        let idx = obj.get("index").and_then(Value::as_u64).unwrap_or(0);
                        if let Some(&slot) = self.up_tool_map.get(&format!("anth_{idx}")) {
                            if !self.up_tool_has_args.contains(&slot) {
                                self.up_tool_has_args.insert(slot);
                                events.push(IrStreamEvent::ToolCallArgsDelta {
                                    slot,
                                    delta: "{}".into(),
                                });
                            }
                        }
                    }
                    "message_delta" => {
                        if let Some(sr) = obj.pointer("/delta/stop_reason").and_then(Value::as_str)
                        {
                            let mapped = match sr {
                                "tool_use" => "tool_use",
                                "max_tokens" => "max_tokens",
                                _ => "end_turn",
                            };
                            events.push(IrStreamEvent::Finish {
                                stop_reason: mapped.into(),
                            });
                        }
                    }
                    _ => {}
                }
            }
            "openai-responses" => {
                let etype = obj
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or(&self.current_event);
                match etype {
                    "response.created" | "response.in_progress" => {
                        let m = obj
                            .pointer("/response/model")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        events.push(IrStreamEvent::Start { model: m });
                    }
                    "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                        if let Some(d) = obj.get("delta").and_then(Value::as_str) {
                            if !d.is_empty() {
                                events.push(IrStreamEvent::ThinkingDelta(d.to_string()));
                            }
                        }
                    }
                    "response.output_text.delta" => {
                        if let Some(d) = obj.get("delta").and_then(Value::as_str) {
                            if !d.is_empty() {
                                events.push(IrStreamEvent::TextDelta(d.to_string()));
                            }
                        }
                    }
                    "response.output_item.added" => {
                        if let Some(item) = obj.get("item") {
                            if item.get("type").and_then(Value::as_str) == Some("function_call") {
                                self.saw_tool_call = true;
                                let key = item
                                    .get("id")
                                    .or_else(|| item.get("call_id"))
                                    .and_then(Value::as_str)
                                    .map(|s| format!("resp_{s}"))
                                    .unwrap_or_else(|| {
                                        format!(
                                            "resp_idx_{}",
                                            obj.get("output_index")
                                                .and_then(Value::as_u64)
                                                .unwrap_or(0)
                                        )
                                    });
                                let slot = self.alloc_up_slot(key);
                                let id = item
                                    .get("call_id")
                                    .or_else(|| item.get("id"))
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| rand_id("call"));
                                let name = item
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                events.push(IrStreamEvent::ToolCallStart { slot, id, name });
                                if let Some(args) = item
                                    .get("arguments")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    self.up_tool_has_args.insert(slot);
                                    events.push(IrStreamEvent::ToolCallArgsDelta {
                                        slot,
                                        delta: args.to_string(),
                                    });
                                }
                            }
                        }
                    }
                    "response.function_call_arguments.delta" => {
                        if let Some(d) = obj.get("delta").and_then(Value::as_str) {
                            if !d.is_empty() {
                                let key = obj
                                    .get("item_id")
                                    .or_else(|| obj.get("call_id"))
                                    .and_then(Value::as_str)
                                    .map(|s| format!("resp_{s}"))
                                    .unwrap_or_else(|| {
                                        format!(
                                            "resp_idx_{}",
                                            obj.get("output_index")
                                                .and_then(Value::as_u64)
                                                .unwrap_or(0)
                                        )
                                    });
                                let slot = self.alloc_up_slot(key);
                                self.up_tool_has_args.insert(slot);
                                events.push(IrStreamEvent::ToolCallArgsDelta {
                                    slot,
                                    delta: d.to_string(),
                                });
                            }
                        }
                    }
                    "response.function_call_arguments.done" => {
                        if let Some(args) = obj
                            .get("arguments")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                        {
                            let key = obj
                                .get("item_id")
                                .or_else(|| obj.get("call_id"))
                                .and_then(Value::as_str)
                                .map(|s| format!("resp_{s}"))
                                .unwrap_or_else(|| {
                                    format!(
                                        "resp_idx_{}",
                                        obj.get("output_index")
                                            .and_then(Value::as_u64)
                                            .unwrap_or(0)
                                    )
                                });
                            let slot = self.alloc_up_slot(key);
                            if !self.up_tool_has_args.contains(&slot) {
                                self.up_tool_has_args.insert(slot);
                                events.push(IrStreamEvent::ToolCallArgsDelta {
                                    slot,
                                    delta: args.to_string(),
                                });
                            }
                        }
                    }
                    "response.output_item.done" => {
                        if let Some(item) = obj.get("item") {
                            if item.get("type").and_then(Value::as_str) == Some("function_call") {
                                if let Some(args) = item
                                    .get("arguments")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    let key = item
                                        .get("id")
                                        .or_else(|| item.get("call_id"))
                                        .and_then(Value::as_str)
                                        .map(|s| format!("resp_{s}"))
                                        .unwrap_or_else(|| {
                                            format!(
                                                "resp_idx_{}",
                                                obj.get("output_index")
                                                    .and_then(Value::as_u64)
                                                    .unwrap_or(0)
                                            )
                                        });
                                    let slot = self.alloc_up_slot(key);
                                    if !self.up_tool_has_args.contains(&slot) {
                                        self.up_tool_has_args.insert(slot);
                                        events.push(IrStreamEvent::ToolCallArgsDelta {
                                            slot,
                                            delta: args.to_string(),
                                        });
                                    }
                                }
                            }
                        }
                    }
                    "response.completed" => {
                        let reason = if self.saw_tool_call {
                            "tool_use"
                        } else if obj
                            .pointer("/response/incomplete_details/reason")
                            .and_then(Value::as_str)
                            == Some("max_output_tokens")
                        {
                            "max_tokens"
                        } else {
                            "end_turn"
                        };
                        events.push(IrStreamEvent::Finish {
                            stop_reason: reason.into(),
                        });
                    }
                    _ => {}
                }
            }
            "google-generative-ai" => {
                let m = obj
                    .get("modelVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if !self.started {
                    events.push(IrStreamEvent::Start { model: m });
                }
                if let Some(parts) = obj
                    .pointer("/candidates/0/content/parts")
                    .and_then(Value::as_array)
                {
                    for p in parts {
                        if p.get("thought").and_then(Value::as_bool) == Some(true) {
                            if let Some(t) = p.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    events.push(IrStreamEvent::ThinkingDelta(t.to_string()));
                                }
                            }
                        } else if let Some(t) = p.get("text").and_then(Value::as_str) {
                            if !t.is_empty() {
                                events.push(IrStreamEvent::TextDelta(t.to_string()));
                            }
                        } else if let Some(fc) = p.get("functionCall") {
                            self.saw_tool_call = true;
                            let seq = self.next_up_slot;
                            let slot = self.alloc_up_slot(format!("gem_fc_{seq}"));
                            let name = fc
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let id = rand_id("call");
                            let args = fc
                                .get("args")
                                .map(Value::to_string)
                                .unwrap_or_else(|| "{}".into());
                            events.push(IrStreamEvent::ToolCallStart { slot, id, name });
                            events.push(IrStreamEvent::ToolCallArgsDelta { slot, delta: args });
                        }
                    }
                }
                if let Some(fr) = obj
                    .pointer("/candidates/0/finishReason")
                    .and_then(Value::as_str)
                {
                    let reason = if self.saw_tool_call {
                        "tool_use"
                    } else if fr == "MAX_TOKENS" {
                        "max_tokens"
                    } else {
                        "end_turn"
                    };
                    events.push(IrStreamEvent::Finish {
                        stop_reason: reason.into(),
                    });
                }
            }
            _ => {
                // openai-completions
                let m = obj
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if !self.started {
                    events.push(IrStreamEvent::Start { model: m });
                }
                if let Some(choice) = obj.pointer("/choices/0") {
                    let delta = choice.get("delta").unwrap_or(&Value::Null);
                    if let Some(rc) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        events.push(IrStreamEvent::ThinkingDelta(rc.to_string()));
                    }
                    if let Some(txt) = delta
                        .get("content")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        events.push(IrStreamEvent::TextDelta(txt.to_string()));
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                        self.saw_tool_call = true;
                        for tc in tcs {
                            let tc_idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0);
                            let key = format!("oai_{tc_idx}");
                            let is_new = !self.up_tool_map.contains_key(&key);
                            let slot = self.alloc_up_slot(key);
                            if is_new {
                                let id = tc
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or_else(|| rand_id("toolu"));
                                let name = tc
                                    .pointer("/function/name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                events.push(IrStreamEvent::ToolCallStart { slot, id, name });
                            }
                            if let Some(args) = tc
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                events.push(IrStreamEvent::ToolCallArgsDelta {
                                    slot,
                                    delta: args.to_string(),
                                });
                            }
                        }
                    }
                    if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
                        let mapped = match fr {
                            "tool_calls" => "tool_use",
                            "length" => "max_tokens",
                            _ => "end_turn",
                        };
                        events.push(IrStreamEvent::Finish {
                            stop_reason: mapped.into(),
                        });
                    }
                }
            }
        }
        events
    }

    fn ensure_started(&mut self, hinted_model: &str, out: &mut Vec<String>) {
        if self.started {
            return;
        }
        self.started = true;
        if self.model.is_empty() && !hinted_model.is_empty() {
            self.model = hinted_model.to_string();
        }
        match self.inbound_proto.as_str() {
            "anthropic-messages" => {
                let mut u = json!({"input_tokens": self.usage.input_tokens, "output_tokens": 0});
                if self.usage.cache_read_tokens > 0 {
                    u["cache_read_input_tokens"] = json!(self.usage.cache_read_tokens);
                }
                if self.usage.cache_write_tokens > 0 {
                    u["cache_creation_input_tokens"] = json!(self.usage.cache_write_tokens);
                }
                out.push(format!(
                    "event: message_start\ndata: {}\n\n",
                    json!({
                        "type": "message_start",
                        "message": {
                            "id": self.msg_id, "type": "message", "role": "assistant", "model": self.model,
                            "content": [], "stop_reason": null, "stop_sequence": null,
                            "usage": u
                        }
                    })
                ));
            }
            "openai-responses" => {
                out.push(format!(
                    "event: response.created\ndata: {}\n\n",
                    json!({"type":"response.created","response":{"id":self.msg_id,"object":"response","status":"in_progress","model":self.model,"output":[]}})
                ));
            }
            _ => {}
        }
    }

    fn close_active_anthropic_block(&mut self, out: &mut Vec<String>) {
        if let Some(blk) = self.active_block.take() {
            if let Some(slot) = blk.slot {
                if let Some(tb) = self.down_tool_blocks.get_mut(&slot) {
                    tb.closed = true;
                }
            }
            out.push(format!(
                "event: content_block_stop\ndata: {}\n\n",
                json!({"type":"content_block_stop","index":blk.index})
            ));
        }
    }

    fn encode_downstream_event(&mut self, ev: IrStreamEvent, out: &mut Vec<String>) {
        match ev {
            IrStreamEvent::Start { model } => {
                self.ensure_started(&model, out);
            }
            IrStreamEvent::ThinkingDelta(txt) => {
                self.ensure_started("", out);
                self.accumulated_reasoning.push_str(&txt);
                match self.inbound_proto.as_str() {
                    "anthropic-messages" => {
                        let need_open = self
                            .active_block
                            .as_ref()
                            .is_none_or(|b| b.kind != BlockKind::Thinking);
                        if need_open {
                            self.close_active_anthropic_block(out);
                            let idx = self.next_block_index;
                            self.next_block_index += 1;
                            self.active_block = Some(OpenBlock {
                                kind: BlockKind::Thinking,
                                index: idx,
                                slot: None,
                                closed: false,
                                name: String::new(),
                                args: String::new(),
                            });
                            out.push(format!(
                                "event: content_block_start\ndata: {}\n\n",
                                json!({"type":"content_block_start","index":idx,"content_block":{"type":"thinking","thinking":""}})
                            ));
                        }
                        if let Some(blk) = &self.active_block {
                            out.push(format!(
                                "event: content_block_delta\ndata: {}\n\n",
                                json!({"type":"content_block_delta","index":blk.index,"delta":{"type":"thinking_delta","thinking":txt}})
                            ));
                        }
                    }
                    "openai-completions" => {
                        let mut delta = json!({"reasoning_content": txt});
                        if !self.oai_role_sent {
                            delta["role"] = json!("assistant");
                            self.oai_role_sent = true;
                        }
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"id":self.msg_id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[{"index":0,"delta":delta,"finish_reason":null}]})
                        ));
                    }
                    "openai-responses" => {
                        let out_idx = match self.resp_reasoning_idx {
                            Some(i) => i,
                            None => {
                                let i = self.next_block_index;
                                self.next_block_index += 1;
                                self.resp_reasoning_idx = Some(i);
                                out.push(format!(
                                    "event: response.output_item.added\ndata: {}\n\n",
                                    json!({"type":"response.output_item.added","output_index":i,"item":{"id":self.resp_reasoning_item_id,"type":"reasoning","status":"in_progress","summary":[]}})
                                ));
                                i
                            }
                        };
                        out.push(format!(
                            "event: response.reasoning_summary_text.delta\ndata: {}\n\n",
                            json!({"type":"response.reasoning_summary_text.delta","item_id":self.resp_reasoning_item_id,"output_index":out_idx,"summary_index":0,"delta":txt})
                        ));
                    }
                    "google-generative-ai" => {
                        self.gemini_emitted_part = true;
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{"thought":true,"text":txt}]}}]})
                        ));
                    }
                    _ => {}
                }
            }
            IrStreamEvent::TextDelta(txt) => {
                self.ensure_started("", out);
                self.accumulated_text.push_str(&txt);
                match self.inbound_proto.as_str() {
                    "anthropic-messages" => {
                        let need_open = self
                            .active_block
                            .as_ref()
                            .is_none_or(|b| b.kind != BlockKind::Text);
                        if need_open {
                            self.close_active_anthropic_block(out);
                            let idx = self.next_block_index;
                            self.next_block_index += 1;
                            self.active_block = Some(OpenBlock {
                                kind: BlockKind::Text,
                                index: idx,
                                slot: None,
                                closed: false,
                                name: String::new(),
                                args: String::new(),
                            });
                            out.push(format!(
                                "event: content_block_start\ndata: {}\n\n",
                                json!({"type":"content_block_start","index":idx,"content_block":{"type":"text","text":""}})
                            ));
                        }
                        if let Some(blk) = &self.active_block {
                            out.push(format!(
                                "event: content_block_delta\ndata: {}\n\n",
                                json!({"type":"content_block_delta","index":blk.index,"delta":{"type":"text_delta","text":txt}})
                            ));
                        }
                    }
                    "openai-completions" => {
                        let mut delta = json!({"content": txt});
                        if !self.oai_role_sent {
                            delta["role"] = json!("assistant");
                            self.oai_role_sent = true;
                        }
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"id":self.msg_id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[{"index":0,"delta":delta,"finish_reason":null}]})
                        ));
                    }
                    "openai-responses" => {
                        let out_idx = match self.resp_text_idx {
                            Some(i) => i,
                            None => {
                                let i = self.next_block_index;
                                self.next_block_index += 1;
                                self.resp_text_idx = Some(i);
                                out.push(format!(
                                    "event: response.output_item.added\ndata: {}\n\n",
                                    json!({"type":"response.output_item.added","output_index":i,"item":{"id":self.resp_text_item_id,"type":"message","status":"in_progress","role":"assistant","content":[]}})
                                ));
                                i
                            }
                        };
                        out.push(format!(
                            "event: response.output_text.delta\ndata: {}\n\n",
                            json!({"type":"response.output_text.delta","item_id":self.resp_text_item_id,"output_index":out_idx,"content_index":0,"delta":txt})
                        ));
                    }
                    "google-generative-ai" => {
                        self.gemini_emitted_part = true;
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":txt}]}}]})
                        ));
                    }
                    _ => {}
                }
            }
            IrStreamEvent::ToolCallStart { slot, id, name } => {
                self.ensure_started("", out);
                let safe_id = if id.trim().is_empty() {
                    rand_id("fc")
                } else {
                    id
                };
                match self.inbound_proto.as_str() {
                    "anthropic-messages" => {
                        // 按 Anthropic 流式块顺序规范，开启新工具块前必须先闭合前一个活跃块（含上一工具块）
                        self.close_active_anthropic_block(out);
                        if !self.down_tool_blocks.contains_key(&slot) {
                            let idx = self.next_block_index;
                            self.next_block_index += 1;
                            let blk = OpenBlock {
                                kind: BlockKind::ToolUse,
                                index: idx,
                                slot: Some(slot),
                                closed: false,
                                name: name.clone(),
                                args: String::new(),
                            };
                            self.down_tool_blocks.insert(slot, blk.clone());
                            self.active_block = Some(blk);
                            out.push(format!(
                                "event: content_block_start\ndata: {}\n\n",
                                json!({"type":"content_block_start","index":idx,"content_block":{"type":"tool_use","id":safe_id,"name":name,"input":{}}})
                            ));
                        }
                    }
                    "openai-completions" => {
                        let mut delta = json!({
                            "tool_calls": [{
                                "index": slot,
                                "id": safe_id,
                                "type": "function",
                                "function": {"name": name, "arguments": ""}
                            }]
                        });
                        if !self.oai_role_sent {
                            delta["role"] = json!("assistant");
                            self.oai_role_sent = true;
                        }
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"id":self.msg_id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[{"index":0,"delta":delta,"finish_reason":null}]})
                        ));
                    }
                    "openai-responses" => {
                        let out_idx = self.next_block_index;
                        self.next_block_index += 1;
                        self.resp_tool_items.insert(
                            slot,
                            (out_idx, safe_id.clone(), name.clone(), String::new()),
                        );
                        out.push(format!(
                            "event: response.output_item.added\ndata: {}\n\n",
                            json!({"type":"response.output_item.added","output_index":out_idx,"item":{"id":safe_id,"type":"function_call","status":"in_progress","call_id":safe_id,"name":name,"arguments":""}})
                        ));
                    }
                    "google-generative-ai" => {
                        self.down_tool_blocks.insert(
                            slot,
                            OpenBlock {
                                kind: BlockKind::ToolUse,
                                index: slot,
                                slot: Some(slot),
                                closed: false,
                                name,
                                args: String::new(),
                            },
                        );
                    }
                    _ => {}
                }
            }
            IrStreamEvent::ToolCallArgsDelta { slot, delta } => {
                self.ensure_started("", out);
                match self.inbound_proto.as_str() {
                    "anthropic-messages" => {
                        if let Some(blk) = self.down_tool_blocks.get(&slot) {
                            if !blk.closed {
                                out.push(format!(
                                    "event: content_block_delta\ndata: {}\n\n",
                                    json!({"type":"content_block_delta","index":blk.index,"delta":{"type":"input_json_delta","partial_json":delta}})
                                ));
                            }
                        }
                    }
                    "openai-completions" => {
                        let d = json!({
                            "tool_calls": [{
                                "index": slot,
                                "function": {"arguments": delta}
                            }]
                        });
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"id":self.msg_id,"object":"chat.completion.chunk","created":self.created,"model":self.model,"choices":[{"index":0,"delta":d,"finish_reason":null}]})
                        ));
                    }
                    "openai-responses" => {
                        if let Some((out_idx, item_id, _, acc_args)) =
                            self.resp_tool_items.get_mut(&slot)
                        {
                            acc_args.push_str(&delta);
                            out.push(format!(
                                "event: response.function_call_arguments.delta\ndata: {}\n\n",
                                json!({"type":"response.function_call_arguments.delta","item_id":item_id,"output_index":*out_idx,"delta":delta})
                            ));
                        }
                    }
                    "google-generative-ai" => {
                        if let Some(blk) = self.down_tool_blocks.get_mut(&slot) {
                            blk.args.push_str(&delta);
                        }
                    }
                    _ => {}
                }
            }
            IrStreamEvent::Finish { stop_reason } => {
                self.stop_reason = stop_reason;
            }
            IrStreamEvent::Error(err_msg) => {
                self.stream_error = Some(err_msg.clone());
                self.finished = true;
                self.ensure_started("", out);
                match self.inbound_proto.as_str() {
                    "anthropic-messages" => {
                        self.close_active_anthropic_block(out);
                        out.push(format!(
                            "event: error\ndata: {}\n\n",
                            json!({"type":"error","error":{"type":"api_error","message":err_msg}})
                        ));
                    }
                    "openai-responses" => {
                        out.push(format!(
                            "event: error\ndata: {}\n\n",
                            json!({"type":"error","error":{"code":"upstream_error","message":err_msg}})
                        ));
                    }
                    "google-generative-ai" => {
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"error":{"code":502,"message":err_msg,"status":"INTERNAL"}})
                        ));
                    }
                    _ => {
                        out.push(format!(
                            "data: {}\n\n",
                            json!({"error":{"message":err_msg,"type":"server_error"}})
                        ));
                        out.push("data: [DONE]\n\n".into());
                    }
                }
            }
        }
    }

    fn emit_finish(&mut self, out: &mut Vec<String>) {
        self.ensure_started("", out);
        match self.inbound_proto.as_str() {
            "anthropic-messages" => {
                self.close_active_anthropic_block(out);
                let unclosed: Vec<(usize, usize)> = self
                    .down_tool_blocks
                    .iter()
                    .filter(|(_, b)| !b.closed)
                    .map(|(&slot, b)| (slot, b.index))
                    .collect();
                for (slot, idx) in unclosed {
                    if let Some(b) = self.down_tool_blocks.get_mut(&slot) {
                        b.closed = true;
                    }
                    out.push(format!(
                        "event: content_block_stop\ndata: {}\n\n",
                        json!({"type":"content_block_stop","index":idx})
                    ));
                }
                let mut md_usage = json!({
                    "input_tokens": self.usage.input_tokens,
                    "output_tokens": self.usage.output_tokens,
                });
                if self.usage.cache_read_tokens > 0 {
                    md_usage["cache_read_input_tokens"] = json!(self.usage.cache_read_tokens);
                }
                if self.usage.cache_write_tokens > 0 {
                    md_usage["cache_creation_input_tokens"] = json!(self.usage.cache_write_tokens);
                }
                out.push(format!(
                    "event: message_delta\ndata: {}\n\n",
                    json!({
                        "type":"message_delta",
                        "delta":{"stop_reason":self.stop_reason,"stop_sequence":null},
                        "usage": md_usage
                    })
                ));
                out.push("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".into());
            }
            "openai-responses" => {
                let mut output_by_idx: BTreeMap<usize, Value> = BTreeMap::new();
                if let Some(rs_idx) = self.resp_reasoning_idx {
                    out.push(format!(
                        "event: response.reasoning_summary_text.done\ndata: {}\n\n",
                        json!({"type":"response.reasoning_summary_text.done","item_id":self.resp_reasoning_item_id,"output_index":rs_idx,"summary_index":0,"text":self.accumulated_reasoning})
                    ));
                    let rs_item = json!({
                        "id": self.resp_reasoning_item_id,
                        "type": "reasoning",
                        "status": "completed",
                        "summary": [{"type": "summary_text", "text": self.accumulated_reasoning}]
                    });
                    out.push(format!(
                        "event: response.output_item.done\ndata: {}\n\n",
                        json!({"type":"response.output_item.done","output_index":rs_idx,"item":rs_item})
                    ));
                    output_by_idx.insert(rs_idx, rs_item);
                }
                if let Some(text_idx) = self.resp_text_idx {
                    out.push(format!(
                        "event: response.output_text.done\ndata: {}\n\n",
                        json!({"type":"response.output_text.done","item_id":self.resp_text_item_id,"output_index":text_idx,"content_index":0,"text":self.accumulated_text})
                    ));
                    let msg_item = json!({"id":self.resp_text_item_id,"type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":self.accumulated_text}]});
                    out.push(format!(
                        "event: response.output_item.done\ndata: {}\n\n",
                        json!({"type":"response.output_item.done","output_index":text_idx,"item":msg_item})
                    ));
                    output_by_idx.insert(text_idx, msg_item);
                }
                for (out_idx, item_id, name, args) in self.resp_tool_items.values() {
                    let final_args = if args.is_empty() { "{}" } else { args.as_str() };
                    out.push(format!(
                        "event: response.function_call_arguments.done\ndata: {}\n\n",
                        json!({"type":"response.function_call_arguments.done","item_id":item_id,"output_index":*out_idx,"arguments":final_args})
                    ));
                    let fc_item = json!({"id":item_id,"type":"function_call","status":"completed","call_id":item_id,"name":name,"arguments":final_args});
                    out.push(format!(
                        "event: response.output_item.done\ndata: {}\n\n",
                        json!({"type":"response.output_item.done","output_index":*out_idx,"item":fc_item})
                    ));
                    output_by_idx.insert(*out_idx, fc_item);
                }
                let output: Vec<Value> = output_by_idx.into_values().collect();
                let total_in = self.usage.input_tokens + self.usage.cache_read_tokens;
                let mut usage = json!({
                    "input_tokens": total_in,
                    "output_tokens": self.usage.output_tokens,
                    "total_tokens": total_in + self.usage.output_tokens,
                });
                if self.usage.cache_read_tokens > 0 {
                    usage["input_tokens_details"] =
                        json!({"cached_tokens": self.usage.cache_read_tokens});
                }
                out.push(format!(
                    "event: response.completed\ndata: {}\n\n",
                    json!({
                        "type":"response.completed",
                        "response":{
                            "id":self.msg_id,
                            "object":"response",
                            "status":"completed",
                            "model":self.model,
                            "output_text":self.accumulated_text,
                            "output":output,
                            "usage":usage
                        }
                    })
                ));
            }
            "google-generative-ai" => {
                let mut parts = Vec::new();
                for blk in self.down_tool_blocks.values() {
                    let args: Value = serde_json::from_str(&blk.args).unwrap_or_else(|_| json!({}));
                    parts.push(json!({"functionCall": {"name": blk.name, "args": args}}));
                }
                let total_in = self.usage.input_tokens + self.usage.cache_read_tokens;
                let mut meta = json!({
                    "promptTokenCount": total_in,
                    "candidatesTokenCount": self.usage.output_tokens,
                    "totalTokenCount": total_in + self.usage.output_tokens,
                });
                if self.usage.cache_read_tokens > 0 {
                    meta["cachedContentTokenCount"] = json!(self.usage.cache_read_tokens);
                }
                let finish_reason = if self.stop_reason == "max_tokens" {
                    "MAX_TOKENS"
                } else {
                    "STOP"
                };
                let candidate = if !parts.is_empty() {
                    json!({
                        "index": 0,
                        "content": {"role": "model", "parts": parts},
                        "finishReason": finish_reason
                    })
                } else if !self.gemini_emitted_part {
                    json!({
                        "index": 0,
                        "content": {"role": "model", "parts": [{"text": ""}]},
                        "finishReason": finish_reason
                    })
                } else {
                    json!({
                        "index": 0,
                        "finishReason": finish_reason
                    })
                };
                out.push(format!(
                    "data: {}\n\n",
                    json!({
                        "candidates": [candidate],
                        "usageMetadata": meta
                    })
                ));
            }
            _ => {
                let finish = match self.stop_reason.as_str() {
                    "tool_use" => "tool_calls",
                    "max_tokens" => "length",
                    _ => "stop",
                };
                let total_in = self.usage.input_tokens + self.usage.cache_read_tokens;
                let mut usage = json!({
                    "prompt_tokens": total_in,
                    "completion_tokens": self.usage.output_tokens,
                    "total_tokens": total_in + self.usage.output_tokens,
                });
                if self.usage.cache_read_tokens > 0 {
                    usage["prompt_tokens_details"] =
                        json!({"cached_tokens": self.usage.cache_read_tokens});
                }
                out.push(format!(
                    "data: {}\n\n",
                    json!({
                        "id":self.msg_id,"object":"chat.completion.chunk","created":self.created,"model":self.model,
                        "choices":[{"index":0,"delta":{},"finish_reason":finish}],
                        "usage": usage
                    })
                ));
                out.push("data: [DONE]\n\n".into());
            }
        }
    }
}

/// 向后兼容别名：OpenAI Chat SSE -> Anthropic Messages SSE 实时流翻译器
#[allow(dead_code)]
pub struct OpenAiToAnthropicSseTranslator {
    inner: CrossProtocolSseTranslator,
    pub usage: IrUsage,
}

#[allow(dead_code)]
impl OpenAiToAnthropicSseTranslator {
    pub fn new(model: String) -> Self {
        Self {
            inner: CrossProtocolSseTranslator::new(
                "openai-completions",
                "anthropic-messages",
                model,
            ),
            usage: IrUsage::default(),
        }
    }

    pub fn push(&mut self, chunk: &str) -> Vec<String> {
        let frames = self.inner.push(chunk);
        self.usage = self.inner.usage.clone();
        frames
    }

    pub fn finish(&mut self) -> Vec<String> {
        let frames = self.inner.finish();
        self.usage = self.inner.usage.clone();
        frames
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_shared_golden_wire_codec_fixtures() {
        let raw = include_str!("../../../../../tests/fixtures/switch/wire-codec-cases.json");
        let fixtures: Value = serde_json::from_str(raw).unwrap();

        let tc1 = &fixtures["anthropicToOpenAiChatWithTools"];
        let ir = decode_request_to_ir(
            tc1["inboundProtocol"].as_str().unwrap(),
            &tc1["request"],
            None,
            false,
        );
        let up = encode_ir_to_request(tc1["upstreamProtocol"].as_str().unwrap(), &ir);
        assert_eq!(up["messages"][0]["role"], "system");
        assert_eq!(
            up["messages"][2]["tool_calls"][0]["function"]["name"],
            "read_file"
        );
        assert_eq!(up["messages"][3]["role"], "tool");
        assert_eq!(up["messages"][3]["tool_call_id"], "toolu_01");

        let ir_resp = decode_response_to_ir(
            tc1["upstreamProtocol"].as_str().unwrap(),
            &tc1["upstreamResponse"],
        );
        let cli_resp = encode_ir_to_response(tc1["inboundProtocol"].as_str().unwrap(), &ir_resp);
        assert_eq!(cli_resp["type"], "message");
        assert_eq!(cli_resp["stop_reason"], "tool_use");
        assert_eq!(cli_resp["usage"]["input_tokens"], 120);
        assert_eq!(cli_resp["usage"]["output_tokens"], 45);

        let tc2 = &fixtures["responsesToOpenAiChat"];
        let ir2 = decode_request_to_ir(
            tc2["inboundProtocol"].as_str().unwrap(),
            &tc2["request"],
            None,
            false,
        );
        let up2 = encode_ir_to_request(tc2["upstreamProtocol"].as_str().unwrap(), &ir2);
        assert_eq!(up2["messages"][0]["content"], "Be direct.");
        let resp2 = encode_ir_to_response(
            tc2["inboundProtocol"].as_str().unwrap(),
            &decode_response_to_ir(
                tc2["upstreamProtocol"].as_str().unwrap(),
                &tc2["upstreamResponse"],
            ),
        );
        assert_eq!(resp2["output_text"], "Fixed.");
    }

    #[test]
    fn handles_gemini_tool_names_responses_reasoning_utf8_and_cache_tokens() {
        // 1. OpenAI 多 tool_call -> Gemini functionResponse 真实名称
        let oai = json!({
            "model": "gemini-2.5-pro",
            "messages": [
                {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [
                        { "id": "call_a", "type": "function", "function": { "name": "read_file", "arguments": "{\"path\":\"a\"}" } },
                        { "id": "call_b", "type": "function", "function": { "name": "read_file", "arguments": "{\"path\":\"b\"}" } }
                    ]
                },
                { "role": "tool", "tool_call_id": "call_a", "content": "ok_a" },
                { "role": "tool", "tool_call_id": "call_b", "content": "ok_b" }
            ]
        });
        let ir = decode_request_to_ir("openai-completions", &oai, None, false);
        let gem = encode_ir_to_request("google-generative-ai", &ir);
        assert_eq!(gem["contents"].as_array().unwrap().len(), 2);
        assert_eq!(
            gem["contents"][1]["parts"][0]["functionResponse"]["name"],
            "read_file"
        );
        assert_eq!(
            gem["contents"][1]["parts"][1]["functionResponse"]["name"],
            "read_file"
        );

        // 2. Gemini 并行同名工具呼入不得撞车 ID
        let gem_in = json!({
            "contents": [
                { "role": "model", "parts": [
                    { "functionCall": { "name": "ls", "args": { "p": "1" } } },
                    { "functionCall": { "name": "ls", "args": { "p": "2" } } }
                ]},
                { "role": "user", "parts": [
                    { "functionResponse": { "name": "ls", "response": { "ok": 1 } } },
                    { "functionResponse": { "name": "ls", "response": { "ok": 2 } } }
                ]}
            ]
        });
        let gem_ir = decode_request_to_ir("google-generative-ai", &gem_in, None, false);
        let anth = encode_ir_to_request("anthropic-messages", &gem_ir);
        assert_ne!(
            anth["messages"][0]["content"][0]["id"],
            anth["messages"][0]["content"][1]["id"]
        );
        assert_eq!(
            anth["messages"][0]["content"][0]["id"],
            anth["messages"][1]["content"][0]["tool_use_id"]
        );
        assert_eq!(
            anth["messages"][0]["content"][1]["id"],
            anth["messages"][1]["content"][1]["tool_use_id"]
        );

        // 3. Responses type=reasoning 不得变成空 user 消息
        let resp_in = json!({
            "model": "o3",
            "input": [
                { "type": "reasoning", "summary": [] },
                { "role": "user", "content": "hi" }
            ]
        });
        let resp_ir = decode_request_to_ir("openai-responses", &resp_in, None, false);
        assert_eq!(resp_ir.messages.len(), 1);
        assert_eq!(resp_ir.messages[0].role, "user");

        // 4. UTF-8 跨包切分 + 行切分 + 缓存 Token 嗅探 + 实时推理流转译
        let mut dec = Utf8StreamDecoder::new();
        let chinese = "你好世界".as_bytes();
        let part1 = dec.push(&chinese[..4]);
        let part2 = dec.push(&chinese[4..]);
        assert_eq!(format!("{part1}{part2}"), "你好世界");

        let mut sniffer = SseUsageSniffer::new("anthropic-messages");
        let split_sse = b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":100,\"cache_read_input_tokens\":800,\"cache_creation_input_tokens\":200}}}\n\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":42}}\n\n";
        sniffer.push_bytes(&split_sse[..45]);
        sniffer.push_bytes(&split_sse[45..]);
        sniffer.finish();
        assert_eq!(sniffer.usage.input_tokens, 100);
        assert_eq!(sniffer.usage.cache_read_tokens, 800);
        assert_eq!(sniffer.usage.cache_write_tokens, 200);
        assert_eq!(sniffer.usage.output_tokens, 42);

        let mut tr = CrossProtocolSseTranslator::new(
            "openai-completions",
            "anthropic-messages",
            "claude-sonnet-4-5".into(),
        );
        let mut sse_out = tr.push(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"think\"}}]}\n\n",
        );
        sse_out.extend(tr.push("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ans\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":20,\"prompt_tokens_details\":{\"cached_tokens\":800}}}\n\n"));
        sse_out.extend(tr.finish());
        let joined = sse_out.join("");
        assert!(joined.contains("thinking_delta"));
        assert!(joined.contains("think"));
        assert!(joined.contains("text_delta"));
        assert_eq!(tr.usage.input_tokens, 200);
        assert_eq!(tr.usage.cache_read_tokens, 800);
    }

    #[test]
    fn wire_codec_multimodal_images_tools_responses_reasoning_and_gemini_thoughts() {
        // 1. 纯图片消息（无文本）经 Anthropic -> OpenAI Chat -> Gemini -> Responses 四向保真（含 Base64 与 URL）
        let anth_img = json!({
            "model": "claude-sonnet-4-5",
            "messages": [
                { "role": "developer", "content": "Image helper." },
                {
                    "role": "user",
                    "content": [
                        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw==" } },
                        { "type": "image", "source": { "type": "url", "url": "https://cdn.example/a.jpg" } }
                    ]
                }
            ]
        });
        let ir_img = decode_request_to_ir("anthropic-messages", &anth_img, None, false);
        assert_eq!(ir_img.system, "Image helper.");
        let oai_img = encode_ir_to_request("openai-completions", &ir_img);
        assert_eq!(
            oai_img["messages"][1]["content"][0]["image_url"]["url"],
            "data:image/png;base64,iVBORw=="
        );
        assert_eq!(
            oai_img["messages"][1]["content"][1]["image_url"]["url"],
            "https://cdn.example/a.jpg"
        );
        let gem_img = encode_ir_to_request("google-generative-ai", &ir_img);
        assert_eq!(
            gem_img["contents"][0]["parts"][0]["inlineData"]["data"],
            "iVBORw=="
        );
        assert_eq!(
            gem_img["contents"][0]["parts"][1]["fileData"]["fileUri"],
            "https://cdn.example/a.jpg"
        );
        let resp_img = encode_ir_to_request(
            "openai-responses",
            &decode_request_to_ir("openai-completions", &oai_img, None, false),
        );
        assert_eq!(
            resp_img["input"][0]["content"][0]["image_url"],
            "data:image/png;base64,iVBORw=="
        );

        // 2. tool_result.is_error 跨协议保真 + Gemini 内置同角色连续合并
        let anth_err = json!({
            "model": "claude-sonnet-4-5",
            "messages": [
                { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": "boom" }] },
                { "role": "user", "content": "retry" }
            ]
        });
        let err_ir = decode_request_to_ir("anthropic-messages", &anth_err, None, false);
        let gem_err = encode_ir_to_request("google-generative-ai", &err_ir);
        assert_eq!(gem_err["contents"].as_array().unwrap().len(), 1);
        assert_eq!(
            gem_err["contents"][0]["parts"][0]["functionResponse"]["response"]["is_error"],
            true
        );

        // 3. Gemini thoughtsTokenCount 计入输出 + 尾包 0 不覆盖已收到的 input_tokens
        let mut gem_sniffer = SseUsageSniffer::new("google-generative-ai");
        gem_sniffer.push_bytes(b"data: {\"usageMetadata\":{\"promptTokenCount\":120,\"candidatesTokenCount\":30,\"thoughtsTokenCount\":50}}\n\n");
        gem_sniffer.push_bytes(b"data: {\"usageMetadata\":{\"promptTokenCount\":0,\"candidatesTokenCount\":40,\"thoughtsTokenCount\":50}}\n\n");
        gem_sniffer.finish();
        assert_eq!(gem_sniffer.usage.input_tokens, 120);
        assert_eq!(gem_sniffer.usage.output_tokens, 90);

        // 4. OpenAI Responses 推理流含 output_item.added/delta(summary_index)/output_item.done，且 Anthropic start.input & 多块 stop 保序
        let mut anth_to_resp =
            CrossProtocolSseTranslator::new("anthropic-messages", "openai-responses", "o3".into());
        let r_out = [
            anth_to_resp.push("data: {\"type\":\"message_start\",\"message\":{\"id\":\"m1\",\"usage\":{\"input_tokens\":50}}}\n\n"),
            anth_to_resp.push("data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\"}}\n\n"),
            anth_to_resp.push("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"step1\"}}\n\n"),
            anth_to_resp.push("data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"),
            anth_to_resp.push("data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_1\",\"name\":\"ls\",\"input\":{\"dir\":\".\"}}}\n\n"),
            anth_to_resp.push("data: {\"type\":\"content_block_stop\",\"index\":1}\n\n"),
            anth_to_resp.push("data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":25}}\n\n"),
            anth_to_resp.finish(),
        ]
        .concat()
        .join("");
        assert!(r_out.contains("\"type\":\"reasoning\""));
        assert!(r_out.contains("response.reasoning_summary_text.delta"));
        assert!(r_out.contains("\"summary_index\":0"));
        assert!(r_out.contains("\\\"dir\\\":\\\".\\\""));

        // 5. Responses arguments.done -> Anthropic 多工具块按序 content_block_stop
        let mut resp_to_anth = CrossProtocolSseTranslator::new(
            "openai-responses",
            "anthropic-messages",
            "claude-sonnet-4-5".into(),
        );
        let a_out = [
            resp_to_anth.push("data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"c1\",\"name\":\"fn1\"}}\n\n"),
            resp_to_anth.push("data: {\"type\":\"response.function_call_arguments.done\",\"call_id\":\"c1\",\"arguments\":\"{\\\"k\\\":1}\"}\n\n"),
            resp_to_anth.push("data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"c2\",\"name\":\"fn2\"}}\n\n"),
            resp_to_anth.push("data: {\"type\":\"response.function_call_arguments.done\",\"call_id\":\"c2\",\"arguments\":\"{\\\"k\\\":2}\"}\n\n"),
            resp_to_anth.push("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":12}}}\n\n"),
            resp_to_anth.finish(),
        ]
        .concat()
        .join("");
        assert!(a_out.contains(
            "event: content_block_stop\ndata: {\"index\":0,\"type\":\"content_block_stop\"}"
        ));
        assert!(a_out.contains("\\\"k\\\":1"));
        assert!(a_out.contains("\\\"k\\\":2"));
    }
}
