//! 四协议双向转换器（Canonical IR WireCodec，Rust 桌面端）
//!
//! 与 Node 端 `scripts/switch/wire-codec.js` 保持等价语义，并共用
//! `tests/fixtures/switch/wire-codec-cases.json` 黄金用例验证。

use crate::commands::switch::db::{AppBindingRecord, ProviderRecord};
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn rand_id(prefix: &str) -> String {
    let mut buf = [0u8; 6];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    let hex: String = buf.iter().map(|b| format!("{b:02x}")).collect();
    format!("{prefix}_{hex}")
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

#[derive(Debug, Clone)]
pub enum IrPart {
    Text(String),
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        tool_use_id: String,
        name: String,
        content: String,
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

pub fn decode_request_to_ir(
    protocol: &str,
    body: &Value,
    model_from_path: Option<&str>,
    stream_from_path: bool,
) -> IrRequest {
    match protocol {
        "anthropic-messages" => {
            let system = extract_anthropic_text(body.get("system"));
            let mut messages = Vec::new();
            if let Some(arr) = body.get("messages").and_then(Value::as_array) {
                for msg in arr {
                    let role = if msg.get("role").and_then(Value::as_str) == Some("assistant") {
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
                                    Some("tool_use") => parts.push(IrPart::ToolUse {
                                        id: blk
                                            .get("id")
                                            .and_then(Value::as_str)
                                            .map(str::to_string)
                                            .unwrap_or_else(|| rand_id("call")),
                                        name: blk
                                            .get("name")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .into(),
                                        input: blk
                                            .get("input")
                                            .cloned()
                                            .unwrap_or_else(|| json!({})),
                                    }),
                                    Some("tool_result") => {
                                        let content = match blk.get("content") {
                                            Some(Value::String(s)) => s.clone(),
                                            other => extract_anthropic_text(other),
                                        };
                                        parts.push(IrPart::ToolResult {
                                            tool_use_id: blk
                                                .get("tool_use_id")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .into(),
                                            name: String::new(),
                                            content,
                                        });
                                    }
                                    _ => {}
                                }
                            }
                        }
                        _ => {}
                    }
                    messages.push(IrMessage {
                        role: role.into(),
                        parts,
                    });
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
                system,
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
                        match item.get("type").and_then(Value::as_str) {
                            Some("function_call") => {
                                let args_str = item
                                    .get("arguments")
                                    .and_then(Value::as_str)
                                    .unwrap_or("{}");
                                let input =
                                    serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                                messages.push(IrMessage {
                                    role: "assistant".into(),
                                    parts: vec![IrPart::ToolUse {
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
                                        input,
                                    }],
                                });
                            }
                            Some("function_call_output") => messages.push(IrMessage {
                                role: "user".into(),
                                parts: vec![IrPart::ToolResult {
                                    tool_use_id: item
                                        .get("call_id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .into(),
                                    name: String::new(),
                                    content: item
                                        .get("output")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .into(),
                                }],
                            }),
                            _ => {
                                let role =
                                    item.get("role").and_then(Value::as_str).unwrap_or("user");
                                let txt = match item.get("content") {
                                    Some(Value::String(s)) => s.clone(),
                                    Some(Value::Array(arr)) => arr
                                        .iter()
                                        .filter_map(|c| c.get("text").and_then(Value::as_str))
                                        .collect::<Vec<_>>()
                                        .join(""),
                                    _ => String::new(),
                                };
                                if role == "system" || role == "developer" {
                                    if !txt.is_empty() {
                                        sys_parts.push(txt);
                                    }
                                } else {
                                    messages.push(IrMessage {
                                        role: if role == "assistant" {
                                            "assistant".into()
                                        } else {
                                            "user".into()
                                        },
                                        parts: vec![IrPart::Text(txt)],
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
            let system = body
                .pointer("/systemInstruction/parts")
                .or_else(|| body.pointer("/system_instruction/parts"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("")
                })
                .unwrap_or_default();
            let mut messages = Vec::new();
            if let Some(contents) = body.get("contents").and_then(Value::as_array) {
                for c in contents {
                    let role = if c.get("role").and_then(Value::as_str) == Some("model") {
                        "assistant"
                    } else {
                        "user"
                    };
                    let mut parts = Vec::new();
                    if let Some(plist) = c.get("parts").and_then(Value::as_array) {
                        for p in plist {
                            if let Some(txt) = p.get("text").and_then(Value::as_str) {
                                parts.push(IrPart::Text(txt.into()));
                            } else if let Some(fc) = p.get("functionCall") {
                                let name = fc.get("name").and_then(Value::as_str).unwrap_or("fn");
                                parts.push(IrPart::ToolUse {
                                    id: format!("call_{name}"),
                                    name: name.into(),
                                    input: fc.get("args").cloned().unwrap_or_else(|| json!({})),
                                });
                            } else if let Some(fr) = p.get("functionResponse") {
                                let name = fr.get("name").and_then(Value::as_str).unwrap_or("fn");
                                let content = match fr.get("response") {
                                    Some(Value::String(s)) => s.clone(),
                                    Some(v) => v.to_string(),
                                    None => "{}".into(),
                                };
                                parts.push(IrPart::ToolResult {
                                    tool_use_id: format!("call_{name}"),
                                    name: name.into(),
                                    content,
                                });
                            }
                        }
                    }
                    messages.push(IrMessage {
                        role: role.into(),
                        parts,
                    });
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
                system,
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
                        let content = match msg.get("content") {
                            Some(Value::String(s)) => s.clone(),
                            Some(v) => v.to_string(),
                            None => String::new(),
                        };
                        messages.push(IrMessage {
                            role: "user".into(),
                            parts: vec![IrPart::ToolResult {
                                tool_use_id: msg
                                    .get("tool_call_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .into(),
                                name: String::new(),
                                content,
                            }],
                        });
                        continue;
                    }
                    let mut parts = Vec::new();
                    let txt = extract_anthropic_text(msg.get("content"));
                    if !txt.is_empty() {
                        parts.push(IrPart::Text(txt));
                    }
                    if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                        for tc in tcs {
                            let args_str = tc
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}");
                            let input =
                                serde_json::from_str(args_str).unwrap_or_else(|_| json!({}));
                            parts.push(IrPart::ToolUse {
                                id: tc.get("id").and_then(Value::as_str).unwrap_or("").into(),
                                name: tc
                                    .pointer("/function/name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .into(),
                                input,
                            });
                        }
                    }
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
            let mut messages = Vec::new();
            for msg in &ir.messages {
                let mut blocks = Vec::new();
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => blocks.push(json!({"type": "text", "text": t})),
                        IrPart::ToolUse { id, name, input } => blocks.push(json!({
                            "type": "tool_use", "id": id, "name": name, "input": input
                        })),
                        IrPart::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => blocks.push(json!({
                            "type": "tool_result", "tool_use_id": tool_use_id, "content": content
                        })),
                    }
                }
                if !blocks.is_empty() {
                    messages.push(json!({"role": msg.role, "content": blocks}));
                }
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
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => input.push(json!({"role": msg.role, "content": t})),
                        IrPart::ToolUse {
                            id,
                            name,
                            input: args,
                        } => input.push(json!({
                            "type": "function_call",
                            "call_id": id,
                            "name": name,
                            "arguments": args.to_string(),
                        })),
                        IrPart::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => input.push(json!({
                            "type": "function_call_output",
                            "call_id": tool_use_id,
                            "output": content,
                        })),
                    }
                }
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
            let mut contents = Vec::new();
            for msg in &ir.messages {
                let mut parts = Vec::new();
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => parts.push(json!({"text": t})),
                        IrPart::ToolUse { name, input, .. } => {
                            parts.push(json!({"functionCall": {"name": name, "args": input}}))
                        }
                        IrPart::ToolResult {
                            tool_use_id,
                            name,
                            content,
                        } => {
                            let fname = if name.is_empty() { tool_use_id } else { name };
                            parts.push(json!({
                                "functionResponse": {"name": fname, "response": {"content": content}}
                            }));
                        }
                    }
                }
                if !parts.is_empty() {
                    let role = if msg.role == "assistant" {
                        "model"
                    } else {
                        "user"
                    };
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
                let mut tool_uses = Vec::new();
                let mut tool_results = Vec::new();
                for p in &msg.parts {
                    match p {
                        IrPart::Text(t) => texts.push(t.as_str()),
                        IrPart::ToolUse { id, name, input } => tool_uses.push((id, name, input)),
                        IrPart::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => tool_results.push((tool_use_id, content)),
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
                    for (tid, content) in tool_results {
                        messages
                            .push(json!({"role": "tool", "tool_call_id": tid, "content": content}));
                    }
                    if !texts.is_empty() {
                        messages.push(json!({"role": "user", "content": texts.join("")}));
                    }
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
                },
            }
        }
        "openai-responses" => {
            let mut text = body
                .get("output_text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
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
                reasoning: String::new(),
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
                },
            }
        }
        "google-generative-ai" => {
            let mut text = String::new();
            let mut tool_calls = Vec::new();
            if let Some(parts) = body
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
            {
                for p in parts {
                    if let Some(t) = p.get("text").and_then(Value::as_str) {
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
            IrResponse {
                id: rand_id("gem"),
                model: body
                    .get("modelVersion")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                text,
                reasoning: String::new(),
                tool_calls,
                stop_reason: stop_reason.into(),
                usage: IrUsage {
                    input_tokens: body
                        .pointer("/usageMetadata/promptTokenCount")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    output_tokens: body
                        .pointer("/usageMetadata/candidatesTokenCount")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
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
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                tool_calls,
                stop_reason: stop_reason.into(),
                usage: IrUsage {
                    input_tokens: body
                        .pointer("/usage/prompt_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    output_tokens: body
                        .pointer("/usage/completion_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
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
            json!({
                "id": ir.id,
                "type": "message",
                "role": "assistant",
                "model": ir.model,
                "content": content,
                "stop_reason": ir.stop_reason,
                "stop_sequence": null,
                "usage": {
                    "input_tokens": ir.usage.input_tokens,
                    "output_tokens": ir.usage.output_tokens,
                }
            })
        }
        "openai-responses" => {
            let mut output = Vec::new();
            if !ir.text.is_empty() {
                output.push(json!({
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": ir.text}]
                }));
            }
            for tc in &ir.tool_calls {
                output.push(json!({
                    "type": "function_call",
                    "call_id": tc.id,
                    "name": tc.name,
                    "arguments": tc.arguments
                }));
            }
            json!({
                "id": ir.id,
                "object": "response",
                "status": "completed",
                "model": ir.model,
                "output_text": ir.text,
                "output": output,
                "usage": {
                    "input_tokens": ir.usage.input_tokens,
                    "output_tokens": ir.usage.output_tokens,
                    "total_tokens": ir.usage.input_tokens + ir.usage.output_tokens,
                }
            })
        }
        "google-generative-ai" => {
            let mut parts = Vec::new();
            if !ir.text.is_empty() {
                parts.push(json!({"text": ir.text}));
            }
            for tc in &ir.tool_calls {
                let args: Value = serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({}));
                parts.push(json!({"functionCall": {"name": tc.name, "args": args}}));
            }
            json!({
                "candidates": [{
                    "index": 0,
                    "content": {"role": "model", "parts": parts},
                    "finishReason": if ir.stop_reason == "max_tokens" { "MAX_TOKENS" } else { "STOP" }
                }],
                "usageMetadata": {
                    "promptTokenCount": ir.usage.input_tokens,
                    "candidatesTokenCount": ir.usage.output_tokens,
                    "totalTokenCount": ir.usage.input_tokens + ir.usage.output_tokens,
                }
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
                "usage": {
                    "prompt_tokens": ir.usage.input_tokens,
                    "completion_tokens": ir.usage.output_tokens,
                    "total_tokens": ir.usage.input_tokens + ir.usage.output_tokens,
                }
            })
        }
    }
}

pub fn encode_ir_to_sse_frames(client_protocol: &str, ir: &IrResponse) -> Vec<String> {
    match client_protocol {
        "anthropic-messages" => {
            let mut frames = Vec::new();
            frames.push(format!(
                "event: message_start\ndata: {}\n\n",
                json!({
                    "type": "message_start",
                    "message": {
                        "id": ir.id, "type": "message", "role": "assistant", "model": ir.model,
                        "content": [], "stop_reason": null, "stop_sequence": null,
                        "usage": {"input_tokens": ir.usage.input_tokens, "output_tokens": 0}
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
            frames.push(format!(
                "event: message_delta\ndata: {}\n\n",
                json!({
                    "type":"message_delta",
                    "delta":{"stop_reason":ir.stop_reason,"stop_sequence":null},
                    "usage":{"output_tokens":ir.usage.output_tokens}
                })
            ));
            frames.push("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".into());
            frames
        }
        "openai-responses" => {
            let resp = encode_ir_to_response("openai-responses", ir);
            let mut frames = Vec::new();
            if !ir.text.is_empty() {
                frames.push(format!(
                    "event: response.output_text.delta\ndata: {}\n\n",
                    json!({"type":"response.output_text.delta","delta":ir.text})
                ));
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
                        "usage":{"prompt_tokens":ir.usage.input_tokens,"completion_tokens":ir.usage.output_tokens,"total_tokens":ir.usage.input_tokens+ir.usage.output_tokens}
                    })
                ),
                "data: [DONE]\n\n".into(),
            ]
        }
    }
}

pub fn sniff_usage_from_sse_chunk(protocol: &str, chunk_text: &str, acc: &mut IrUsage) {
    for line in chunk_text.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("data:") else {
            continue;
        };
        let payload = rest.trim();
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        match protocol {
            "anthropic-messages" => {
                if let Some(i) = obj
                    .pointer("/message/usage/input_tokens")
                    .and_then(Value::as_i64)
                {
                    acc.input_tokens = acc.input_tokens.max(i);
                }
                if let Some(o) = obj.pointer("/usage/output_tokens").and_then(Value::as_i64) {
                    acc.output_tokens = acc.output_tokens.max(o);
                }
            }
            "google-generative-ai" => {
                if let Some(i) = obj
                    .pointer("/usageMetadata/promptTokenCount")
                    .and_then(Value::as_i64)
                {
                    acc.input_tokens = acc.input_tokens.max(i);
                }
                if let Some(o) = obj
                    .pointer("/usageMetadata/candidatesTokenCount")
                    .and_then(Value::as_i64)
                {
                    acc.output_tokens = acc.output_tokens.max(o);
                }
            }
            _ => {
                let u = obj.get("usage").or_else(|| obj.pointer("/response/usage"));
                if let Some(u) = u {
                    if let Some(i) = u
                        .get("prompt_tokens")
                        .or_else(|| u.get("input_tokens"))
                        .and_then(Value::as_i64)
                    {
                        acc.input_tokens = acc.input_tokens.max(i);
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
}

struct ToolSlot {
    block_index: usize,
}

/// 实时将上游 OpenAI Chat SSE 流逐帧翻译为 Anthropic Messages SSE 流
pub struct OpenAiToAnthropicSseTranslator {
    model: String,
    msg_id: String,
    started: bool,
    text_open: bool,
    text_index: usize,
    next_index: usize,
    tool_blocks: BTreeMap<usize, ToolSlot>,
    stop_reason: String,
    pub usage: IrUsage,
    buffer: String,
}

impl OpenAiToAnthropicSseTranslator {
    pub fn new(model: String) -> Self {
        Self {
            model,
            msg_id: rand_id("msg"),
            started: false,
            text_open: false,
            text_index: 0,
            next_index: 0,
            tool_blocks: BTreeMap::new(),
            stop_reason: "end_turn".into(),
            usage: IrUsage::default(),
            buffer: String::new(),
        }
    }

    pub fn push(&mut self, chunk: &str) -> Vec<String> {
        self.buffer.push_str(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.buffer.find('\n') {
            let raw = self.buffer[..pos].trim_end_matches('\r').to_string();
            self.buffer.drain(..=pos);
            let line = raw.trim();
            let Some(rest) = line.strip_prefix("data:") else {
                continue;
            };
            let data = rest.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            if let Some(u) = obj.get("usage") {
                if let Some(i) = u.get("prompt_tokens").and_then(Value::as_i64) {
                    self.usage.input_tokens = i;
                }
                if let Some(o) = u.get("completion_tokens").and_then(Value::as_i64) {
                    self.usage.output_tokens = o;
                }
            }
            if !self.started {
                self.started = true;
                let model = if self.model.is_empty() {
                    obj.get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                } else {
                    self.model.clone()
                };
                out.push(format!(
                    "event: message_start\ndata: {}\n\n",
                    json!({
                        "type": "message_start",
                        "message": {
                            "id": self.msg_id, "type": "message", "role": "assistant", "model": model,
                            "content": [], "stop_reason": null, "stop_sequence": null,
                            "usage": {"input_tokens": self.usage.input_tokens, "output_tokens": 0}
                        }
                    })
                ));
            }
            let Some(choice) = obj.pointer("/choices/0") else {
                continue;
            };
            let delta = choice.get("delta").unwrap_or(&Value::Null);
            if let Some(txt) = delta
                .get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                if !self.text_open {
                    self.text_open = true;
                    self.text_index = self.next_index;
                    self.next_index += 1;
                    out.push(format!(
                        "event: content_block_start\ndata: {}\n\n",
                        json!({"type":"content_block_start","index":self.text_index,"content_block":{"type":"text","text":""}})
                    ));
                }
                out.push(format!(
                    "event: content_block_delta\ndata: {}\n\n",
                    json!({"type":"content_block_delta","index":self.text_index,"delta":{"type":"text_delta","text":txt}})
                ));
            }
            if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                if self.text_open {
                    out.push(format!(
                        "event: content_block_stop\ndata: {}\n\n",
                        json!({"type":"content_block_stop","index":self.text_index})
                    ));
                    self.text_open = false;
                }
                for tc in tcs {
                    let tc_idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let block_idx = if let Some(slot) = self.tool_blocks.get(&tc_idx) {
                        slot.block_index
                    } else {
                        let bidx = self.next_index;
                        self.next_index += 1;
                        let id = tc
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| rand_id("toolu"));
                        let name = tc
                            .pointer("/function/name")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        self.tool_blocks
                            .insert(tc_idx, ToolSlot { block_index: bidx });
                        out.push(format!(
                            "event: content_block_start\ndata: {}\n\n",
                            json!({"type":"content_block_start","index":bidx,"content_block":{"type":"tool_use","id":id,"name":name,"input":{}}})
                        ));
                        bidx
                    };
                    if let Some(args) = tc
                        .pointer("/function/arguments")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        out.push(format!(
                            "event: content_block_delta\ndata: {}\n\n",
                            json!({"type":"content_block_delta","index":block_idx,"delta":{"type":"input_json_delta","partial_json":args}})
                        ));
                    }
                }
            }
            if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
                self.stop_reason = match fr {
                    "tool_calls" => "tool_use",
                    "length" => "max_tokens",
                    _ => "end_turn",
                }
                .into();
            }
        }
        out
    }

    pub fn finish(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        if !self.started {
            self.started = true;
            out.push(format!(
                "event: message_start\ndata: {}\n\n",
                json!({
                    "type": "message_start",
                    "message": {
                        "id": self.msg_id, "type": "message", "role": "assistant", "model": self.model,
                        "content": [], "stop_reason": null, "stop_sequence": null,
                        "usage": {"input_tokens": self.usage.input_tokens, "output_tokens": 0}
                    }
                })
            ));
        }
        if self.text_open {
            out.push(format!(
                "event: content_block_stop\ndata: {}\n\n",
                json!({"type":"content_block_stop","index":self.text_index})
            ));
            self.text_open = false;
        }
        for slot in self.tool_blocks.values() {
            out.push(format!(
                "event: content_block_stop\ndata: {}\n\n",
                json!({"type":"content_block_stop","index":slot.block_index})
            ));
        }
        out.push(format!(
            "event: message_delta\ndata: {}\n\n",
            json!({
                "type":"message_delta",
                "delta":{"stop_reason":self.stop_reason,"stop_sequence":null},
                "usage":{"output_tokens":self.usage.output_tokens}
            })
        ));
        out.push("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".into());
        out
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
}
