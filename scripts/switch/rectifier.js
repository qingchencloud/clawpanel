/**
 * 本地智能路由协议整流器（Rectifier）与单一权威缓存计费引擎（Node Web 端）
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
  firstByteTimeoutSecs: 60,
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
    firstByteTimeoutSecs: Math.min(300, Math.max(5, Number(src.firstByteTimeoutSecs) || 60)),
  }
}

function extractText(val) {
  if (typeof val === 'string') return val
  if (Array.isArray(val)) {
    return val
      .filter(b => b && (!b.type || b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
  }
  return ''
}

function toBlockArray(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return Array.isArray(content) ? [...content] : []
}

function isExplicitNonThinkingModel(model) {
  const m = String(model || '').trim().toLowerCase()
  if (!m) return false
  if (
    m.includes('thinking')
    || m.includes('reasoner')
    || m.includes('-r1')
    || m.includes('qwq')
    || m.includes('claude-3-7')
    || m.includes('claude-sonnet-4')
    || m.includes('claude-opus-4')
    || m.includes('claude-haiku-4')
    || m.includes('claude-4')
    || m.includes('gemini-2.5')
    || m.includes('gemini-3')
    || m.includes('gpt-5')
    || m.includes('codex')
    || m.includes('o1')
    || m.includes('o3')
    || m.includes('o4')
  ) {
    return false
  }
  return (
    m.includes('claude-3-5')
    || m.includes('claude-3-haiku')
    || m.includes('claude-3-opus')
    || m.includes('claude-3-sonnet')
    || m.includes('gpt-4o')
    || m.includes('gpt-4.1')
    || m.includes('gpt-4-')
    || m.includes('gpt-3.5')
    || m === 'deepseek-chat'
    || m.includes('gemini-1.5')
    || m.includes('gemini-2.0')
  )
}

export function rectifyRequest(protocol, body, rawCfg = DEFAULT_RECTIFIER_CONFIG) {
  const cfg = normalizeRectifierConfig(rawCfg)
  if (!cfg.enabled || !body || typeof body !== 'object' || Array.isArray(body)) {
    return { body, changed: false }
  }
  const doc = structuredClone(body)
  let changed = false
  const nonThinkingModel = cfg.fixThinkingSignature && isExplicitNonThinkingModel(doc.model)

  if (protocol === 'anthropic-messages') {
    if (nonThinkingModel && Object.hasOwn(doc, 'thinking')) {
      delete doc.thinking
      changed = true
    }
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
          if (blk.type === 'thinking') {
            if (nonThinkingModel) return false
            return Boolean(String(blk.signature || '').trim())
          }
          if (blk.type === 'redacted_thinking') {
            if (nonThinkingModel) return false
            return Boolean(String(blk.data || '').trim())
          }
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
    if (changed && Array.isArray(doc.messages)) doc.messages = cleaned
  } else if (protocol === 'openai-completions') {
    if (nonThinkingModel && Object.hasOwn(doc, 'thinking')) {
      delete doc.thinking
      changed = true
    }
    if (cfg.normalizeRoleAlternation && Array.isArray(doc.messages)) {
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
  } else if (protocol === 'openai-responses') {
    if (nonThinkingModel) {
      if (Object.hasOwn(doc, 'thinking')) { delete doc.thinking; changed = true }
      if (Object.hasOwn(doc, 'reasoning')) { delete doc.reasoning; changed = true }
    }
    if (Array.isArray(doc.input)) {
      const extraInst = []
      const cleaned = []
      for (const item of doc.input) {
        if (!item || typeof item !== 'object') { changed = true; continue }
        const itype = String(item.type || '')
        const role = String(item.role || '')
        if (itype === 'function_call' || itype === 'function_call_output' || itype === 'item_reference') {
          cleaned.push(item)
          continue
        }
        if (itype === 'reasoning') {
          if (!nonThinkingModel && typeof item.encrypted_content === 'string' && item.encrypted_content) {
            cleaned.push(item)
          } else {
            changed = true
          }
          continue
        }
        if (cfg.mergeSystemMessages && role === 'system') {
          const txt = extractText(item.content).trim()
          if (txt) extraInst.push(txt)
          changed = true
          continue
        }
        if (cfg.stripImages && Array.isArray(item.content)) {
          for (let i = 0; i < item.content.length; i++) {
            const blk = item.content[i]
            if (blk && typeof blk === 'object' && (blk.type === 'input_image' || blk.type === 'image_url' || blk.type === 'image')) {
              item.content[i] = { type: 'input_text', text: '[Unsupported Image]' }
              changed = true
            }
          }
        }
        if (cfg.normalizeRoleAlternation) {
          const isEmpty = typeof item.content === 'string'
            ? !item.content
            : (Array.isArray(item.content) ? !item.content.length : !item.text)
          if (isEmpty) { changed = true; continue }
        }
        cleaned.push(item)
      }
      if (extraInst.length) {
        const joined = extraInst.join('\n\n')
        doc.instructions = (typeof doc.instructions === 'string' && doc.instructions.trim())
          ? `${doc.instructions.trim()}\n\n${joined}`
          : joined
      }
      if (changed) doc.input = cleaned
    }
  } else if (protocol === 'google-generative-ai') {
    if (nonThinkingModel && doc.generationConfig && typeof doc.generationConfig === 'object') {
      if (Object.hasOwn(doc.generationConfig, 'thinkingConfig')) {
        delete doc.generationConfig.thinkingConfig
        changed = true
      }
      if (Object.hasOwn(doc.generationConfig, 'thinking_config')) {
        delete doc.generationConfig.thinking_config
        changed = true
      }
    }
    if (Array.isArray(doc.contents)) {
      const extraSys = []
      const cleaned = []
      for (const entry of doc.contents) {
        if (!entry || typeof entry !== 'object') { changed = true; continue }
        const role = String(entry.role || 'user')
        if (cfg.mergeSystemMessages && role === 'system') {
          for (const p of Array.isArray(entry.parts) ? entry.parts : []) {
            if (typeof p?.text === 'string' && p.text.trim()) extraSys.push(p)
          }
          changed = true
          continue
        }
        if (cfg.stripImages && Array.isArray(entry.parts)) {
          for (let i = 0; i < entry.parts.length; i++) {
            const p = entry.parts[i]
            if (p && (p.inlineData || p.inline_data || p.fileData || p.file_data)) {
              entry.parts[i] = { text: '[Unsupported Image]' }
              changed = true
            }
          }
        }
        if (cfg.normalizeRoleAlternation && (!Array.isArray(entry.parts) || !entry.parts.length)) {
          changed = true
          continue
        }
        if (cfg.normalize_role_alternation !== false && cfg.normalizeRoleAlternation && cleaned.length && cleaned[cleaned.length - 1].role === role) {
          const prev = cleaned[cleaned.length - 1]
          prev.parts = [...(Array.isArray(prev.parts) ? prev.parts : []), ...(Array.isArray(entry.parts) ? entry.parts : [])]
          changed = true
          continue
        }
        cleaned.push(entry)
      }
      if (extraSys.length) {
        const existing = Array.isArray(doc.systemInstruction?.parts) ? doc.systemInstruction.parts : []
        doc.systemInstruction = { parts: [...existing, ...extraSys] }
      }
      if (changed) doc.contents = cleaned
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

/** 探测流式首包（原生 JSON 错误体或 SSE `data:` 错帧）中的伪 200 错误 */
export function detectFake200InSseChunk(chunkText) {
  const direct = detectFake200Error(chunkText)
  if (direct) return direct
  for (const line of String(chunkText || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    const hit = detectFake200Error(payload)
    if (hit) return hit
  }
  return null
}

/** 单一权威内置模型单价表（USD / 1M tokens） */
export function defaultModelPricing(model) {
  const m = String(model || '').trim().toLowerCase()
  if (!m) return { input: 1.0, output: 3.0, cacheRead: 0.1, cacheWrite: 1.0 }
  if (m.includes('ollama') || m.includes('local') || m.includes(':')) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
  if (m.includes('claude') && (m.includes('opus-4-5') || m.includes('opus-4.5') || m.includes('opus-4-6') || m.includes('opus-4.6'))) {
    return { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }
  }
  if (m.includes('claude') && m.includes('opus')) return { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 }
  if (m.includes('claude') && (m.includes('haiku-4-5') || m.includes('haiku-4.5'))) {
    return { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 }
  }
  if (m.includes('claude') && m.includes('haiku')) return { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 }
  if (m.includes('claude')) return { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }
  if (m.includes('gpt-5-nano')) return { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 }
  if (m.includes('gpt-5-mini')) return { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 }
  if (m.includes('gpt-5') || m.includes('codex')) return { input: 2.0, output: 8.0, cacheRead: 0.2, cacheWrite: 2.0 }
  if (m.includes('gpt-4.1-nano')) return { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 }
  if (m.includes('gpt-4.1-mini')) return { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 }
  if (m.includes('gpt-4.1')) return { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 }
  if (m.includes('gpt-4o-mini')) return { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 }
  if (m.includes('o4-mini') || m.includes('o3-mini') || m.includes('o1-mini')) return { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 }
  if (m.includes('gpt-4o')) return { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 }
  if (m.includes('o3')) return { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 }
  if (m.includes('o1')) return { input: 15.0, output: 60.0, cacheRead: 7.5, cacheWrite: 15.0 }
  if (m.includes('gpt-4')) return { input: 2.5, output: 10.0, cacheRead: 0.625, cacheWrite: 2.5 }
  if (m.includes('gemini') && m.includes('flash-lite')) return { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 }
  if (m.includes('gemini') && m.includes('flash')) return { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 }
  if (m.includes('gemini')) return { input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.25 }
  if (m.includes('deepseek') && (m.includes('reasoner') || m.includes('r1'))) return { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 }
  if (m.includes('deepseek')) return { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 }
  if (m.includes('qwen') && m.includes('coder')) return { input: 0.5, output: 2.0, cacheRead: 0.125, cacheWrite: 0.5 }
  if (m.includes('qwen')) return { input: 0.4, output: 1.2, cacheRead: 0.1, cacheWrite: 0.4 }
  if (m.includes('kimi')) return { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 }
  if (m.includes('glm')) return { input: 0.5, output: 2.0, cacheRead: 0.125, cacheWrite: 0.5 }
  if (m.includes('minimax')) return { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.3 }
  if (m.includes('grok')) return { input: 3.0, output: 15.0, cacheRead: 0.75, cacheWrite: 3.0 }
  if (m.includes('doubao')) return { input: 0.3, output: 0.9, cacheRead: 0.075, cacheWrite: 0.3 }
  return { input: 1.0, output: 3.0, cacheRead: 0.1, cacheWrite: 1.0 }
}

function wildcardMatch(text, pattern) {
  if (!pattern.includes('*')) return text.includes(pattern)
  const parts = pattern.split('*')
  let pos = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part) continue
    if (i === 0 && !pattern.startsWith('*')) {
      if (!text.startsWith(part)) return false
      pos = part.length
    } else if (i === parts.length - 1 && !pattern.endsWith('*')) {
      const idx = text.lastIndexOf(part)
      if (idx < pos || idx + part.length !== text.length) return false
      pos = text.length
    } else {
      const idx = text.indexOf(part, pos)
      if (idx < 0) return false
      pos = idx + part.length
    }
  }
  return true
}

/** 从 store.listModelPricing() 匹配自定义价目（精确优先，其次通配符/最长子串匹配） */
export function matchCustomPricing(model, rows = []) {
  const modelLow = String(model || '').trim().toLowerCase()
  if (!modelLow || !Array.isArray(rows) || !rows.length) return null
  let bestScore = 0
  let best = null
  for (const row of rows) {
    const pat = String(row?.modelPattern || '').trim().toLowerCase()
    if (!pat) continue
    const rates = {
      input: Number(row.inputPerMtok) || 0,
      output: Number(row.outputPerMtok) || 0,
      cacheRead: Number(row.cacheReadPerMtok) || 0,
      cacheWrite: Number(row.cacheWritePerMtok) || 0,
    }
    if (modelLow === pat) return rates
    if (wildcardMatch(modelLow, pat)) {
      const score = pat.replaceAll('*', '').length
      if (score > bestScore) {
        bestScore = score
        best = rates
      }
    }
  }
  return best
}

export function estimateCostWithCache(
  model,
  { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = {},
  customOverride = null,
  costMultiplier = 1.0
) {
  const mult = Number.isFinite(Number(costMultiplier)) && Number(costMultiplier) >= 0 ? Number(costMultiplier) : 1.0
  const p = customOverride || defaultModelPricing(model)
  const cost = (Math.max(0, Number(inputTokens) || 0) / 1e6) * p.input
    + (Math.max(0, Number(outputTokens) || 0) / 1e6) * p.output
    + (Math.max(0, Number(cacheReadTokens) || 0) / 1e6) * (p.cacheRead || 0)
    + (Math.max(0, Number(cacheWriteTokens) || 0) / 1e6) * (p.cacheWrite || 0)
  return Math.round((cost * mult) * 1e6) / 1e6
}
