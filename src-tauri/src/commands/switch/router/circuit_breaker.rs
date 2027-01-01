//! 确定性 3 态熔断器与费用估算器（Rust 桌面端）
//!
//! 状态机不变量（与 Node 端 `scripts/switch/circuit-breaker.js` 完全一致）：
//! - Closed -> Open：连续可恢复失败 >= threshold 或 immediate_open=true
//! - Open -> HalfOpen：冷却到期后仅放行 1 个并发探测请求（`probe_in_flight` 互斥）
//! - HalfOpen -> Closed：探测首字节成功，重置退避计数
//! - HalfOpen -> Open：探测失败，冷却指数退避（1x -> 2x -> 4x -> 8x）
//! - Open（全熔断强行试探）-> Open：保持当前 `backoff_step` 与冷却，绝不退回 1x

use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BreakerState {
    Closed,
    Open,
    HalfOpen,
}

impl BreakerState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Open => "open",
            Self::HalfOpen => "half_open",
        }
    }
}

#[derive(Debug, Clone)]
struct Entry {
    state: BreakerState,
    consecutive_failures: u32,
    backoff_step: u32,
    open_until_ms: u64,
    probe_in_flight: bool,
    last_error: String,
}

impl Default for Entry {
    fn default() -> Self {
        Self {
            state: BreakerState::Closed,
            consecutive_failures: 0,
            backoff_step: 0,
            open_until_ms: 0,
            probe_in_flight: false,
            last_error: String::new(),
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug)]
pub struct CircuitBreakerRegistry {
    threshold: u32,
    cooldown_ms: u64,
    entries: HashMap<String, Entry>,
}

impl CircuitBreakerRegistry {
    pub fn new(threshold: u32, cooldown_secs: u64) -> Self {
        Self {
            threshold: threshold.max(1),
            cooldown_ms: cooldown_secs.max(5) * 1000,
            entries: HashMap::new(),
        }
    }

    pub fn configure(&mut self, threshold: u32, cooldown_secs: u64) {
        self.threshold = threshold.max(1);
        self.cooldown_ms = cooldown_secs.max(5) * 1000;
    }

    pub fn can_attempt(&mut self, provider_id: &str, now: u64) -> bool {
        let entry = self.entries.entry(provider_id.to_string()).or_default();
        match entry.state {
            BreakerState::Closed => true,
            BreakerState::Open => {
                if now >= entry.open_until_ms {
                    entry.state = BreakerState::HalfOpen;
                    entry.probe_in_flight = true;
                    true
                } else {
                    false
                }
            }
            BreakerState::HalfOpen => {
                if !entry.probe_in_flight {
                    entry.probe_in_flight = true;
                    true
                } else {
                    false
                }
            }
        }
    }

    /// 释放未提交结果（如客户端提前取消/断开）的 HalfOpen 试探互斥锁，防止线路永久卡死
    pub fn release_probe_if_in_flight(&mut self, provider_id: &str) {
        if let Some(entry) = self.entries.get_mut(provider_id) {
            if entry.state == BreakerState::HalfOpen && entry.probe_in_flight {
                entry.probe_in_flight = false;
            }
        }
    }

    #[allow(dead_code)]
    pub fn reset(&mut self, provider_id: &str) {
        let trimmed = provider_id.trim();
        if trimmed.is_empty() {
            self.entries.clear();
        } else {
            self.entries.remove(trimmed);
        }
    }

    pub fn record_success(&mut self, provider_id: &str) {
        let entry = self.entries.entry(provider_id.to_string()).or_default();
        entry.state = BreakerState::Closed;
        entry.consecutive_failures = 0;
        entry.backoff_step = 0;
        entry.open_until_ms = 0;
        entry.probe_in_flight = false;
        entry.last_error.clear();
    }

    pub fn record_failure(
        &mut self,
        provider_id: &str,
        now: u64,
        immediate_open: bool,
        error: &str,
    ) {
        let entry = self.entries.entry(provider_id.to_string()).or_default();
        entry.last_error = error.chars().take(240).collect();
        if entry.state == BreakerState::HalfOpen {
            entry.probe_in_flight = false;
            entry.backoff_step = (entry.backoff_step + 1).min(3);
            let wait = self.cooldown_ms.saturating_mul(1u64 << entry.backoff_step);
            entry.state = BreakerState::Open;
            entry.open_until_ms = now.saturating_add(wait);
            return;
        }
        // 全员熔断时强行试探主线路若依然失败，必须保留已有退避阶梯，绝不归零回到 1x
        if entry.state == BreakerState::Open {
            entry.probe_in_flight = false;
            let wait = self.cooldown_ms.saturating_mul(1u64 << entry.backoff_step);
            entry.open_until_ms = entry.open_until_ms.max(now.saturating_add(wait));
            return;
        }
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        if immediate_open || entry.consecutive_failures >= self.threshold {
            entry.state = BreakerState::Open;
            entry.backoff_step = 0;
            entry.open_until_ms = now.saturating_add(self.cooldown_ms);
            entry.probe_in_flight = false;
        }
    }

    pub fn snapshot(&self, now: u64) -> Value {
        let mut map = serde_json::Map::new();
        for (id, e) in &self.entries {
            let rem_ms = if e.state == BreakerState::Open {
                e.open_until_ms.saturating_sub(now)
            } else {
                0
            };
            map.insert(
                id.clone(),
                json!({
                    "state": e.state.as_str(),
                    "consecutiveFailures": e.consecutive_failures,
                    "cooldownRemainingSecs": rem_ms.div_ceil(1000),
                    "lastError": e.last_error,
                }),
            );
        }
        Value::Object(map)
    }
}

pub fn is_failover_status(status: u16) -> bool {
    matches!(
        status,
        0 | 401 | 403 | 408 | 429 | 500 | 502 | 503 | 504 | 529
    )
}

/// 统一委托 `rectifier::estimate_cost_with_cache` 单一权威计价表，避免双表漂移
#[allow(dead_code)]
pub fn estimate_cost_usd(model_id: &str, input_tokens: i64, output_tokens: i64) -> f64 {
    super::rectifier::estimate_cost_with_cache(model_id, input_tokens, output_tokens, 0, 0, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_state_transitions_and_exponential_backoff() {
        let mut cb = CircuitBreakerRegistry::new(2, 10);
        assert!(cb.can_attempt("p1", 1000));
        cb.record_failure("p1", 1000, false, "502");
        assert!(cb.can_attempt("p1", 1001));
        cb.record_failure("p1", 1001, false, "502");
        assert!(!cb.can_attempt("p1", 5000));
        // 冷却到期进入 HalfOpen，仅放行 1 个并发探测
        assert!(cb.can_attempt("p1", 12000));
        assert!(!cb.can_attempt("p1", 12001));
        // 若探测请求中途取消，必须释放 probe_in_flight，避免永久死锁
        cb.release_probe_if_in_flight("p1");
        assert!(cb.can_attempt("p1", 12002));
        // 探测失败指数退避 20s
        cb.record_failure("p1", 12050, false, "503");
        assert!(!cb.can_attempt("p1", 25000));
        // Open 状态强行试探失败不得重置 backoff_step
        cb.record_failure("p1", 25001, false, "503");
        assert!(!cb.can_attempt("p1", 36000));
        assert!(cb.can_attempt("p1", 46000));
        cb.record_success("p1");
        assert_eq!(cb.snapshot(46050)["p1"]["state"], "closed");
    }
}
