/**
 * 确定性 3 态熔断器与费用估算器（Node Web 端）
 *
 * 状态机不变量：
 * - Closed -> Open：连续可恢复失败 >= threshold（默认 3）或 immediateOpen=true
 * - Open -> HalfOpen：冷却到期后仅放行 1 个并发探测请求（probeInFlight 互斥）
 * - HalfOpen -> Closed：探测首字节成功，重置退避计数
 * - HalfOpen -> Open：探测失败，冷却指数退避（1x -> 2x -> 4x -> 8x，上限 8x）
 * - Open（全熔断强行试探）-> Open：保持当前 backoffStep，绝不重置回 1x
 */
import { estimateCostWithCache } from './rectifier.js'

export class CircuitBreakerRegistry {
  constructor({ threshold = 3, cooldownSecs = 30 } = {}) {
    this.threshold = Math.max(1, Number(threshold) || 3)
    this.cooldownMs = Math.max(5, Number(cooldownSecs) || 30) * 1000
    this.states = new Map()
  }

  configure({ threshold, cooldownSecs } = {}) {
    if (threshold != null) this.threshold = Math.max(1, Number(threshold) || 3)
    if (cooldownSecs != null) this.cooldownMs = Math.max(5, Number(cooldownSecs) || 30) * 1000
  }

  _get(providerId) {
    let s = this.states.get(providerId)
    if (!s) {
      s = {
        state: 'closed',
        consecutiveFailures: 0,
        backoffStep: 0,
        openUntilMs: 0,
        probeInFlight: false,
        lastError: '',
        lastChangedAt: 0,
      }
      this.states.set(providerId, s)
    }
    return s
  }

  canAttempt(providerId, nowMs = Date.now()) {
    const s = this._get(providerId)
    if (s.state === 'closed') return true
    if (s.state === 'open') {
      if (nowMs >= s.openUntilMs) {
        s.state = 'half_open'
        s.probeInFlight = true
        s.lastChangedAt = nowMs
        return true
      }
      return false
    }
    // half_open: 严格单并发探测
    if (!s.probeInFlight) {
      s.probeInFlight = true
      return true
    }
    return false
  }

  /** 释放未结算（如连接中断/取消）的 HalfOpen 探针互斥锁，防止永久死锁 */
  releaseProbe(providerId) {
    const s = this.states.get(providerId)
    if (s && s.state === 'half_open' && s.probeInFlight) {
      s.probeInFlight = false
    }
  }

  recordSuccess(providerId, nowMs = Date.now()) {
    const s = this._get(providerId)
    s.state = 'closed'
    s.consecutiveFailures = 0
    s.backoffStep = 0
    s.openUntilMs = 0
    s.probeInFlight = false
    s.lastError = ''
    s.lastChangedAt = nowMs
  }

  recordFailure(providerId, { nowMs = Date.now(), immediateOpen = false, error = '' } = {}) {
    const s = this._get(providerId)
    s.lastError = String(error || '').slice(0, 240)
    s.lastChangedAt = nowMs
    if (s.state === 'half_open') {
      s.probeInFlight = false
      s.backoffStep = Math.min(3, s.backoffStep + 1)
      const wait = this.cooldownMs * (1 << s.backoffStep)
      s.state = 'open'
      s.openUntilMs = nowMs + wait
      return
    }
    // 全员熔断强行试探主线路再次失败时，保留原退避阶梯
    if (s.state === 'open') {
      s.probeInFlight = false
      const wait = this.cooldownMs * (1 << s.backoffStep)
      s.openUntilMs = Math.max(s.openUntilMs, nowMs + wait)
      return
    }
    s.consecutiveFailures += 1
    if (immediateOpen || s.consecutiveFailures >= this.threshold) {
      s.state = 'open'
      s.backoffStep = 0
      s.openUntilMs = nowMs + this.cooldownMs
      s.probeInFlight = false
    }
  }

  reset(providerId) {
    if (providerId) this.states.delete(providerId)
    else this.states.clear()
  }

  snapshot(nowMs = Date.now()) {
    const out = {}
    for (const [id, s] of this.states.entries()) {
      const remainingMs = s.state === 'open' ? Math.max(0, s.openUntilMs - nowMs) : 0
      out[id] = {
        state: s.state,
        consecutiveFailures: s.consecutiveFailures,
        cooldownRemainingSecs: Math.ceil(remainingMs / 1000),
        lastError: s.lastError,
      }
    }
    return out
  }
}

/** 仅对首字节前可恢复的状态码执行 Failover */
export function isFailoverStatus(status) {
  return status === 0 || [401, 403, 408, 429, 500, 502, 503, 504, 529].includes(Number(status))
}

/** 统一委托 rectifier.js 单一权威计价表，避免双表漂移 */
export function estimateCostUsd(modelId, inputTokens = 0, outputTokens = 0) {
  return estimateCostWithCache(modelId, { inputTokens, outputTokens })
}
