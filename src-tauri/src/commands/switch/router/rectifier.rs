//! 本地智能路由协议整流器（Rectifier）与缓存 Token 精准计费（Rust 桌面端）
//!
//! 专治第三方中转站 / 兼容层与 Claude Code / Codex / Gemini CLI 联调的经典异常：
//! 1. Thinking / Signature 块不兼容自动清洗（剥离缺失或损坏 signature 的 thinking 块）；
//! 2. `messages` 中的 `role: "system"` 自动合并抽取到顶层 `system`（Anthropic Messages 协议要求）；
//! 3. 连续同角色消息合并与空内容块清理（避免 400 invalid role alternation）；
//! 4. 伪 200 错误体探测（识别中转站 HTTP 200 却返回 `{"error":...}`，触发熔断自动 Failover）。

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
}

fn default_true() -> bool {
    true
}
fn default_idle_secs() -> u64 {
    90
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
        }
    }
}

fn extract_text_content(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|b| {
                if b.get("type").and_then(Value::as_str) == Some("text") {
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

/// 纯函数请求整流：返回整流后的请求体及是否命中了修复规则
pub fn rectify_request(protocol: &str, body: &Value, cfg: &RectifierConfig) -> (Value, bool) {
    if !cfg.enabled || !body.is_object() {
        return (body.clone(), false);
    }
    let mut doc = body.clone();
    let mut changed = false;

    if protocol == "anthropic-messages" {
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
            // 2. 清理无有效 signature 的 thinking 块与空文本块
            if cfg.fix_thinking_signature {
                if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                    let before_len = arr.len();
                    let filtered: Vec<Value> = arr
                        .iter()
                        .filter(|blk| {
                            let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                            if btype == "thinking" {
                                let sig = blk
                                    .get("signature")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim();
                                return !sig.is_empty();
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
        if changed {
            doc["messages"] = Value::Array(cleaned);
        }
    } else if protocol == "openai-completions" && cfg.normalize_role_alternation {
        if let Some(orig) = doc.get("messages").and_then(Value::as_array).cloned() {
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
            if filtered.len() != doc["messages"].as_array().map(|a| a.len()).unwrap_or(0) {
                doc["messages"] = Value::Array(filtered);
                changed = true;
            }
        }
    }

    // 可选图片块安全降级占位：防止纯文本模型或中转站收到图片块后整段对话报错崩溃
    if cfg.strip_images {
        if let Some(msgs) = doc.get_mut("messages").and_then(Value::as_array_mut) {
            for msg in msgs.iter_mut() {
                if let Some(blocks) = msg.get_mut("content").and_then(Value::as_array_mut) {
                    for blk in blocks.iter_mut() {
                        let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                        if btype == "image" || btype == "image_url" || btype == "input_image" {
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

/// 精准模型单价（每百万 Token 美元：input, output, cache_read, cache_write）
pub fn default_model_pricing(model: &str) -> (f64, f64, f64, f64) {
    let m = model.trim().to_ascii_lowercase();
    if m.contains("claude") && m.contains("opus") {
        (15.0, 75.0, 1.5, 18.75)
    } else if m.contains("claude") && m.contains("haiku") {
        (0.8, 4.0, 0.08, 1.0)
    } else if m.contains("claude") {
        (3.0, 15.0, 0.3, 3.75)
    } else if m.contains("gpt-5") || m.contains("codex") {
        (2.0, 8.0, 0.2, 2.0)
    } else if m.contains("gpt-4o-mini") || m.contains("gpt-4.1-mini") || m.contains("o4-mini") {
        (0.4, 1.6, 0.1, 0.4)
    } else if m.contains("gpt-4") || m.contains("o3") {
        (2.5, 10.0, 0.625, 2.5)
    } else if m.contains("gemini") && m.contains("flash") {
        (0.15, 0.6, 0.0375, 0.15)
    } else if m.contains("gemini") {
        (1.25, 5.0, 0.3125, 1.25)
    } else if m.contains("deepseek") && m.contains("reasoner") {
        (0.55, 2.19, 0.14, 0.55)
    } else if m.contains("deepseek") {
        (0.27, 1.1, 0.07, 0.27)
    } else if m.contains("kimi") {
        (0.6, 2.5, 0.15, 0.6)
    } else if m.contains("qwen") {
        (0.4, 1.2, 0.1, 0.4)
    } else if m.contains("minimax") {
        (0.3, 1.2, 0.03, 0.3)
    } else {
        (1.0, 3.0, 0.1, 1.0)
    }
}

pub fn estimate_cost_with_cache(
    model: &str,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    custom_override: Option<(f64, f64, f64, f64)>,
) -> f64 {
    let (pin, pout, pcr, pcw) = custom_override.unwrap_or_else(|| default_model_pricing(model));
    let cost = (input_tokens.max(0) as f64 / 1_000_000.0) * pin
        + (output_tokens.max(0) as f64 / 1_000_000.0) * pout
        + (cache_read_tokens.max(0) as f64 / 1_000_000.0) * pcr
        + (cache_write_tokens.max(0) as f64 / 1_000_000.0) * pcw;
    (cost * 1_000_000.0).round() / 1_000_000.0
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
}
