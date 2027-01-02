/**
 * 本地智能路由协议整流器（Rectifier）与单一权威缓存计费引擎（Node Web 端）
 *
 * 与 Rust 端 `src-tauri/src/commands/switch/router/rectifier.rs` 共用
 * `tests/fixtures/switch/rectifier-cases.json` 黄金用例并保持 100% 语义一致。
 */

const RE_QUERY_SECRET = /([?&](?:key|api_key|apikey|token|access_token|secret|password|auth)=)[^&\s"'>#]+/gi
const RE_URL_USERINFO = /(https?:\/\/)[^/@\s"']+:[^/@\s"']*@/gi
const RE_BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._\-~+/=]{6,}/gi
const RE_RAW_KEY = /\b(?:AIza[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{12,})/g

/** 脱敏错误日志与 URL 中的敏感凭据（Gemini `?key=`、Bearer、Basic Auth 等） */
export function sanitizeErrorText(raw) {
  const s = String(raw || '')
  if (!s) return ''
  return s
    .replace(RE_QUERY_SECRET, '$1***')
    .replace(RE_URL_USERINFO, '$1***@')
    .replace(RE_BEARER_TOKEN, '$1***')
    .replace(RE_RAW_KEY, m => (m.startsWith('AIza') ? 'AIza***' : 'sk-***'))
}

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

export function isExplicitNonThinkingModel(model) {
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

function stripImagesInBlocks(blocks) {
  let modified = false
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]
    if (!blk || typeof blk !== 'object') continue
    if (blk.type === 'image' || blk.type === 'image_url' || blk.type === 'input_image') {
      blocks[i] = { type: 'text', text: '[Unsupported Image]' }
      modified = true
    } else if (blk.type === 'tool_result' && Array.isArray(blk.content)) {
      for (let j = 0; j < blk.content.length; j++) {
        const sub = blk.content[j]
        if (sub && typeof sub === 'object' && (sub.type === 'image' || sub.type === 'image_url' || sub.type === 'input_image')) {
          blk.content[j] = { type: 'text', text: '[Unsupported Image]' }
          modified = true
        }
      }
    }
  }
  return modified
}

function mergeOaiMessageInto(prev, cur) {
  const pc = prev.content
  const cc = cur.content
  if (typeof pc === 'string' && typeof cc === 'string') {
    if (!pc) prev.content = cc
    else if (cc) prev.content = `${pc}\n\n${cc}`
  } else if ((pc === null || pc === undefined) && cc != null) {
    prev.content = cc
  } else if (cc != null) {
    prev.content = [...toBlockArray(pc), ...toBlockArray(cc)]
  }
  if (Array.isArray(cur.tool_calls) && cur.tool_calls.length) {
    prev.tool_calls = [...(Array.isArray(prev.tool_calls) ? prev.tool_calls : []), ...cur.tool_calls]
  }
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
    let strippedAnyThinking = false

    for (const msg of origMsgs) {
      if (!msg || typeof msg !== 'object') { changed = true; continue }
      const role = String(msg.role || '')
      if (cfg.mergeSystemMessages && (role === 'system' || role === 'developer')) {
        const txt = extractText(msg.content).trim()
        if (txt) extraSystems.push(txt)
        changed = true
        continue
      }
      if (cfg.fixThinkingSignature && Array.isArray(msg.content)) {
        const beforeLen = msg.content.length
        let msgStripped = false
        msg.content = msg.content.filter(blk => {
          if (!blk || typeof blk !== 'object') return false
          if (blk.type === 'thinking') {
            if (nonThinkingModel) { msgStripped = true; return false }
            const keep = Boolean(String(blk.signature || '').trim())
            if (!keep) msgStripped = true
            return keep
          }
          if (blk.type === 'redacted_thinking') {
            if (nonThinkingModel) { msgStripped = true; return false }
            const keep = Boolean(String(blk.data || '').trim())
            if (!keep) msgStripped = true
            return keep
          }
          if (blk.type === 'text') return Boolean(blk.text)
          return true
        })
        if (msg.content.length !== beforeLen) changed = true
        if (msgStripped) strippedAnyThinking = true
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

    // 检查顶层 thinking 合法性：剥离无签名 thinking 或跨协议含 tool_use 且不以 thinking 开头时同步移除顶层 thinking
    if (cfg.fixThinkingSignature && doc.thinking && doc.thinking.type !== 'disabled') {
      let lastPlainUserIdx = -1
      for (let i = cleaned.length - 1; i >= 0; i--) {
        const m = cleaned[i]
        if (m.role === 'user') {
          const allToolResults = Array.isArray(m.content) && m.content.length > 0
            && m.content.every(b => b?.type === 'tool_result')
          if (!allToolResults) {
            lastPlainUserIdx = i
            break
          }
        }
      }
      const startCheck = lastPlainUserIdx >= 0 ? lastPlainUserIdx + 1 : 0
      let invalidChain = false
      for (let i = startCheck; i < cleaned.length; i++) {
        const m = cleaned[i]
        if (m.role !== 'assistant') continue
        const arr = Array.isArray(m.content) ? m.content : null
        if (!arr) {
          if (strippedAnyThinking && i === cleaned.length - 1) invalidChain = true
          continue
        }
        if (!arr.length) continue
        const firstType = arr[0]?.type
        if (firstType === 'thinking' || firstType === 'redacted_thinking') continue
        const hasToolUse = arr.some(b => b?.type === 'tool_use')
        const isTailAssistant = i === cleaned.length - 1
        if (hasToolUse || (strippedAnyThinking && isTailAssistant)) {
          invalidChain = true
          break
        }
      }
      if (invalidChain) {
        delete doc.thinking
        changed = true
      }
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
    if (nonThinkingModel) {
      if (Object.hasOwn(doc, 'thinking')) { delete doc.thinking; changed = true }
      if (Object.hasOwn(doc, 'reasoning_effort')) { delete doc.reasoning_effort; changed = true }
      if (Object.hasOwn(doc, 'reasoning')) { delete doc.reasoning; changed = true }
    }
    if (Array.isArray(doc.messages)) {
      let msgs = doc.messages
      let msgsChanged = false

      if (cfg.mergeSystemMessages) {
        const sysIndices = []
        for (let i = 0; i < msgs.length; i++) {
          if (msgs[i]?.role === 'system') sysIndices.push(i)
        }
        if (sysIndices.length > 1 || sysIndices.some(i => i > 0)) {
          const sysTexts = []
          const nonSys = []
          for (const m of msgs) {
            if (m?.role === 'system') {
              const t = extractText(m.content).trim()
              if (t) sysTexts.push(t)
            } else {
              nonSys.push(m)
            }
          }
          msgs = sysTexts.length
            ? [{ role: 'system', content: sysTexts.join('\n\n') }, ...nonSys]
            : nonSys
          msgsChanged = true
        }
      }

      if (cfg.normalizeRoleAlternation) {
        const cleaned = []
        for (const m of msgs) {
          if (!m || typeof m !== 'object') { msgsChanged = true; continue }
          const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
          if (!hasTools && m.role !== 'tool') {
            const nonEmpty = typeof m.content === 'string'
              ? Boolean(m.content)
              : (Array.isArray(m.content) && m.content.length > 0)
            if (!nonEmpty) { msgsChanged = true; continue }
          }
          if ((m.role === 'user' || m.role === 'assistant') && cleaned.length && cleaned[cleaned.length - 1].role === m.role) {
            mergeOaiMessageInto(cleaned[cleaned.length - 1], m)
            msgsChanged = true
            continue
          }
          cleaned.push(m)
        }
        msgs = cleaned
      }

      if (msgsChanged) {
        doc.messages = msgs
        changed = true
      }
    }
  } else if (protocol === 'openai-responses') {
    if (nonThinkingModel) {
      if (Object.hasOwn(doc, 'thinking')) { delete doc.thinking; changed = true }
      if (Object.hasOwn(doc, 'reasoning')) { delete doc.reasoning; changed = true }
      if (Object.hasOwn(doc, 'reasoning_effort')) { delete doc.reasoning_effort; changed = true }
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
        if (cfg.mergeSystemMessages && (role === 'system' || role === 'developer')) {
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
        if (cfg.mergeSystemMessages && (role === 'system' || role === 'developer')) {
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
        if (cfg.normalizeRoleAlternation && cleaned.length && cleaned[cleaned.length - 1].role === role) {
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

  // 可选图片块安全降级占位（含 tool_result.content[] 内嵌图片）
  if (cfg.stripImages && Array.isArray(doc.messages)) {
    for (const msg of doc.messages) {
      if (!msg || !Array.isArray(msg.content)) continue
      if (stripImagesInBlocks(msg.content)) changed = true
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
    return sanitizeErrorText(obj.error?.message || obj.message || 'upstream fake-200 error').slice(0, 240)
  }
  if (obj.error && obj.error !== false) {
    return sanitizeErrorText(obj.error?.message || (typeof obj.error === 'string' ? obj.error : 'upstream fake-200 error')).slice(0, 240)
  }
  if (typeof obj.code === 'number' && (obj.code >= 400 || obj.code < 0)) {
    return sanitizeErrorText(`code=${obj.code}: ${obj.msg || obj.message || 'upstream gateway code error'}`).slice(0, 240)
  }
  return null
}

/** 探测流式首包（原生 JSON 错误体或单/多行 SSE `data:` 错帧）中的伪 200 错误 */
export function detectFake200InSseChunk(chunkText) {
  const direct = detectFake200Error(chunkText)
  if (direct) return direct
  let dataLines = []
  for (const rawLine of String(chunkText || '').split(/\r?\n/)) {
    if (!rawLine.trim()) {
      if (dataLines.length) {
        const payload = dataLines.join('\n').trim()
        dataLines = []
        if (payload && payload !== '[DONE]') {
          const hit = detectFake200Error(payload)
          if (hit) return hit
        }
      }
      continue
    }
    if (rawLine.startsWith(':')) continue
    const trimmed = rawLine.trimStart()
    if (trimmed.startsWith('data:')) {
      const rest = trimmed.slice(5)
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
    }
  }
  if (dataLines.length) {
    const payload = dataLines.join('\n').trim()
    if (payload && payload !== '[DONE]') {
      const hit = detectFake200Error(payload)
      if (hit) return hit
    }
  }
  return null
}

/** 单一权威内置模型单价表（USD / 1M tokens） */
export function defaultModelPricing(model) {
  const m = String(model || '').trim().toLowerCase()
  if (!m) return { input: 1.0, output: 3.0, cacheRead: 0.1, cacheWrite: 1.0 }
  // 仅明确本地自建（ollama/、lmstudio、local/）或显式 :free 计 $0，避免误伤 :thinking/:0/ft:*
  if (
    m === 'ollama'
    || m.startsWith('ollama/')
    || m.includes('ollama/')
    || m === 'local'
    || m.startsWith('local/')
    || m.startsWith('local-')
    || m.includes('lmstudio')
    || m.includes('lm-studio')
    || m.endsWith(':free')
  ) {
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
