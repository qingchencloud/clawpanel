/**
 * 本地智能路由协议整流器（Rectifier）与缓存 Token 精准计费（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/router/rectifier.rs` 共用
 * `tests/fixtures/switch/rectifier-cases.json` 黄金用例并保持 100% 语义一致。
 */

export const DEFAULT_RECTIFIER_CONFIG = Object.freeze({
  enabled: true,
  fixThinkingSignature: true,
  mergeSystemMessages: true,
  detectFake200Error: true,
  normalizeRoleAlternation: true,
  stripImages: false,
  streamIdleTimeoutSecs: 90,
})

export function normalizeRectifierConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: src.enabled !== false,
    fixThinkingSignature: src.fixThinkingSignature !== false,
    mergeSystemMessages: src.mergeSystemMessages !== false,
    detectFake200Error: src.detectFake200Error !== false,
    normalizeRoleAlternation: src.normalizeRoleAlternation !== false,
    stripImages: Boolean(src.stripImages),
    streamIdleTimeoutSecs: Math.min(600, Math.max(10, Number(src.streamIdleTimeoutSecs) || 90)),
  }
}

function extractText(val) {
  if (typeof val === 'string') return val
  if (Array.isArray(val)) {
    return val
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
  }
  return ''
}

function toBlockArray(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return Array.isArray(content) ? [...content] : []
}

export function rectifyRequest(protocol, body, rawCfg = DEFAULT_RECTIFIER_CONFIG) {
  const cfg = normalizeRectifierConfig(rawCfg)
  if (!cfg.enabled || !body || typeof body !== 'object' || Array.isArray(body)) {
    return { body, changed: false }
  }
  const doc = structuredClone(body)
  let changed = false

  if (protocol === 'anthropic-messages') {
    const extraSystems = []
    const origMsgs = Array.isArray(doc.messages) ? doc.messages : []
    const cleaned = []

    for (const msg of origMsgs) {
      if (!msg || typeof msg !== 'object') { changed = true; continue }
      const role = String(msg.role || '')
      if (cfg.mergeSystemMessages && role === 'system') {
        const txt = extractText(msg.content).trim()
        if (txt) extraSystems.push(txt)
        changed = true
        continue
      }
      if (cfg.fixThinkingSignature && Array.isArray(msg.content)) {
        const beforeLen = msg.content.length
        msg.content = msg.content.filter(blk => {
          if (!blk || typeof blk !== 'object') return false
          if (blk.type === 'thinking') return Boolean(String(blk.signature || '').trim())
          if (blk.type === 'text') return Boolean(blk.text)
          return true
        })
        if (msg.content.length !== beforeLen) changed = true
      }
      const isEmpty = typeof msg.content === 'string'
        ? !msg.content
        : (Array.isArray(msg.content) ? !msg.content.length : true)
      if (isEmpty) { changed = true; continue }

      if (cfg.normalizeRoleAlternation && cleaned.length && cleaned[cleaned.length - 1].role === role) {
        const prev = cleaned[cleaned.length - 1]
        prev.content = [...toBlockArray(prev.content), ...toBlockArray(msg.content)]
        changed = true
        continue
      }
      cleaned.push(msg)
    }

    if (extraSystems.length) {
      const joined = extraSystems.join('\n\n')
      if (typeof doc.system === 'string' && doc.system.trim()) {
        doc.system = `${doc.system.trim()}\n\n${joined}`
      } else if (Array.isArray(doc.system)) {
        doc.system = [...doc.system, { type: 'text', text: joined }]
      } else {
        doc.system = joined
      }
    }
    if (changed) doc.messages = cleaned
  } else if (protocol === 'openai-completions' && cfg.normalizeRoleAlternation && Array.isArray(doc.messages)) {
    const filtered = doc.messages.filter(m => {
      if (!m || typeof m !== 'object') return false
      if (m.role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length)) return true
      if (typeof m.content === 'string') return Boolean(m.content)
      if (Array.isArray(m.content)) return m.content.length > 0
      return false
    })
    if (filtered.length !== doc.messages.length) {
      doc.messages = filtered
      changed = true
    }
  }

  // 可选图片块安全降级占位：防止纯文本模型或中转站收到图片块后整段对话报错
  if (cfg.stripImages && Array.isArray(doc.messages)) {
    for (const msg of doc.messages) {
      if (!msg || !Array.isArray(msg.content)) continue
      for (let i = 0; i < msg.content.length; i++) {
        const blk = msg.content[i]
        if (blk && typeof blk === 'object' && (blk.type === 'image' || blk.type === 'image_url' || blk.type === 'input_image')) {
          msg.content[i] = { type: 'text', text: '[Unsupported Image]' }
          changed = true
        }
      }
    }
  }

  return { body: doc, changed }
}

export function detectFake200Error(bodyText) {
  const trimmed = String(bodyText || '').trim()
  if (!trimmed || !trimmed.startsWith('{')) return null
  let obj
  try { obj = JSON.parse(trimmed) } catch { return null }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null

  if (
    Array.isArray(obj.choices)
    || Array.isArray(obj.candidates)
    || Array.isArray(obj.content)
    || typeof obj.content === 'string'
    || Array.isArray(obj.output)
  ) {
    return null
  }
  if (obj.type === 'error') {
    return String(obj.error?.message || obj.message || 'upstream fake-200 error').slice(0, 240)
  }
  if (obj.error && obj.error !== false) {
    return String(obj.error?.message || (typeof obj.error === 'string' ? obj.error : 'upstream fake-200 error')).slice(0, 240)
  }
  if (typeof obj.code === 'number' && (obj.code >= 400 || obj.code < 0)) {
    return `code=${obj.code}: ${obj.msg || obj.message || 'upstream gateway code error'}`.slice(0, 240)
  }
  return null
}

export function defaultModelPricing(model) {
  const m = String(model || '').trim().toLowerCase()
  if (m.includes('claude') && m.includes('opus')) return { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 }
  if (m.includes('claude') && m.includes('haiku')) return { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 }
  if (m.includes('claude')) return { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }
  if (m.includes('gpt-5') || m.includes('codex')) return { input: 2.0, output: 8.0, cacheRead: 0.2, cacheWrite: 2.0 }
  if (m.includes('gpt-4o-mini') || m.includes('gpt-4.1-mini') || m.includes('o4-mini')) return { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 }
  if (m.includes('gpt-4') || m.includes('o3')) return { input: 2.5, output: 10.0, cacheRead: 0.625, cacheWrite: 2.5 }
  if (m.includes('gemini') && m.includes('flash')) return { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 }
  if (m.includes('gemini')) return { input: 1.25, output: 5.0, cacheRead: 0.3125, cacheWrite: 1.25 }
  if (m.includes('deepseek') && m.includes('reasoner')) return { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 }
  if (m.includes('deepseek')) return { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 }
  if (m.includes('kimi')) return { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 }
  if (m.includes('qwen')) return { input: 0.4, output: 1.2, cacheRead: 0.1, cacheWrite: 0.4 }
  if (m.includes('minimax')) return { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.3 }
  return { input: 1.0, output: 3.0, cacheRead: 0.1, cacheWrite: 1.0 }
}

export function estimateCostWithCache(
  model,
  { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = {},
  customOverride = null
) {
  const p = customOverride || defaultModelPricing(model)
  const cost = (Math.max(0, Number(inputTokens) || 0) / 1e6) * p.input
    + (Math.max(0, Number(outputTokens) || 0) / 1e6) * p.output
    + (Math.max(0, Number(cacheReadTokens) || 0) / 1e6) * (p.cacheRead || 0)
    + (Math.max(0, Number(cacheWriteTokens) || 0) / 1e6) * (p.cacheWrite || 0)
  return Math.round(cost * 1e6) / 1e6
}
