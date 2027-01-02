//! 确定性 3 态熔断器与费用估算器（Rust 桌面端）
//!
//! 状态机不变量（与 Node 端 `scripts/switch/circuit-breaker.js` 完全一致）：
//! - Closed -> Open：连续可恢复失败 >= threshold 或 immediate_open=true
//! - Open -> HalfOpen：冷却到期后仅放行 1 个并发探测请求（`probe_in_flight` + `probe_lease_id` 互斥）
//! - HalfOpen -> Closed：探测首字节成功，重置退避计数
//! - HalfOpen -> Open：探测失败，冷却指数退避（1x -> 2x -> 4x -> 8x）
//! - Open（全熔断强行试探）-> Open：保持当前 `backoff_step` 与原 `open_until_ms`，绝不退回 1x 或无限顺延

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
    probe_lease_id: u64,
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
            probe_lease_id: 0,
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
    next_lease_id: u64,
    entries: HashMap<String, Entry>,
}

impl CircuitBreakerRegistry {
    pub fn new(threshold: u32, cooldown_secs: u64) -> Self {
        Self {
            threshold: threshold.max(1),
            cooldown_ms: cooldown_secs.max(5) * 1000,
            next_lease_id: 1,
            entries: HashMap::new(),
        }
    }

    pub fn configure(&mut self, threshold: u32, cooldown_secs: u64) {
        self.threshold = threshold.max(1);
        self.cooldown_ms = cooldown_secs.max(5) * 1000;
    }

    /// 无副作用只读状态检查：判断该候选线路此刻是否具备尝试资格（绝不抢占探针锁）
    pub fn peek_can_attempt(&self, provider_id: &str, now: u64) -> bool {
        let Some(entry) = self.entries.get(provider_id) else {
            return true;
        };
        match entry.state {
            BreakerState::Closed => true,
            BreakerState::Open => now >= entry.open_until_ms,
            BreakerState::HalfOpen => !entry.probe_in_flight,
        }
    }

    /// 无副作用检查某候选当前是否处于 HalfOpen 且已有探针在途
    pub fn is_probe_in_flight(&self, provider_id: &str) -> bool {
        self.entries
            .get(provider_id)
            .is_some_and(|e| e.state == BreakerState::HalfOpen && e.probe_in_flight)
    }

    /// 检查候选集合中是否已有任意站点处于 HalfOpen 探针在途（存在时严禁触发 all_open_forced 击穿）
    pub fn has_any_probe_in_flight(&self, provider_ids: &[&str]) -> bool {
        provider_ids.iter().any(|id| self.is_probe_in_flight(id))
    }

    /// 惰性单站尝试抢锁：
    /// - 返回 `Some(0)` 表示线路 Closed，可直接请求且无需探针租约；
    /// - 返回 `Some(lease_id)` (> 0) 表示成功抢占 HalfOpen 探针租约，退出时必须归还或提交结果；
    /// - 返回 `None` 表示熔断冷却中或已有其他并发探针在途，拒绝放行。
    pub fn try_acquire_attempt(&mut self, provider_id: &str, now: u64) -> Option<u64> {
        let next_id = self.next_lease_id;
        let entry = self.entries.entry(provider_id.to_string()).or_default();
        match entry.state {
            BreakerState::Closed => Some(0),
            BreakerState::Open => {
                if now >= entry.open_until_ms {
                    let lease_id = next_id;
                    self.next_lease_id = next_id.wrapping_add(1).max(1);
                    entry.state = BreakerState::HalfOpen;
                    entry.probe_in_flight = true;
                    entry.probe_lease_id = lease_id;
                    Some(lease_id)
                } else {
                    None
                }
            }
            BreakerState::HalfOpen => {
                if !entry.probe_in_flight {
                    let lease_id = next_id;
                    self.next_lease_id = next_id.wrapping_add(1).max(1);
                    entry.probe_in_flight = true;
                    entry.probe_lease_id = lease_id;
                    Some(lease_id)
                } else {
                    None
                }
            }
        }
    }

    /// 兼容旧接口：等价于 `try_acquire_attempt().is_some()`
    #[allow(dead_code)]
    pub fn can_attempt(&mut self, provider_id: &str, now: u64) -> bool {
        self.try_acquire_attempt(provider_id, now).is_some()
    }

    /// 按租约 ID 释放未提交结果的 HalfOpen 探针互斥锁，避免旧请求误释放新请求的探针锁
    pub fn release_probe_lease(&mut self, provider_id: &str, lease_id: u64) {
        if lease_id == 0 {
            return;
        }
        if let Some(entry) = self.entries.get_mut(provider_id) {
            if entry.state == BreakerState::HalfOpen
                && entry.probe_in_flight
                && entry.probe_lease_id == lease_id
            {
                entry.probe_in_flight = false;
                entry.probe_lease_id = 0;
            }
        }
    }

    /// 释放未提交结果（如客户端提前取消/断开）的 HalfOpen 试探互斥锁，防止线路永久卡死
    #[allow(dead_code)]
    pub fn release_probe_if_in_flight(&mut self, provider_id: &str) {
        if let Some(entry) = self.entries.get_mut(provider_id) {
            if entry.state == BreakerState::HalfOpen && entry.probe_in_flight {
                entry.probe_in_flight = false;
                entry.probe_lease_id = 0;
            }
        }
    }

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
        entry.probe_lease_id = 0;
        entry.last_error.clear();
    }

    pub fn record_failure(
        &mut self,
        provider_id: &str,
        now: u64,
        immediate_open: bool,
        error: &str,
    ) {
        let clean_error = super::rectifier::sanitize_error_text(error);
        let entry = self.entries.entry(provider_id.to_string()).or_default();
        entry.last_error = clean_error.chars().take(240).collect();
        if entry.state == BreakerState::HalfOpen {
            entry.probe_in_flight = false;
            entry.probe_lease_id = 0;
            entry.backoff_step = (entry.backoff_step + 1).min(3);
            let wait = self.cooldown_ms.saturating_mul(1u64 << entry.backoff_step);
            entry.state = BreakerState::Open;
            entry.open_until_ms = now.saturating_add(wait);
            return;
        }
        // 全员熔断时强行试探主线路若依然失败：保留原有 backoff_step 与既有 open_until_ms，
        // 严禁继续滑动推迟冷却到期时间（避免高重试频率下熔断永久无法恢复）。
        if entry.state == BreakerState::Open {
            entry.probe_in_flight = false;
            entry.probe_lease_id = 0;
            if entry.open_until_ms == 0 {
                let wait = self.cooldown_ms.saturating_mul(1u64 << entry.backoff_step);
                entry.open_until_ms = now.saturating_add(wait);
            }
            return;
        }
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        if immediate_open || entry.consecutive_failures >= self.threshold {
            entry.state = BreakerState::Open;
            entry.backoff_step = 0;
            entry.open_until_ms = now.saturating_add(self.cooldown_ms);
            entry.probe_in_flight = false;
            entry.probe_lease_id = 0;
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
        assert!(cb.peek_can_attempt("p1", 1000));
        assert_eq!(cb.try_acquire_attempt("p1", 1000), Some(0));
        cb.record_failure("p1", 1000, false, "502");
        assert_eq!(cb.try_acquire_attempt("p1", 1001), Some(0));
        cb.record_failure("p1", 1001, false, "502");
        assert!(!cb.peek_can_attempt("p1", 5000));
        assert_eq!(cb.try_acquire_attempt("p1", 5000), None);
        // 冷却到期进入 HalfOpen，peek 无副作用且仅放行 1 个并发探测
        assert!(cb.peek_can_attempt("p1", 12000));
        assert!(!cb.is_probe_in_flight("p1"));
        let lease1 = cb.try_acquire_attempt("p1", 12000).unwrap();
        assert!(lease1 > 0);
        assert!(cb.is_probe_in_flight("p1"));
        assert_eq!(cb.try_acquire_attempt("p1", 12001), None);
        // 若探测请求中途取消，必须释放 probe_in_flight，避免永久死锁
        cb.release_probe_lease("p1", lease1);
        assert!(!cb.is_probe_in_flight("p1"));
        let lease2 = cb.try_acquire_attempt("p1", 12002).unwrap();
        // 旧租约无法误释放新租约
        cb.release_probe_lease("p1", lease1);
        assert!(cb.is_probe_in_flight("p1"));
        // 探测失败指数退避 20s -> open_until_ms = 32050
        cb.record_failure("p1", 12050, false, "503?key=AIzaSySecret12345678901234");
        assert!(!cb.snapshot(12050)["p1"]["lastError"]
            .as_str()
            .unwrap()
            .contains("AIzaSySecret"));
        assert_eq!(cb.try_acquire_attempt("p1", 25000), None);
        // Open 状态强行试探失败不得重置 backoff_step，也不得滑动推迟 open_until_ms (32050)
        cb.record_failure("p1", 25001, false, "503");
        assert_eq!(cb.try_acquire_attempt("p1", 31000), None);
        // 32050 准时冷却到期进入 HalfOpen，且再失败时退避步进至 40s (证明 backoff_step 未归零)
        let lease3 = cb.try_acquire_attempt("p1", 32050).unwrap();
        assert!(lease3 > lease2);
        cb.record_failure("p1", 32100, false, "503");
        assert_eq!(cb.try_acquire_attempt("p1", 70000), None);
        assert!(cb.try_acquire_attempt("p1", 72100).is_some());
        cb.record_success("p1");
        assert_eq!(cb.snapshot(72150)["p1"]["state"], "closed");
    }
}
