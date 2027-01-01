/**
 * 确定性 3 态熔断器与费用估算器（Node Web 端）
 *
 * 状态机不变量：
 * - Closed -> Open：连续可恢复失败 >= threshold（默认 3）或 immediateOpen=true
 * - Open -> HalfOpen：冷却到期后仅放行 1 个并发探测请求（probeInFlight 互斥）
 * - HalfOpen -> Closed：探测首字节成功，重置退避计数
 * - HalfOpen -> Open：探测失败，冷却指数退避（1x -> 2x -> 4x -> 8x，上限 8x）
 */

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

/** 估算单次请求费用（USD / 1M tokens 常用基准表，本地模型返回 0） */
export function estimateCostUsd(modelId, inputTokens = 0, outputTokens = 0) {
  const inp = Math.max(0, Number(inputTokens) || 0)
  const out = Math.max(0, Number(outputTokens) || 0)
  if (!inp && !out) return 0
  const m = String(modelId || '').toLowerCase()
  if (m.includes('ollama') || m.includes('local') || m.includes(':')) return 0
  // [inputUsdPer1M, outputUsdPer1M]
  const table = [
    ['claude-opus', [15.0, 75.0]],
    ['claude-sonnet', [3.0, 15.0]],
    ['claude-haiku', [0.8, 4.0]],
    ['gpt-5', [2.5, 10.0]],
    ['gpt-4o-mini', [0.15, 0.6]],
    ['gpt-4o', [2.5, 10.0]],
    ['o3-mini', [1.1, 4.4]],
    ['o3', [2.0, 8.0]],
    ['deepseek-reasoner', [0.55, 2.19]],
    ['deepseek', [0.27, 1.1]],
    ['gemini-2.5-pro', [1.25, 10.0]],
    ['gemini-2.5-flash', [0.15, 0.6]],
    ['minimax', [0.3, 1.2]],
    ['kimi', [0.6, 2.5]],
    ['glm', [0.5, 2.0]],
    ['qwen', [0.4, 1.2]],
  ]
  for (const [needle, [inRate, outRate]] of table) {
    if (m.includes(needle)) {
      return Math.round(((inp * inRate + out * outRate) / 1_000_000) * 1e6) / 1e6
    }
  }
  // 通用默认估算（$1 / $3 per 1M）
  return Math.round(((inp * 1.0 + out * 3.0) / 1_000_000) * 1e6) / 1e6
}
