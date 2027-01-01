//! 本地智能路由协议整流器（Rectifier）与单一权威缓存计费引擎（Rust 桌面端）
//!
//! 专治第三方中转站 / 兼容层与 Claude Code / Codex / Gemini CLI 联调的经典异常：
//! 1. Thinking / Signature / redacted_thinking 块与非思考模型参数兼容清洗；
//! 2. `messages`/`contents`/`input` 中的 `role: "system"` 自动抽取合并到协议顶层系统字段；
//! 3. 连续同角色消息合并与空内容块清理（四协议全覆盖，避免 400 invalid role alternation）；
//! 4. 图片块降级占位（含 Anthropic / OpenAI / Responses / Gemini）；
//! 5. 伪 200 错误体探测（同步 JSON 与 SSE 首包）；
//! 6. 唯一权威模型价目表（含自定义规则最长匹配、Prompt Cache 分级计费与渠道倍率 `cost_multiplier`）。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectifierConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub fix_thinking_signature: bool,
    #[serde(default = "default_true")]
    pub merge_system_messages: bool,
    #[serde(default = "default_true")]
    pub detect_fake_200_error: bool,
    #[serde(default = "default_true")]
    pub normalize_role_alternation: bool,
    #[serde(default)]
    pub strip_images: bool,
    #[serde(default = "default_idle_secs")]
    pub stream_idle_timeout_secs: u64,
    #[serde(default = "default_first_byte_secs")]
    pub first_byte_timeout_secs: u64,
}

fn default_true() -> bool {
    true
}
fn default_idle_secs() -> u64 {
    90
}
fn default_first_byte_secs() -> u64 {
    60
}

impl Default for RectifierConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            fix_thinking_signature: true,
            merge_system_messages: true,
            detect_fake_200_error: true,
            normalize_role_alternation: true,
            strip_images: false,
            stream_idle_timeout_secs: 90,
            first_byte_timeout_secs: 60,
        }
    }
}

fn extract_text_content(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|b| {
                let btype = b.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(btype, "text" | "input_text" | "output_text" | "") {
                    b.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn to_block_array(content: &Value) -> Vec<Value> {
    match content {
        Value::String(s) if !s.is_empty() => vec![json!({ "type": "text", "text": s })],
        Value::Array(arr) => arr.clone(),
        _ => Vec::new(),
    }
}

/// 判断是否属于明确不支持扩展思考参数的旧款/非推理模型（保守判断，绝不误伤未知或推理模型）
fn is_explicit_non_thinking_model(model: &str) -> bool {
    let m = model.trim().to_ascii_lowercase();
    if m.is_empty() {
        return false;
    }
    if m.contains("thinking")
        || m.contains("reasoner")
        || m.contains("-r1")
        || m.contains("qwq")
        || m.contains("claude-3-7")
        || m.contains("claude-sonnet-4")
        || m.contains("claude-opus-4")
        || m.contains("claude-haiku-4")
        || m.contains("claude-4")
        || m.contains("gemini-2.5")
        || m.contains("gemini-3")
        || m.contains("gpt-5")
        || m.contains("codex")
        || m.contains("o1")
        || m.contains("o3")
        || m.contains("o4")
    {
        return false;
    }
    m.contains("claude-3-5")
        || m.contains("claude-3-haiku")
        || m.contains("claude-3-opus")
        || m.contains("claude-3-sonnet")
        || m.contains("gpt-4o")
        || m.contains("gpt-4.1")
        || m.contains("gpt-4-")
        || m.contains("gpt-3.5")
        || m == "deepseek-chat"
        || m.contains("gemini-1.5")
        || m.contains("gemini-2.0")
}

/// 纯函数请求整流：支持全部 4 种协议，返回整流后的请求体及是否命中修复规则
pub fn rectify_request(protocol: &str, body: &Value, cfg: &RectifierConfig) -> (Value, bool) {
    if !cfg.enabled || !body.is_object() {
        return (body.clone(), false);
    }
    let mut doc = body.clone();
    let mut changed = false;
    let model_name = doc
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let non_thinking_model =
        cfg.fix_thinking_signature && is_explicit_non_thinking_model(&model_name);

    if protocol == "anthropic-messages" {
        if non_thinking_model && doc.as_object().is_some_and(|o| o.contains_key("thinking")) {
            if let Some(obj) = doc.as_object_mut() {
                obj.remove("thinking");
                changed = true;
            }
        }

        let mut extra_systems: Vec<String> = Vec::new();
        let orig_msgs = doc
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut cleaned: Vec<Value> = Vec::with_capacity(orig_msgs.len());
        for mut msg in orig_msgs {
            let role = msg
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            // 1. 抽取 messages 中的 role: "system" 到顶层 system
            if cfg.merge_system_messages && role == "system" {
                let txt = msg
                    .get("content")
                    .map(extract_text_content)
                    .unwrap_or_default();
                if !txt.trim().is_empty() {
                    extra_systems.push(txt.trim().to_string());
                }
                changed = true;
                continue;
            }
            // 2. 清理无有效 signature 的 thinking 块、空 data 的 redacted_thinking 块与空文本块
            if cfg.fix_thinking_signature {
                if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                    let before_len = arr.len();
                    let filtered: Vec<Value> = arr
                        .iter()
                        .filter(|blk| {
                            let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                            if btype == "thinking" {
                                if non_thinking_model {
                                    return false;
                                }
                                let sig = blk
                                    .get("signature")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim();
                                return !sig.is_empty();
                            }
                            if btype == "redacted_thinking" {
                                if non_thinking_model {
                                    return false;
                                }
                                let data =
                                    blk.get("data").and_then(Value::as_str).unwrap_or("").trim();
                                return !data.is_empty();
                            }
                            if btype == "text" {
                                return !blk
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .is_empty();
                            }
                            true
                        })
                        .cloned()
                        .collect();
                    if filtered.len() != before_len {
                        changed = true;
                        msg["content"] = Value::Array(filtered);
                    }
                }
            }
            // 丢弃完全变空的消息
            let is_empty = match msg.get("content") {
                Some(Value::String(s)) => s.is_empty(),
                Some(Value::Array(a)) => a.is_empty(),
                None => true,
                _ => false,
            };
            if is_empty {
                changed = true;
                continue;
            }

            // 3. 合并连续同角色消息
            if cfg.normalize_role_alternation {
                if let Some(prev) = cleaned.last_mut() {
                    if prev.get("role").and_then(Value::as_str) == Some(role.as_str()) {
                        let mut blocks =
                            to_block_array(prev.get("content").unwrap_or(&Value::Null));
                        blocks.extend(to_block_array(msg.get("content").unwrap_or(&Value::Null)));
                        prev["content"] = Value::Array(blocks);
                        changed = true;
                        continue;
                    }
                }
            }
            cleaned.push(msg);
        }

        if !extra_systems.is_empty() {
            let joined = extra_systems.join("\n\n");
            let next_sys = match doc.get("system") {
                Some(Value::String(s)) if !s.trim().is_empty() => {
                    format!("{}\n\n{joined}", s.trim())
                }
                Some(Value::Array(arr)) => {
                    let mut out = arr.clone();
                    out.push(json!({ "type": "text", "text": joined }));
                    doc["system"] = Value::Array(out);
                    String::new()
                }
                _ => joined,
            };
            if !next_sys.is_empty() {
                doc["system"] = Value::String(next_sys);
            }
        }
        if changed && doc.get("messages").is_some() {
            doc["messages"] = Value::Array(cleaned);
        }
    } else if protocol == "openai-completions" {
        if non_thinking_model && doc.as_object().is_some_and(|o| o.contains_key("thinking")) {
            if let Some(obj) = doc.as_object_mut() {
                obj.remove("thinking");
                changed = true;
            }
        }
        if cfg.normalize_role_alternation {
            if let Some(orig) = doc.get("messages").and_then(Value::as_array).cloned() {
                let orig_len = orig.len();
                let filtered: Vec<Value> = orig
                    .into_iter()
                    .filter(|m| {
                        let has_tools = m
                            .get("tool_calls")
                            .and_then(Value::as_array)
                            .is_some_and(|a| !a.is_empty());
                        if has_tools || m.get("role").and_then(Value::as_str) == Some("tool") {
                            return true;
                        }
                        match m.get("content") {
                            Some(Value::String(s)) => !s.is_empty(),
                            Some(Value::Array(a)) => !a.is_empty(),
                            _ => false,
                        }
                    })
                    .collect();
                if filtered.len() != orig_len {
                    doc["messages"] = Value::Array(filtered);
                    changed = true;
                }
            }
        }
    } else if protocol == "openai-responses" {
        if non_thinking_model {
            if let Some(obj) = doc.as_object_mut() {
                if obj.remove("thinking").is_some() {
                    changed = true;
                }
                if obj.remove("reasoning").is_some() {
                    changed = true;
                }
            }
        }
        if let Some(orig_input) = doc.get("input").and_then(Value::as_array).cloned() {
            let mut extra_inst: Vec<String> = Vec::new();
            let mut cleaned: Vec<Value> = Vec::with_capacity(orig_input.len());
            for mut item in orig_input {
                let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                let role = item.get("role").and_then(Value::as_str).unwrap_or("");
                if matches!(
                    itype,
                    "function_call" | "function_call_output" | "item_reference"
                ) {
                    cleaned.push(item);
                    continue;
                }
                if itype == "reasoning" {
                    if !non_thinking_model
                        && item
                            .get("encrypted_content")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.is_empty())
                    {
                        cleaned.push(item);
                    } else {
                        changed = true;
                    }
                    continue;
                }
                if cfg.merge_system_messages && role == "system" {
                    let txt = item
                        .get("content")
                        .map(extract_text_content)
                        .unwrap_or_default();
                    if !txt.trim().is_empty() {
                        extra_inst.push(txt.trim().to_string());
                    }
                    changed = true;
                    continue;
                }
                if cfg.strip_images {
                    if let Some(blocks) = item.get_mut("content").and_then(Value::as_array_mut) {
                        for blk in blocks.iter_mut() {
                            let bt = blk.get("type").and_then(Value::as_str).unwrap_or("");
                            if matches!(bt, "input_image" | "image_url" | "image") {
                                *blk =
                                    json!({ "type": "input_text", "text": "[Unsupported Image]" });
                                changed = true;
                            }
                        }
                    }
                }
                if cfg.normalize_role_alternation {
                    let is_empty = match item.get("content") {
                        Some(Value::String(s)) => s.is_empty(),
                        Some(Value::Array(a)) => a.is_empty(),
                        None => item
                            .get("text")
                            .and_then(Value::as_str)
                            .is_none_or(str::is_empty),
                        _ => false,
                    };
                    if is_empty {
                        changed = true;
                        continue;
                    }
                }
                cleaned.push(item);
            }
            if !extra_inst.is_empty() {
                let joined = extra_inst.join("\n\n");
                let merged = match doc.get("instructions").and_then(Value::as_str) {
                    Some(prev) if !prev.trim().is_empty() => format!("{}\n\n{joined}", prev.trim()),
                    _ => joined,
                };
                doc["instructions"] = Value::String(merged);
            }
            if changed {
                doc["input"] = Value::Array(cleaned);
            }
        }
    } else if protocol == "google-generative-ai" {
        if non_thinking_model {
            if let Some(gen) = doc
                .get_mut("generationConfig")
                .and_then(Value::as_object_mut)
            {
                if gen.remove("thinkingConfig").is_some() || gen.remove("thinking_config").is_some()
                {
                    changed = true;
                }
            }
        }
        if let Some(orig_contents) = doc.get("contents").and_then(Value::as_array).cloned() {
            let mut extra_sys: Vec<Value> = Vec::new();
            let mut cleaned: Vec<Value> = Vec::with_capacity(orig_contents.len());
            for mut entry in orig_contents {
                let role = entry
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("user")
                    .to_string();
                if cfg.merge_system_messages && role == "system" {
                    if let Some(parts) = entry.get("parts").and_then(Value::as_array) {
                        for p in parts {
                            if p.get("text")
                                .and_then(Value::as_str)
                                .is_some_and(|t| !t.trim().is_empty())
                            {
                                extra_sys.push(p.clone());
                            }
                        }
                    }
                    changed = true;
                    continue;
                }
                if cfg.strip_images {
                    if let Some(parts) = entry.get_mut("parts").and_then(Value::as_array_mut) {
                        for p in parts.iter_mut() {
                            let is_img = p.get("inlineData").is_some()
                                || p.get("inline_data").is_some()
                                || p.get("fileData").is_some()
                                || p.get("file_data").is_some();
                            if is_img {
                                *p = json!({ "text": "[Unsupported Image]" });
                                changed = true;
                            }
                        }
                    }
                }
                let parts_empty = entry
                    .get("parts")
                    .and_then(Value::as_array)
                    .is_none_or(Vec::is_empty);
                if cfg.normalize_role_alternation && parts_empty {
                    changed = true;
                    continue;
                }
                if cfg.normalize_role_alternation {
                    if let Some(prev) = cleaned.last_mut() {
                        if prev.get("role").and_then(Value::as_str) == Some(role.as_str()) {
                            let mut prev_parts = prev
                                .get("parts")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            if let Some(cur_parts) = entry.get("parts").and_then(Value::as_array) {
                                prev_parts.extend(cur_parts.clone());
                            }
                            prev["parts"] = Value::Array(prev_parts);
                            changed = true;
                            continue;
                        }
                    }
                }
                cleaned.push(entry);
            }
            if !extra_sys.is_empty() {
                let mut existing = doc
                    .pointer("/systemInstruction/parts")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                existing.extend(extra_sys);
                doc["systemInstruction"] = json!({ "parts": existing });
            }
            if changed {
                doc["contents"] = Value::Array(cleaned);
            }
        }
    }

    // 可选图片块安全降级占位（messages 结构：Anthropic / OpenAI Completions）
    if cfg.strip_images {
        if let Some(msgs) = doc.get_mut("messages").and_then(Value::as_array_mut) {
            for msg in msgs.iter_mut() {
                if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                    for blk in blocks.iter_mut() {
                        let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                        if matches!(btype, "image" | "image_url" | "input_image") {
                            *blk = json!({ "type": "text", "text": "[Unsupported Image]" });
                            changed = true;
                        }
                    }
                }
            }
        }
    }

    (doc, changed)
}

/// 探测中转站返回的「伪 HTTP 200 错误体」
/// 返回 `Some(error_summary)` 表示实际是失败响应，应触发熔断与 Failover。
pub fn detect_fake_200_error(body_text: &str) -> Option<String> {
    let trimmed = body_text.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let obj = val.as_object()?;

    // 存在合法响应主字段时绝不误报
    if obj.contains_key("choices")
        || obj.contains_key("candidates")
        || obj
            .get("content")
            .is_some_and(|c| c.is_array() || c.is_string())
        || obj.get("output").is_some_and(Value::is_array)
    {
        return None;
    }

    if obj.get("type").and_then(Value::as_str) == Some("error") {
        let msg = val
            .pointer("/error/message")
            .or_else(|| obj.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("upstream fake-200 error");
        return Some(msg.chars().take(240).collect());
    }
    if let Some(err) = obj
        .get("error")
        .filter(|v| !v.is_null() && v.as_bool() != Some(false))
    {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| err.as_str())
            .unwrap_or("upstream fake-200 error");
        return Some(msg.chars().take(240).collect());
    }
    if let Some(code) = obj.get("code").and_then(Value::as_i64) {
        if !(0..400).contains(&code) {
            let msg = obj
                .get("msg")
                .or_else(|| obj.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("upstream gateway code error");
            return Some(format!("code={code}: {msg}").chars().take(240).collect());
        }
    }
    None
}

/// 探测流式首包（可能是直接 JSON 错体，也可能是 SSE `data: {"error":...}` 首帧）中的伪 200 错误
pub fn detect_fake_200_in_sse_chunk(chunk_text: &str) -> Option<String> {
    if let Some(err) = detect_fake_200_error(chunk_text) {
        return Some(err);
    }
    for line in chunk_text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("data:") {
            let payload = rest.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Some(err) = detect_fake_200_error(payload) {
                return Some(err);
            }
        }
    }
    None
}

/// 单一权威内置模型单价表（每百万 Token 美元：input, output, cache_read, cache_write）
pub fn default_model_pricing(model: &str) -> (f64, f64, f64, f64) {
    let m = model.trim().to_ascii_lowercase();
    if m.is_empty() {
        return (1.0, 3.0, 0.1, 1.0);
    }
    // 本地/离线模型（Ollama / LM Studio 等）按 0 美元计费
    if m.contains("ollama") || m.contains("local") || m.contains(':') {
        return (0.0, 0.0, 0.0, 0.0);
    }
    // Claude 4 / 4.5 / 3.x 家族
    if m.contains("claude")
        && (m.contains("opus-4-5")
            || m.contains("opus-4.5")
            || m.contains("opus-4-6")
            || m.contains("opus-4.6"))
    {
        (5.0, 25.0, 0.5, 6.25)
    } else if m.contains("claude") && m.contains("opus") {
        (15.0, 75.0, 1.5, 18.75)
    } else if m.contains("claude") && (m.contains("haiku-4-5") || m.contains("haiku-4.5")) {
        (1.0, 5.0, 0.1, 1.25)
    } else if m.contains("claude") && m.contains("haiku") {
        (0.8, 4.0, 0.08, 1.0)
    } else if m.contains("claude") {
        (3.0, 15.0, 0.3, 3.75)
    // OpenAI GPT-5 / GPT-4.1 / GPT-4o / o1 / o3 / o4 / Codex 家族
    } else if m.contains("gpt-5-nano") {
        (0.05, 0.4, 0.005, 0.05)
    } else if m.contains("gpt-5-mini") {
        (0.25, 2.0, 0.025, 0.25)
    } else if m.contains("gpt-5") || m.contains("codex") {
        (2.0, 8.0, 0.2, 2.0)
    } else if m.contains("gpt-4.1-nano") {
        (0.1, 0.4, 0.025, 0.1)
    } else if m.contains("gpt-4.1-mini") {
        (0.4, 1.6, 0.1, 0.4)
    } else if m.contains("gpt-4.1") {
        (2.0, 8.0, 0.5, 2.0)
    } else if m.contains("gpt-4o-mini") {
        (0.15, 0.6, 0.075, 0.15)
    } else if m.contains("o4-mini") || m.contains("o3-mini") || m.contains("o1-mini") {
        (1.1, 4.4, 0.275, 1.1)
    } else if m.contains("gpt-4o") {
        (2.5, 10.0, 1.25, 2.5)
    } else if m.contains("o3") {
        (2.0, 8.0, 0.5, 2.0)
    } else if m.contains("o1") {
        (15.0, 60.0, 7.5, 15.0)
    } else if m.contains("gpt-4") {
        (2.5, 10.0, 0.625, 2.5)
    // Gemini 2.5 / 2.0 家族
    } else if m.contains("gemini") && m.contains("flash-lite") {
        (0.1, 0.4, 0.025, 0.1)
    } else if m.contains("gemini") && m.contains("flash") {
        (0.15, 0.6, 0.0375, 0.15)
    } else if m.contains("gemini") {
        (1.25, 10.0, 0.3125, 1.25)
    // DeepSeek R1 / V3 家族
    } else if m.contains("deepseek") && (m.contains("reasoner") || m.contains("r1")) {
        (0.55, 2.19, 0.14, 0.55)
    } else if m.contains("deepseek") {
        (0.27, 1.1, 0.07, 0.27)
    // Qwen3 / Coder / Kimi K2 / GLM / MiniMax / Grok / Doubao
    } else if m.contains("qwen") && m.contains("coder") {
        (0.5, 2.0, 0.125, 0.5)
    } else if m.contains("qwen") {
        (0.4, 1.2, 0.1, 0.4)
    } else if m.contains("kimi") {
        (0.6, 2.5, 0.15, 0.6)
    } else if m.contains("glm") {
        (0.5, 2.0, 0.125, 0.5)
    } else if m.contains("minimax") {
        (0.3, 1.2, 0.03, 0.3)
    } else if m.contains("grok") {
        (3.0, 15.0, 0.75, 3.0)
    } else if m.contains("doubao") {
        (0.3, 0.9, 0.075, 0.3)
    } else {
        (1.0, 3.0, 0.1, 1.0)
    }
}

fn wildcard_match(text: &str, pattern: &str) -> bool {
    if !pattern.contains('*') {
        return text.contains(pattern);
    }
    let parts: Vec<&str> = pattern.split('*').collect();
    let mut pos = 0usize;
    let last_idx = parts.len().saturating_sub(1);
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if i == 0 && !pattern.starts_with('*') {
            if !text.starts_with(part) {
                return false;
            }
            pos = part.len();
        } else if i == last_idx && !pattern.ends_with('*') {
            let Some(found) = text.rfind(part) else {
                return false;
            };
            if found < pos || found + part.len() != text.len() {
                return false;
            }
            pos = text.len();
        } else {
            let Some(rel) = text[pos..].find(part) else {
                return false;
            };
            pos += rel + part.len();
        }
    }
    true
}

/// 从 `db::list_model_pricing_conn` 行列表匹配自定义价目（精确匹配优先，其次通配符/最长子串匹配）
pub fn match_custom_pricing(model: &str, rows: &[Value]) -> Option<(f64, f64, f64, f64)> {
    let model_low = model.trim().to_ascii_lowercase();
    if model_low.is_empty() || rows.is_empty() {
        return None;
    }
    let mut best_score = 0usize;
    let mut best: Option<(f64, f64, f64, f64)> = None;
    for row in rows {
        let pat = row
            .get("modelPattern")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if pat.is_empty() {
            continue;
        }
        let rates = (
            row.get("inputPerMtok")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            row.get("outputPerMtok")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            row.get("cacheReadPerMtok")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
            row.get("cacheWritePerMtok")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
        );
        if model_low == pat {
            return Some(rates);
        }
        if wildcard_match(&model_low, &pat) {
            let score = pat.bytes().filter(|&b| b != b'*').count();
            if score > best_score {
                best_score = score;
                best = Some(rates);
            }
        }
    }
    best
}

#[allow(dead_code)]
pub fn estimate_cost_with_cache(
    model: &str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    custom_override: Option<(f64, f64, f64, f64)>,
) -> f64 {
    estimate_cost_with_multiplier(
        model,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        custom_override,
        1.0,
    )
}

pub fn estimate_cost_with_multiplier(
    model: &str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    custom_override: Option<(f64, f64, f64, f64)>,
    cost_multiplier: f64,
) -> f64 {
    let mult = if cost_multiplier.is_finite() && cost_multiplier >= 0.0 {
        cost_multiplier
    } else {
        1.0
    };
    let (pin, pout, pcr, pcw) = custom_override.unwrap_or_else(|| default_model_pricing(model));
    let raw_cost = (input_tokens.max(0) as f64 / 1_000_000.0) * pin
        + (output_tokens.max(0) as f64 / 1_000_000.0) * pout
        + (cache_read_tokens.max(0) as f64 / 1_000_000.0) * pcr
        + (cache_write_tokens.max(0) as f64 / 1_000_000.0) * pcw;
    ((raw_cost * mult) * 1_000_000.0).round() / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_shared_golden_rectifier_fixtures() {
        let raw = include_str!("../../../../../tests/fixtures/switch/rectifier-cases.json");
        let fx: Value = serde_json::from_str(raw).unwrap();

        let tc = &fx["anthropicThinkingAndSystem"];
        let (out, changed) = rectify_request(
            tc["protocol"].as_str().unwrap(),
            &tc["input"],
            &RectifierConfig::default(),
        );
        assert!(changed);
        let sys = out["system"].as_str().unwrap();
        for expected in tc["expectedSystemContains"].as_array().unwrap() {
            assert!(sys.contains(expected.as_str().unwrap()));
        }
        let msgs = out["messages"].as_array().unwrap();
        assert_eq!(
            msgs.len(),
            tc["expectedMessageCount"].as_u64().unwrap() as usize
        );
        assert_eq!(msgs[0]["role"], tc["expectedFirstRole"]);
        // 无签名 thinking 块应被清洗
        let serialized = serde_json::to_string(&msgs[0]).unwrap();
        assert!(!serialized.contains("broken chain without signature"));

        for fake in fx["fake200ErrorDetection"]["fakeCases"].as_array().unwrap() {
            assert!(
                detect_fake_200_error(fake.as_str().unwrap()).is_some(),
                "未拦截伪 200 错误: {fake}"
            );
        }
        for ok in fx["fake200ErrorDetection"]["validCases"]
            .as_array()
            .unwrap()
        {
            assert!(
                detect_fake_200_error(ok.as_str().unwrap()).is_none(),
                "误伤合法响应: {ok}"
            );
        }

        let img_fx = &fx["stripImagesFallback"];
        let placeholder = img_fx["expectedPlaceholder"].as_str().unwrap();
        let strip_cfg = RectifierConfig {
            strip_images: true,
            ..RectifierConfig::default()
        };
        let (anth_out, anth_changed) =
            rectify_request("anthropic-messages", &img_fx["anthropicInput"], &strip_cfg);
        assert!(anth_changed);
        assert_eq!(anth_out["messages"][0]["content"][1]["type"], "text");
        assert_eq!(anth_out["messages"][0]["content"][1]["text"], placeholder);

        let (oai_out, oai_changed) =
            rectify_request("openai-completions", &img_fx["openaiInput"], &strip_cfg);
        assert!(oai_changed);
        assert_eq!(oai_out["messages"][0]["content"][1]["type"], "text");
        assert_eq!(oai_out["messages"][0]["content"][1]["text"], placeholder);
    }

    #[test]
    fn rectifies_responses_gemini_and_custom_pricing_longest_match() {
        let strip_cfg = RectifierConfig {
            strip_images: true,
            ..RectifierConfig::default()
        };
        let gem = json!({
            "model": "gemini-2.0-flash",
            "generationConfig": { "thinkingConfig": { "thinkingBudget": 1024 } },
            "contents": [
                { "role": "system", "parts": [{ "text": "Be terse." }] },
                { "role": "user", "parts": [{ "text": "Look:" }, { "inlineData": { "mimeType": "image/png", "data": "AA==" } }] },
                { "role": "user", "parts": [{ "text": "Answer." }] }
            ]
        });
        let (gem_out, gem_changed) = rectify_request("google-generative-ai", &gem, &strip_cfg);
        assert!(gem_changed);
        assert!(gem_out["generationConfig"].get("thinkingConfig").is_none());
        assert_eq!(gem_out["contents"].as_array().unwrap().len(), 1);
        assert_eq!(
            gem_out["contents"][0]["parts"][1]["text"],
            "[Unsupported Image]"
        );
        assert_eq!(
            gem_out["systemInstruction"]["parts"][0]["text"],
            "Be terse."
        );

        let rows = vec![
            json!({"modelPattern": "deepseek", "inputPerMtok": 0.2, "outputPerMtok": 0.8, "cacheReadPerMtok": 0.05, "cacheWritePerMtok": 0.2}),
            json!({"modelPattern": "deepseek-reasoner", "inputPerMtok": 0.5, "outputPerMtok": 2.0, "cacheReadPerMtok": 0.1, "cacheWritePerMtok": 0.5}),
        ];
        let matched = match_custom_pricing("deepseek-reasoner-0528", &rows).unwrap();
        assert_eq!(matched.0, 0.5);
        assert_eq!(default_model_pricing("qwen3:32b").0, 0.0);
        let cost = estimate_cost_with_multiplier(
            "deepseek-reasoner",
            1_000_000,
            0,
            1_000_000,
            0,
            Some(matched),
            0.5,
        );
        assert!((cost - 0.3).abs() < 1e-6);
    }
}
