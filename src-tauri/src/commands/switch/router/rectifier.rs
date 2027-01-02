//! 本地智能路由协议整流器（Rectifier）与单一权威缓存计费引擎（Rust 桌面端）
//!
//! 专治第三方中转站 / 兼容层与 Claude Code / Codex / Gemini CLI 联调的经典异常：
//! 1. Thinking / Signature / redacted_thinking 块与非思考模型参数兼容清洗（含顶层 `thinking` 与 `reasoning_effort`）；
//! 2. `messages`/`contents`/`input` 中的 `role: "system"` / `"developer"` 自动抽取合并到协议顶层系统字段；
//! 3. 连续同角色消息合并与空内容块清理（四协议全覆盖，避免 400 invalid role alternation）；
//! 4. 图片块降级占位（含 Anthropic `tool_result.content[]` / OpenAI / Responses / Gemini）；
//! 5. 伪 200 错误体探测（同步 JSON 与 SSE 首包，支持 WHATWG 多行 `data:` 拼接）及凭据脱敏；
//! 6. 唯一权威模型价目表（含自定义规则最长匹配、Prompt Cache 分级计费与渠道倍率 `cost_multiplier`）。

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;

static RE_QUERY_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)([?&](?:key|api_key|apikey|token|access_token|secret|password|auth)=)[^&\s"'>#]+"#,
    )
    .expect("valid query secret regex")
});
static RE_URL_USERINFO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(https?://)[^/@\s"']+:[^/@\s"']*@"#).expect("valid url userinfo regex")
});
static RE_BEARER_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(Bearer\s+)[A-Za-z0-9._\-~+/=]{6,}"#).expect("valid bearer regex")
});
static RE_RAW_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b(?:AIza[0-9A-Za-z_\-]{16,}|sk-[0-9A-Za-z_\-]{12,})"#)
        .expect("valid raw key regex")
});

/// 脱敏异常信息与 URL 查询串中的敏感凭据（防止 Gemini `?key=`、Bearer Token、Basic Auth 写入日志或回传客户端）
pub fn sanitize_error_text(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let s1 = RE_QUERY_SECRET.replace_all(raw, "${1}***");
    let s2 = RE_URL_USERINFO.replace_all(&s1, "${1}***@");
    let s3 = RE_BEARER_TOKEN.replace_all(&s2, "${1}***");
    RE_RAW_KEY
        .replace_all(&s3, |caps: &regex::Captures<'_>| {
            let m = caps.get(0).map_or("", |c| c.as_str());
            if m.starts_with("AIza") {
                "AIza***"
            } else {
                "sk-***"
            }
        })
        .into_owned()
}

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
pub(crate) fn is_explicit_non_thinking_model(model: &str) -> bool {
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

fn strip_images_in_blocks(blocks: &mut [Value]) -> bool {
    let mut modified = false;
    for blk in blocks.iter_mut() {
        let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(btype, "image" | "image_url" | "input_image") {
            *blk = json!({ "type": "text", "text": "[Unsupported Image]" });
            modified = true;
        } else if btype == "tool_result" {
            // 同步剥离 Anthropic tool_result.content[] 内嵌图片，避免纯文本上游报错
            if let Some(sub_arr) = blk.get_mut("content").and_then(Value::as_array_mut) {
                for sub in sub_arr.iter_mut() {
                    let st = sub.get("type").and_then(Value::as_str).unwrap_or("");
                    if matches!(st, "image" | "image_url" | "input_image") {
                        *sub = json!({ "type": "text", "text": "[Unsupported Image]" });
                        modified = true;
                    }
                }
            }
        }
    }
    modified
}

fn merge_oai_message_into(prev: &mut Value, cur: Value) {
    let prev_content = prev.get("content").cloned().unwrap_or(Value::Null);
    let cur_content = cur.get("content").cloned().unwrap_or(Value::Null);
    match (&prev_content, &cur_content) {
        (Value::String(a), Value::String(b)) => {
            if a.is_empty() {
                prev["content"] = Value::String(b.clone());
            } else if !b.is_empty() {
                prev["content"] = Value::String(format!("{a}\n\n{b}"));
            }
        }
        (Value::Null, other) if !other.is_null() => {
            prev["content"] = other.clone();
        }
        (_, Value::Null) => {}
        _ => {
            let mut merged = to_block_array(&prev_content);
            merged.extend(to_block_array(&cur_content));
            prev["content"] = Value::Array(merged);
        }
    }
    if let Some(cur_tcs) = cur.get("tool_calls").and_then(Value::as_array) {
        if !cur_tcs.is_empty() {
            let mut prev_tcs = prev
                .get("tool_calls")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            prev_tcs.extend(cur_tcs.clone());
            prev["tool_calls"] = Value::Array(prev_tcs);
        }
    }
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
        let mut stripped_any_thinking = false;
        for mut msg in orig_msgs {
            let role = msg
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            // 1. 抽取 messages 中的 role: "system" / "developer" 到顶层 system
            if cfg.merge_system_messages && (role == "system" || role == "developer") {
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
                    let mut msg_stripped_thinking = false;
                    let filtered: Vec<Value> = arr
                        .iter()
                        .filter(|blk| {
                            let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                            if btype == "thinking" {
                                if non_thinking_model {
                                    msg_stripped_thinking = true;
                                    return false;
                                }
                                let sig = blk
                                    .get("signature")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim();
                                let keep = !sig.is_empty();
                                if !keep {
                                    msg_stripped_thinking = true;
                                }
                                return keep;
                            }
                            if btype == "redacted_thinking" {
                                if non_thinking_model {
                                    msg_stripped_thinking = true;
                                    return false;
                                }
                                let data =
                                    blk.get("data").and_then(Value::as_str).unwrap_or("").trim();
                                let keep = !data.is_empty();
                                if !keep {
                                    msg_stripped_thinking = true;
                                }
                                return keep;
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
                    if msg_stripped_thinking {
                        stripped_any_thinking = true;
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

        // 若开启了顶层 thinking，检查当前轮次末尾/含 tool_use 的 assistant 消息是否缺少前置 thinking/redacted_thinking；
        // 避免剥离无签名 thinking 或跨协议历史后触发 Anthropic 400 "Expected 'thinking', but found 'tool_use'"
        if cfg.fix_thinking_signature
            && doc
                .get("thinking")
                .is_some_and(|t| t.get("type").and_then(Value::as_str) != Some("disabled"))
        {
            let last_plain_user_idx = cleaned.iter().rposition(|m| {
                m.get("role").and_then(Value::as_str) == Some("user")
                    && !m
                        .get("content")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| {
                            !arr.is_empty()
                                && arr.iter().all(|b| {
                                    b.get("type").and_then(Value::as_str) == Some("tool_result")
                                })
                        })
            });
            let start_check = last_plain_user_idx.map_or(0, |i| i + 1);
            let invalid_thinking_chain =
                cleaned[start_check..].iter().enumerate().any(|(rel, m)| {
                    if m.get("role").and_then(Value::as_str) != Some("assistant") {
                        return false;
                    }
                    let Some(arr) = m.get("content").and_then(Value::as_array) else {
                        return stripped_any_thinking
                            && start_check + rel == cleaned.len().saturating_sub(1);
                    };
                    if arr.is_empty() {
                        return false;
                    }
                    let first_t = arr[0].get("type").and_then(Value::as_str).unwrap_or("");
                    let starts_thinking = matches!(first_t, "thinking" | "redacted_thinking");
                    if starts_thinking {
                        return false;
                    }
                    let has_tool_use = arr
                        .iter()
                        .any(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"));
                    let is_tail_assistant = start_check + rel == cleaned.len().saturating_sub(1);
                    has_tool_use || (stripped_any_thinking && is_tail_assistant)
                });
            if invalid_thinking_chain {
                if let Some(obj) = doc.as_object_mut() {
                    obj.remove("thinking");
                    changed = true;
                }
            }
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
        if non_thinking_model {
            if let Some(obj) = doc.as_object_mut() {
                if obj.remove("thinking").is_some() {
                    changed = true;
                }
                if obj.remove("reasoning_effort").is_some() {
                    changed = true;
                }
                if obj.remove("reasoning").is_some() {
                    changed = true;
                }
            }
        }
        if let Some(orig) = doc.get("messages").and_then(Value::as_array).cloned() {
            let mut msgs = orig;
            let mut msgs_changed = false;

            // 1. 若存在多条或中途插入的 role: "system"，合并提升到开头唯一 system 消息
            if cfg.merge_system_messages {
                let sys_indices: Vec<usize> = msgs
                    .iter()
                    .enumerate()
                    .filter(|(_, m)| m.get("role").and_then(Value::as_str) == Some("system"))
                    .map(|(i, _)| i)
                    .collect();
                if sys_indices.len() > 1 || sys_indices.iter().any(|&i| i > 0) {
                    let mut sys_texts = Vec::new();
                    let mut non_sys = Vec::with_capacity(msgs.len());
                    for m in msgs {
                        if m.get("role").and_then(Value::as_str) == Some("system") {
                            let t = m
                                .get("content")
                                .map(extract_text_content)
                                .unwrap_or_default();
                            if !t.trim().is_empty() {
                                sys_texts.push(t.trim().to_string());
                            }
                        } else {
                            non_sys.push(m);
                        }
                    }
                    let mut next = Vec::with_capacity(non_sys.len() + 1);
                    if !sys_texts.is_empty() {
                        next.push(json!({ "role": "system", "content": sys_texts.join("\n\n") }));
                    }
                    next.extend(non_sys);
                    msgs = next;
                    msgs_changed = true;
                }
            }

            // 2. 清理空消息并合并连续同角色消息（保留 tool 独立消息）
            if cfg.normalize_role_alternation {
                let mut cleaned: Vec<Value> = Vec::with_capacity(msgs.len());
                for m in msgs {
                    let role = m.get("role").and_then(Value::as_str).unwrap_or("");
                    let has_tools = m
                        .get("tool_calls")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    if !has_tools && role != "tool" {
                        let non_empty = match m.get("content") {
                            Some(Value::String(s)) => !s.is_empty(),
                            Some(Value::Array(a)) => !a.is_empty(),
                            _ => false,
                        };
                        if !non_empty {
                            msgs_changed = true;
                            continue;
                        }
                    }
                    if matches!(role, "user" | "assistant") {
                        if let Some(prev) = cleaned.last_mut() {
                            if prev.get("role").and_then(Value::as_str) == Some(role) {
                                merge_oai_message_into(prev, m);
                                msgs_changed = true;
                                continue;
                            }
                        }
                    }
                    cleaned.push(m);
                }
                msgs = cleaned;
            }

            if msgs_changed {
                doc["messages"] = Value::Array(msgs);
                changed = true;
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
                if obj.remove("reasoning_effort").is_some() {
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
                if cfg.merge_system_messages && (role == "system" || role == "developer") {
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
                if cfg.merge_system_messages && (role == "system" || role == "developer") {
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

    // 可选图片块安全降级占位（messages 结构：Anthropic / OpenAI Completions，含 tool_result 内嵌图）
    if cfg.strip_images {
        if let Some(msgs) = doc.get_mut("messages").and_then(Value::as_array_mut) {
            for msg in msgs.iter_mut() {
                if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                    if strip_images_in_blocks(blocks) {
                        changed = true;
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
        return Some(sanitize_error_text(msg).chars().take(240).collect());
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
        return Some(sanitize_error_text(msg).chars().take(240).collect());
    }
    if let Some(code) = obj.get("code").and_then(Value::as_i64) {
        if !(0..400).contains(&code) {
            let msg = obj
                .get("msg")
                .or_else(|| obj.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("upstream gateway code error");
            return Some(
                sanitize_error_text(&format!("code={code}: {msg}"))
                    .chars()
                    .take(240)
                    .collect(),
            );
        }
    }
    None
}

/// 探测流式首包（可能是直接 JSON 错体，也可能是单/多行 SSE `data:` 错帧）中的伪 200 错误
pub fn detect_fake_200_in_sse_chunk(chunk_text: &str) -> Option<String> {
    if let Some(err) = detect_fake_200_error(chunk_text) {
        return Some(err);
    }
    let mut data_lines: Vec<String> = Vec::new();
    for raw_line in chunk_text.lines() {
        let trimmed = raw_line.trim_end_matches('\r');
        if trimmed.trim().is_empty() {
            if !data_lines.is_empty() {
                let joined = data_lines.join("\n");
                data_lines.clear();
                let payload = joined.trim();
                if !payload.is_empty() && payload != "[DONE]" {
                    if let Some(err) = detect_fake_200_error(payload) {
                        return Some(err);
                    }
                }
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
        let payload = joined.trim();
        if !payload.is_empty() && payload != "[DONE]" {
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
    // 仅明确本地自建模型（ollama/、lmstudio、local/）或显式 :free 免费模型按 $0 计费，
    // 绝不因包含 `:` 误伤 OpenRouter (`:thinking`/`:nitro`)、Bedrock (`:0`) 或微调 (`ft:...`) 模型。
    if m == "ollama"
        || m.starts_with("ollama/")
        || m.contains("ollama/")
        || m == "local"
        || m.starts_with("local/")
        || m.starts_with("local-")
        || m.contains("lmstudio")
        || m.contains("lm-studio")
        || m.ends_with(":free")
    {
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
        // 明确本地模型计 $0，OpenRouter :thinking / Bedrock :0 / 微调 ft: 正常计费
        assert_eq!(default_model_pricing("ollama/qwen3:32b").0, 0.0);
        assert_eq!(
            default_model_pricing("meta-llama/llama-3.3-70b:free").0,
            0.0
        );
        assert!(default_model_pricing("anthropic/claude-sonnet-4:thinking").0 > 0.0);
        assert!(default_model_pricing("us.anthropic.claude-sonnet-4-20250514-v1:0").0 > 0.0);
        assert!(default_model_pricing("ft:gpt-4o-2024-08-06:org::123").0 > 0.0);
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

    #[test]
    fn rectifier_removes_top_thinking_strips_nested_tool_images_and_parses_multiline_sse() {
        let cfg = RectifierConfig {
            strip_images: true,
            ..RectifierConfig::default()
        };
        // 1. 无签名 thinking 清洗导致末尾 assistant 以 tool_use 开头时，必须同步移除顶层 thinking，
        // 并同时提取 developer 角色与剥离 tool_result.content[] 内嵌图片
        let anth = json!({
            "model": "claude-sonnet-4-5",
            "thinking": { "type": "enabled", "budget_tokens": 2048 },
            "messages": [
                { "role": "developer", "content": "Always verify." },
                {
                    "role": "assistant",
                    "content": [
                        { "type": "thinking", "thinking": "unsigned broken" },
                        { "type": "tool_use", "id": "tu_1", "name": "read", "input": {} }
                    ]
                },
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "tu_1",
                            "content": [
                                { "type": "text", "text": "screenshot" },
                                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AA==" } }
                            ]
                        }
                    ]
                }
            ]
        });
        let (anth_out, changed) = rectify_request("anthropic-messages", &anth, &cfg);
        assert!(changed);
        assert!(anth_out.get("thinking").is_none());
        assert!(anth_out["system"]
            .as_str()
            .unwrap()
            .contains("Always verify."));
        assert_eq!(
            anth_out["messages"][1]["content"][0]["content"][1]["text"],
            "[Unsupported Image]"
        );

        // 2. 非思考 OpenAI 模型（如 gpt-4o）剥离 reasoning_effort，同时提取中间 system、合并连续同角色并保留 tool
        let oai_non = json!({
            "model": "gpt-4o",
            "reasoning_effort": "high",
            "messages": [
                { "role": "user", "content": "u1" },
                { "role": "system", "content": "sys mid" },
                { "role": "user", "content": "u2" }
            ]
        });
        let (oai_out, _) =
            rectify_request("openai-completions", &oai_non, &RectifierConfig::default());
        assert!(oai_out.get("reasoning_effort").is_none());
        assert_eq!(oai_out["messages"][0]["role"], "system");
        assert_eq!(oai_out["messages"][1]["role"], "user");
        assert_eq!(oai_out["messages"].as_array().unwrap().len(), 2);

        let oai_think = json!({
            "model": "o3",
            "reasoning_effort": "high",
            "messages": [{ "role": "user", "content": "hi" }]
        });
        let (oai_think_out, _) = rectify_request(
            "openai-completions",
            &oai_think,
            &RectifierConfig::default(),
        );
        assert_eq!(oai_think_out["reasoning_effort"], "high");

        // 3. WHATWG 多行 data: 拼接检测伪 200 错误 + 凭据脱敏
        let sse = "data: {\"error\":{\"message\":\"upstream bad https://x.test?key=AIzaSySecretKey1234567890\"}}\n\n";
        let err = detect_fake_200_in_sse_chunk(sse).unwrap();
        assert!(!err.contains("AIzaSySecret"));
        let multi_sse = "data: {\"error\":\ndata: {\"message\":\"quota exceeded\"}}\n\n";
        assert!(detect_fake_200_in_sse_chunk(multi_sse).is_some());
    }
}
