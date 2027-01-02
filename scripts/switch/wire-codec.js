/**
 * 四协议双向转换器（Canonical IR WireCodec，Node Web 端）
 *
 * 支持协议：
 * - `anthropic-messages`    (POST /v1/messages)
 * - `openai-completions`    (POST /v1/chat/completions)
 * - `openai-responses`      (POST /v1/responses)
 * - `google-generative-ai`  (POST /v1beta/models/<model>:generateContent / :streamGenerateContent)
 *
 * 与 Rust 端 `wire_codec.rs` 遵循同一份 Canonical IR 规范：
 * - 完整支持 12 组跨协议实时 SSE 流转译（`CrossProtocolSseTranslator`，含 WHATWG 多行 `data:` 拼接与中途错误透传）；
 * - 完整支持四协议双向多模态图片（Base64 与 Image URL）与 `tool_result.is_error`；
 * - 正确映射 `tool_use_id -> function_name`、Gemini 并行同名工具唯一 ID、Responses `reasoning` 规范流事件；
 * - 完整采集并透传 `cacheReadTokens` / `cacheWriteTokens` / Gemini `thoughtsTokenCount` 与跨包行缓冲嗅探 `SseUsageSniffer`。
 */
import crypto from 'node:crypto'
import { detectFake200Error, sanitizeErrorText } from './rectifier.js'

export function resolveMappedModel(requestedModel, binding = null, provider = null) {
  const req = String(requestedModel || '').trim()
  const tiers = binding?.tierModels && typeof binding.tierModels === 'object' ? binding.tierModels : {}
  if (req && typeof tiers[req] === 'string' && tiers[req].trim()) return tiers[req].trim()
  const low = req.toLowerCase()
  if (low.includes('haiku') && tiers.haiku) return String(tiers.haiku).trim()
  if (low.includes('sonnet') && tiers.sonnet) return String(tiers.sonnet).trim()
  if (low.includes('opus') && tiers.opus) return String(tiers.opus).trim()
  if (tiers.overrideAll && binding?.activeModelId) return String(binding.activeModelId).trim()
  if (req) return req
  return String(binding?.activeModelId || provider?.defaultModel || '').trim()
}

// === 1. 请求解码 → Canonical IR ===

function extractTextFromAnthropicContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b?.type === 'text').map(b => b.text || '').join('')
}

function jsonValueToString(val) {
  if (val == null) return ''
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

function parseDataUri(raw) {
  const trimmed = String(raw || '').trim()
  if (!/^data:/i.test(trimmed)) return null
  const comma = trimmed.indexOf(',')
  if (comma < 0) return null
  const meta = trimmed.slice(5, comma)
  const payload = trimmed.slice(comma + 1).trim()
  if (!/;base64/i.test(meta) || !payload) return null
  const mime = meta.split(';')[0].trim() || 'image/png'
  return { mediaType: mime, data: payload }
}

function inferMimeFromUrl(url) {
  const clean = String(url || '').split(/[?#]/)[0].toLowerCase()
  if (clean.endsWith('.png')) return 'image/png'
  if (clean.endsWith('.webp')) return 'image/webp'
  if (clean.endsWith('.gif')) return 'image/gif'
  return 'image/jpeg'
}

function imageFromUrlOrData(rawUrl, detail = null, hintMime = '') {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed) return null
  const parsed = parseDataUri(trimmed)
  if (parsed) {
    return { type: 'image', mediaType: parsed.mediaType, data: parsed.data, url: '', ...(detail ? { detail } : {}) }
  }
  return { type: 'image', mediaType: String(hintMime || '').trim(), data: '', url: trimmed, ...(detail ? { detail } : {}) }
}

function imageToDataOrUrl(img) {
  if (img?.data) return `data:${img.mediaType || 'image/png'};base64,${img.data}`
  return String(img?.url || '')
}

function decodeAnthropicImageBlock(blk) {
  if (blk?.source && typeof blk.source === 'object') {
    if (blk.source.type === 'base64') {
      const data = String(blk.source.data || '').trim()
      if (!data) return null
      return { type: 'image', mediaType: String(blk.source.media_type || 'image/png').trim(), data, url: '' }
    }
    if (blk.source.type === 'url') {
      return imageFromUrlOrData(blk.source.url)
    }
  }
  const detail = blk?.detail || blk?.image_url?.detail || null
  const url = blk?.image_url?.url || (typeof blk?.image_url === 'string' ? blk.image_url : '') || blk?.url || ''
  return imageFromUrlOrData(url, detail)
}

function encodeAnthropicImageBlock(img) {
  if (img?.data) {
    return { type: 'image', source: { type: 'base64', media_type: img.mediaType || 'image/png', data: img.data } }
  }
  if (img?.url) {
    return { type: 'image', source: { type: 'url', url: img.url } }
  }
  return null
}

function encodeOpenAiChatImageBlock(img) {
  const inner = { url: imageToDataOrUrl(img) }
  if (img?.detail) inner.detail = img.detail
  return { type: 'image_url', image_url: inner }
}

function encodeResponsesImageBlock(img) {
  const obj = { type: 'input_image', image_url: imageToDataOrUrl(img) }
  if (img?.detail) obj.detail = img.detail
  return obj
}

function encodeGeminiImagePart(img) {
  if (img?.data) {
    return { inlineData: { mimeType: img.mediaType || 'image/png', data: img.data } }
  }
  if (img?.url) {
    return { fileData: { mimeType: img.mediaType || inferMimeFromUrl(img.url), fileUri: img.url } }
  }
  return null
}

export function decodeRequestToIr(protocol, body, { modelFromPath = '', streamFromPath = false } = {}) {
  const b = body && typeof body === 'object' ? body : {}
  const idToName = new Map()

  if (protocol === 'anthropic-messages') {
    const sysParts = []
    const topSys = extractTextFromAnthropicContent(b.system)
    if (topSys) sysParts.push(topSys)
    const messages = []
    for (const msg of Array.isArray(b.messages) ? b.messages : []) {
      const rawRole = String(msg?.role || 'user')
      if (rawRole === 'system' || rawRole === 'developer') {
        const txt = extractTextFromAnthropicContent(msg.content).trim()
        if (txt) sysParts.push(txt)
        continue
      }
      const role = rawRole === 'assistant' ? 'assistant' : 'user'
      if (typeof msg.content === 'string') {
        messages.push({ role, parts: [{ type: 'text', text: msg.content }] })
        continue
      }
      const parts = []
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type === 'text') {
          parts.push({ type: 'text', text: String(block.text || '') })
        } else if (block?.type === 'image' || block?.type === 'image_url' || block?.type === 'input_image') {
          const img = decodeAnthropicImageBlock(block)
          if (img) parts.push(img)
        } else if (block?.type === 'tool_use') {
          const id = String(block.id || '').trim() || `call_${crypto.randomBytes(4).toString('hex')}`
          const name = String(block.name || '')
          if (id && name) idToName.set(id, name)
          parts.push({
            type: 'tool_use',
            id,
            name,
            input: block.input && typeof block.input === 'object' ? block.input : {},
          })
        } else if (block?.type === 'tool_result') {
          const toolUseId = String(block.tool_use_id || '')
          const isError = Boolean(block.is_error)
          const trImages = []
          let text = ''
          if (typeof block.content === 'string') {
            text = block.content
          } else if (Array.isArray(block.content)) {
            const txts = []
            for (const sb of block.content) {
              if (sb?.type === 'text') txts.push(sb.text || '')
              else if (sb?.type === 'image' || sb?.type === 'image_url' || sb?.type === 'input_image') {
                const img = decodeAnthropicImageBlock(sb)
                if (img) trImages.push(img)
              }
            }
            text = txts.join('')
          }
          parts.push({
            type: 'tool_result',
            toolUseId,
            name: idToName.get(toolUseId) || '',
            content: text,
            isError,
            images: trImages,
          })
        }
      }
      if (parts.length) messages.push({ role, parts })
    }
    const tools = (Array.isArray(b.tools) ? b.tools : []).map(t => ({
      name: String(t.name || ''),
      description: String(t.description || ''),
      inputSchema: t.input_schema || { type: 'object', properties: {} },
    })).filter(t => t.name)
    return {
      model: String(b.model || ''),
      system: sysParts.join('\n\n'),
      messages,
      tools,
      stream: Boolean(b.stream),
      maxTokens: Number.isInteger(b.max_tokens) ? b.max_tokens : undefined,
      temperature: typeof b.temperature === 'number' ? b.temperature : undefined,
    }
  }

  if (protocol === 'openai-responses') {
    const systemParts = []
    if (typeof b.instructions === 'string' && b.instructions) systemParts.push(b.instructions)
    const messages = []
    if (typeof b.input === 'string') {
      messages.push({ role: 'user', parts: [{ type: 'text', text: b.input }] })
    } else if (Array.isArray(b.input)) {
      for (const item of b.input) {
        if (!item || typeof item !== 'object') continue
        // 跳过 Responses 内部推理/引用项，严禁生成空 user 消息
        if (item.type === 'reasoning' || item.type === 'item_reference') continue
        if (item.type === 'function_call') {
          let input = {}
          try { input = JSON.parse(item.arguments || '{}') } catch {}
          const id = String(item.call_id || item.id || '').trim() || `call_${crypto.randomBytes(4).toString('hex')}`
          const name = String(item.name || '')
          if (id && name) idToName.set(id, name)
          messages.push({
            role: 'assistant',
            parts: [{ type: 'tool_use', id, name, input }],
          })
        } else if (item.type === 'function_call_output') {
          const toolUseId = String(item.call_id || '')
          messages.push({
            role: 'user',
            parts: [{
              type: 'tool_result',
              toolUseId,
              name: idToName.get(toolUseId) || '',
              content: jsonValueToString(item.output),
              isError: false,
              images: [],
            }],
          })
        } else if (item.role === 'system' || item.role === 'developer') {
          const txt = typeof item.content === 'string'
            ? item.content
            : (Array.isArray(item.content) ? item.content.map(c => c?.text || '').join('') : '')
          if (txt) systemParts.push(txt)
        } else if (item.role) {
          const role = item.role === 'assistant' ? 'assistant' : 'user'
          const parts = []
          if (typeof item.content === 'string' && item.content) {
            parts.push({ type: 'text', text: item.content })
          } else if (Array.isArray(item.content)) {
            for (const c of item.content) {
              const ct = c?.type || ''
              if (ct === 'input_image' || ct === 'image_url' || ct === 'image') {
                const img = decodeAnthropicImageBlock(c)
                if (img) parts.push(img)
              } else if (!ct || ct === 'input_text' || ct === 'output_text' || ct === 'text') {
                if (c?.text) parts.push({ type: 'text', text: String(c.text) })
              }
            }
          }
          if (parts.length) messages.push({ role, parts })
        }
      }
    }
    const tools = (Array.isArray(b.tools) ? b.tools : []).map(t => ({
      name: String(t.name || t.function?.name || ''),
      description: String(t.description || t.function?.description || ''),
      inputSchema: t.parameters || t.function?.parameters || { type: 'object', properties: {} },
    })).filter(t => t.name)
    return {
      model: String(b.model || ''),
      system: systemParts.join('\n\n'),
      messages,
      tools,
      stream: Boolean(b.stream),
      maxTokens: Number.isInteger(b.max_output_tokens) ? b.max_output_tokens : undefined,
      temperature: typeof b.temperature === 'number' ? b.temperature : undefined,
    }
  }

  if (protocol === 'google-generative-ai') {
    const sysParts = []
    const topSysArr = b.systemInstruction?.parts || b.system_instruction?.parts || []
    const topSys = Array.isArray(topSysArr) ? topSysArr.map(p => p.text || '').join('') : ''
    if (topSys) sysParts.push(topSys)
    const messages = []
    let fcSeq = 0
    const pendingByName = new Map()
    for (const c of Array.isArray(b.contents) ? b.contents : []) {
      const rawRole = String(c?.role || 'user')
      if (rawRole === 'system' || rawRole === 'developer') {
        const txt = (Array.isArray(c.parts) ? c.parts : []).map(p => p?.text || '').join('\n').trim()
        if (txt) sysParts.push(txt)
        continue
      }
      const role = rawRole === 'model' ? 'assistant' : 'user'
      const parts = []
      for (const p of Array.isArray(c.parts) ? c.parts : []) {
        if (typeof p.text === 'string') {
          parts.push({ type: 'text', text: p.text })
        } else if (p.inlineData || p.inline_data) {
          const inl = p.inlineData || p.inline_data
          const data = String(inl?.data || '').trim()
          if (data) {
            parts.push({ type: 'image', mediaType: String(inl?.mimeType || inl?.mime_type || 'image/png'), data, url: '' })
          }
        } else if (p.fileData || p.file_data) {
          const fd = p.fileData || p.file_data
          const img = imageFromUrlOrData(fd?.fileUri || fd?.file_uri, null, fd?.mimeType || fd?.mime_type)
          if (img) parts.push(img)
        } else if (p.functionCall) {
          const name = String(p.functionCall.name || 'fn')
          const uid = `call_${name}_${fcSeq++}`
          if (!pendingByName.has(name)) pendingByName.set(name, [])
          pendingByName.get(name).push(uid)
          parts.push({
            type: 'tool_use',
            id: uid,
            name,
            input: p.functionCall.args || {},
          })
        } else if (p.functionResponse) {
          const name = String(p.functionResponse.name || 'fn')
          const q = pendingByName.get(name)
          const uid = q && q.length ? q.shift() : `call_${name}`
          const respVal = p.functionResponse.response
          const isError = Boolean(respVal && typeof respVal === 'object' && (respVal.is_error === true || respVal.error !== undefined))
          let content = '{}'
          if (typeof respVal === 'string') content = respVal
          else if (respVal && typeof respVal === 'object') {
            if (respVal.error !== undefined) content = typeof respVal.error === 'string' ? respVal.error : JSON.stringify(respVal.error)
            else if (respVal.content !== undefined) content = typeof respVal.content === 'string' ? respVal.content : JSON.stringify(respVal.content)
            else content = JSON.stringify(respVal)
          }
          parts.push({
            type: 'tool_result',
            toolUseId: uid,
            name,
            content,
            isError,
            images: [],
          })
        }
      }
      if (parts.length) messages.push({ role, parts })
    }
    const tools = []
    for (const group of Array.isArray(b.tools) ? b.tools : []) {
      for (const decl of Array.isArray(group.functionDeclarations) ? group.functionDeclarations : []) {
        if (decl.name) {
          tools.push({
            name: decl.name,
            description: String(decl.description || ''),
            inputSchema: decl.parameters || { type: 'object', properties: {} },
          })
        }
      }
    }
    return {
      model: String(modelFromPath || b.model || ''),
      system: sysParts.join('\n\n'),
      messages,
      tools,
      stream: Boolean(streamFromPath),
      maxTokens: Number.isInteger(b.generationConfig?.maxOutputTokens) ? b.generationConfig.maxOutputTokens : undefined,
      temperature: typeof b.generationConfig?.temperature === 'number' ? b.generationConfig.temperature : undefined,
    }
  }

  // 默认 openai-completions
  const systemParts = []
  const messages = []
  for (const msg of Array.isArray(b.messages) ? b.messages : []) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const txt = extractTextFromAnthropicContent(msg.content)
      if (txt) systemParts.push(txt)
      continue
    }
    if (msg.role === 'tool') {
      const toolUseId = String(msg.tool_call_id || '')
      messages.push({
        role: 'user',
        parts: [{
          type: 'tool_result',
          toolUseId,
          name: idToName.get(toolUseId) || '',
          content: jsonValueToString(msg.content),
          isError: false,
          images: [],
        }],
      })
      continue
    }
    const parts = []
    if (typeof msg.content === 'string' && msg.content) {
      parts.push({ type: 'text', text: msg.content })
    } else if (Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (c?.type === 'text' || c?.type === 'input_text' || c?.type === 'output_text') {
          if (c.text) parts.push({ type: 'text', text: String(c.text) })
        } else if (c?.type === 'image_url' || c?.type === 'input_image' || c?.type === 'image') {
          const img = decodeAnthropicImageBlock(c)
          if (img) parts.push(img)
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        let input = {}
        try { input = JSON.parse(tc.function?.arguments || '{}') } catch {}
        const id = String(tc.id || '').trim() || `call_${crypto.randomBytes(4).toString('hex')}`
        const name = String(tc.function?.name || '')
        if (id && name) idToName.set(id, name)
        parts.push({ type: 'tool_use', id, name, input })
      }
    }
    if (parts.length) messages.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', parts })
  }
  const tools = (Array.isArray(b.tools) ? b.tools : []).map(t => ({
    name: String(t.function?.name || t.name || ''),
    description: String(t.function?.description || t.description || ''),
    inputSchema: t.function?.parameters || t.parameters || { type: 'object', properties: {} },
  })).filter(t => t.name)
  return {
    model: String(b.model || ''),
    system: systemParts.join('\n\n'),
    messages,
    tools,
    stream: Boolean(b.stream),
    maxTokens: Number.isInteger(b.max_tokens) ? b.max_tokens : (Number.isInteger(b.max_completion_tokens) ? b.max_completion_tokens : undefined),
    temperature: typeof b.temperature === 'number' ? b.temperature : undefined,
  }
}

// === 2. Canonical IR → 上游请求编码 ===

export function encodeIrToRequest(targetProtocol, ir) {
  if (targetProtocol === 'anthropic-messages') {
    const messages = []
    for (const msg of ir.messages) {
      const blocks = []
      for (const p of msg.parts) {
        if (p.type === 'text') blocks.push({ type: 'text', text: p.text })
        else if (p.type === 'image') {
          const blk = encodeAnthropicImageBlock(p)
          if (blk) blocks.push(blk)
        } else if (p.type === 'tool_use') blocks.push({ type: 'tool_use', id: p.id, name: p.name, input: p.input || {} })
        else if (p.type === 'tool_result') {
          let contentVal = p.content
          if (Array.isArray(p.images) && p.images.length) {
            const sub = []
            if (p.content) sub.push({ type: 'text', text: p.content })
            for (const img of p.images) {
              const ib = encodeAnthropicImageBlock(img)
              if (ib) sub.push(ib)
            }
            contentVal = sub
          }
          const trObj = { type: 'tool_result', tool_use_id: p.toolUseId, content: contentVal }
          if (p.isError) trObj.is_error = true
          blocks.push(trObj)
        }
      }
      if (!blocks.length) continue
      // Anthropic 严格要求角色交替，合并连续同角色消息（如多路 tool_result）
      if (messages.length && messages[messages.length - 1].role === msg.role) {
        messages[messages.length - 1].content.push(...blocks)
      } else {
        messages.push({ role: msg.role, content: blocks })
      }
    }
    const out = {
      model: ir.model,
      max_tokens: ir.maxTokens || 4096,
      messages,
      stream: Boolean(ir.stream),
    }
    if (ir.system) out.system = ir.system
    if (ir.temperature !== undefined) out.temperature = ir.temperature
    if (ir.tools.length) {
      out.tools = ir.tools.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }))
    }
    return out
  }

  if (targetProtocol === 'openai-responses') {
    const input = []
    for (const msg of ir.messages) {
      let pending = []
      const flushPending = () => {
        if (!pending.length) return
        if (pending.length === 1 && pending[0].type === 'text') {
          input.push({ role: msg.role, content: pending[0].text })
          pending = []
          return
        }
        const textType = msg.role === 'assistant' ? 'output_text' : 'input_text'
        const blocks = pending.map(part => (
          part.type === 'text'
            ? { type: textType, text: part.text }
            : encodeResponsesImageBlock(part)
        ))
        input.push({ role: msg.role, content: blocks })
        pending = []
      }
      for (const p of msg.parts) {
        if (p.type === 'text' || p.type === 'image') {
          pending.push(p)
        } else if (p.type === 'tool_use') {
          flushPending()
          input.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            arguments: JSON.stringify(p.input || {}),
          })
        } else if (p.type === 'tool_result') {
          flushPending()
          const outText = p.isError
            ? (p.content ? `[Tool Error] ${p.content}` : '[Tool Execution Error]')
            : p.content
          input.push({
            type: 'function_call_output',
            call_id: p.toolUseId,
            output: outText,
          })
        }
      }
      flushPending()
    }
    const out = { model: ir.model, input, stream: Boolean(ir.stream) }
    if (ir.system) out.instructions = ir.system
    if (ir.maxTokens) out.max_output_tokens = ir.maxTokens
    if (ir.temperature !== undefined) out.temperature = ir.temperature
    if (ir.tools.length) {
      out.tools = ir.tools.map(t => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      }))
    }
    return out
  }

  if (targetProtocol === 'google-generative-ai') {
    const idToName = new Map()
    for (const msg of ir.messages) {
      for (const p of msg.parts) {
        if (p.type === 'tool_use' && p.id && p.name) idToName.set(p.id, p.name)
      }
    }
    const contents = []
    for (const msg of ir.messages) {
      const parts = []
      for (const p of msg.parts) {
        if (p.type === 'text') parts.push({ text: p.text })
        else if (p.type === 'image') {
          const gp = encodeGeminiImagePart(p)
          if (gp) parts.push(gp)
        } else if (p.type === 'tool_use') parts.push({ functionCall: { name: p.name, args: p.input || {} } })
        else if (p.type === 'tool_result') {
          const fname = p.name || idToName.get(p.toolUseId) || p.toolUseId
          const responseObj = p.isError
            ? { error: p.content || 'Tool execution failed', is_error: true }
            : { content: p.content }
          parts.push({ functionResponse: { name: fname, response: responseObj } })
          for (const img of Array.isArray(p.images) ? p.images : []) {
            const gp = encodeGeminiImagePart(img)
            if (gp) parts.push(gp)
          }
        }
      }
      if (!parts.length) continue
      const gemRole = msg.role === 'assistant' ? 'model' : 'user'
      // 内置合并连续同角色零件，避免关闭 Rectifier 时并行 tool_result 触发 Gemini 400
      if (contents.length && contents[contents.length - 1].role === gemRole) {
        contents[contents.length - 1].parts.push(...parts)
      } else {
        contents.push({ role: gemRole, parts })
      }
    }
    const out = { contents }
    if (ir.system) out.systemInstruction = { parts: [{ text: ir.system }] }
    const gen = {}
    if (ir.maxTokens) gen.maxOutputTokens = ir.maxTokens
    if (ir.temperature !== undefined) gen.temperature = ir.temperature
    if (Object.keys(gen).length) out.generationConfig = gen
    if (ir.tools.length) {
      out.tools = [{
        functionDeclarations: ir.tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        })),
      }]
    }
    return out
  }

  // 默认编码为 openai-completions
  const messages = []
  if (ir.system) messages.push({ role: 'system', content: ir.system })
  for (const msg of ir.messages) {
    const textParts = msg.parts.filter(p => p.type === 'text').map(p => p.text)
    const imageParts = msg.parts.filter(p => p.type === 'image')
    const toolUses = msg.parts.filter(p => p.type === 'tool_use')
    const toolResults = msg.parts.filter(p => p.type === 'tool_result')
    if (msg.role === 'assistant' && toolUses.length) {
      messages.push({
        role: 'assistant',
        content: textParts.length ? textParts.join('') : null,
        tool_calls: toolUses.map(tu => ({
          id: tu.id,
          type: 'function',
          function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
        })),
      })
    } else if (toolResults.length) {
      const extraImgs = []
      for (const tr of toolResults) {
        const finalContent = tr.isError
          ? (tr.content ? `[Tool Error] ${tr.content}` : '[Tool Execution Error]')
          : tr.content
        messages.push({ role: 'tool', tool_call_id: tr.toolUseId, content: finalContent })
        if (Array.isArray(tr.images)) extraImgs.push(...tr.images)
      }
      const allImgs = [...imageParts, ...extraImgs]
      if (textParts.length || allImgs.length) {
        if (!allImgs.length) {
          messages.push({ role: 'user', content: textParts.join('') })
        } else {
          const blocks = []
          const txt = textParts.join('')
          if (txt) blocks.push({ type: 'text', text: txt })
          for (const img of allImgs) blocks.push(encodeOpenAiChatImageBlock(img))
          messages.push({ role: 'user', content: blocks })
        }
      }
    } else if (imageParts.length) {
      const blocks = []
      const txt = textParts.join('')
      if (txt) blocks.push({ type: 'text', text: txt })
      for (const img of imageParts) blocks.push(encodeOpenAiChatImageBlock(img))
      messages.push({ role: msg.role, content: blocks })
    } else {
      messages.push({ role: msg.role, content: textParts.join('') })
    }
  }
  const out = { model: ir.model, messages, stream: Boolean(ir.stream) }
  if (ir.maxTokens) out.max_tokens = ir.maxTokens
  if (ir.temperature !== undefined) out.temperature = ir.temperature
  if (ir.stream) out.stream_options = { include_usage: true }
  if (ir.tools.length) {
    out.tools = ir.tools.map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }))
  }
  return out
}

// === 3. 非流式响应解码 → Canonical Response ===

export function decodeResponseToIr(protocol, body) {
  const b = body && typeof body === 'object' ? body : {}
  if (protocol === 'anthropic-messages') {
    const text = []
    const reasoning = []
    const toolCalls = []
    for (const blk of Array.isArray(b.content) ? b.content : []) {
      if (blk?.type === 'text') text.push(blk.text || '')
      else if (blk?.type === 'thinking') reasoning.push(blk.thinking || '')
      else if (blk?.type === 'tool_use') {
        toolCalls.push({
          id: String(blk.id || ''),
          name: String(blk.name || ''),
          arguments: JSON.stringify(blk.input || {}),
        })
      }
    }
    return {
      id: String(b.id || `msg_${crypto.randomBytes(6).toString('hex')}`),
      model: String(b.model || ''),
      text: text.join(''),
      reasoning: reasoning.join(''),
      toolCalls,
      stopReason: b.stop_reason === 'tool_use' ? 'tool_use' : (b.stop_reason === 'max_tokens' ? 'max_tokens' : 'end_turn'),
      usage: {
        inputTokens: Number(b.usage?.input_tokens || 0),
        outputTokens: Number(b.usage?.output_tokens || 0),
        cacheReadTokens: Number(b.usage?.cache_read_input_tokens || 0),
        cacheWriteTokens: Number(b.usage?.cache_creation_input_tokens || 0),
      },
    }
  }

  if (protocol === 'openai-responses') {
    const text = []
    const reasoning = []
    const toolCalls = []
    if (typeof b.output_text === 'string' && b.output_text) text.push(b.output_text)
    for (const item of Array.isArray(b.output) ? b.output : []) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === 'output_text' || c?.type === 'text') text.push(c.text || '')
        }
      } else if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s?.text === 'string') reasoning.push(s.text)
        }
      } else if (item?.type === 'function_call') {
        toolCalls.push({
          id: String(item.call_id || item.id || ''),
          name: String(item.name || ''),
          arguments: String(item.arguments || '{}'),
        })
      }
    }
    const rawIn = Number(b.usage?.input_tokens || 0)
    const cached = Math.max(0, Number(b.usage?.input_tokens_details?.cached_tokens ?? b.usage?.prompt_tokens_details?.cached_tokens ?? 0))
    return {
      id: String(b.id || `resp_${crypto.randomBytes(6).toString('hex')}`),
      model: String(b.model || ''),
      text: text.join(''),
      reasoning: reasoning.join(''),
      toolCalls,
      stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
      usage: {
        inputTokens: Math.max(0, rawIn - cached),
        outputTokens: Number(b.usage?.output_tokens || 0),
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
      },
    }
  }

  if (protocol === 'google-generative-ai') {
    const cand = b.candidates?.[0] || {}
    const parts = cand.content?.parts || []
    const text = []
    const reasoning = []
    const toolCalls = []
    for (const p of parts) {
      if (p.thought === true && typeof p.text === 'string') reasoning.push(p.text)
      else if (typeof p.text === 'string') text.push(p.text)
      else if (p.functionCall) {
        toolCalls.push({
          id: `call_${crypto.randomBytes(4).toString('hex')}`,
          name: String(p.functionCall.name || ''),
          arguments: JSON.stringify(p.functionCall.args || {}),
        })
      }
    }
    const rawIn = Number(b.usageMetadata?.promptTokenCount || 0)
    const cached = Math.max(0, Number(b.usageMetadata?.cachedContentTokenCount || 0))
    const candidatesOut = Math.max(0, Number(b.usageMetadata?.candidatesTokenCount || 0))
    const thoughtsOut = Math.max(0, Number(b.usageMetadata?.thoughtsTokenCount || 0))
    return {
      id: `gem_${crypto.randomBytes(6).toString('hex')}`,
      model: String(b.modelVersion || ''),
      text: text.join(''),
      reasoning: reasoning.join(''),
      toolCalls,
      stopReason: toolCalls.length ? 'tool_use' : (cand.finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn'),
      usage: {
        inputTokens: Math.max(0, rawIn - cached),
        outputTokens: candidatesOut + thoughtsOut,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
      },
    }
  }

  // 默认 openai-completions
  const choice = b.choices?.[0] || {}
  const msg = choice.message || {}
  const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).map(tc => ({
    id: String(tc.id || `call_${crypto.randomBytes(4).toString('hex')}`),
    name: String(tc.function?.name || ''),
    arguments: String(tc.function?.arguments || '{}'),
  }))
  const reason = choice.finish_reason === 'tool_calls'
    ? 'tool_use'
    : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn')
  const rawIn = Number(b.usage?.prompt_tokens || 0)
  const cached = Math.max(0, Number(b.usage?.prompt_tokens_details?.cached_tokens ?? b.usage?.input_tokens_details?.cached_tokens ?? 0))
  return {
    id: String(b.id || `chatcmpl_${crypto.randomBytes(6).toString('hex')}`),
    model: String(b.model || ''),
    text: typeof msg.content === 'string' ? msg.content : '',
    reasoning: typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : (typeof msg.reasoning === 'string' ? msg.reasoning : ''),
    toolCalls,
    stopReason: reason,
    usage: {
      inputTokens: Math.max(0, rawIn - cached),
      outputTokens: Number(b.usage?.completion_tokens || 0),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    },
  }
}

// === 4. Canonical Response → 下游响应编码 ===

export function encodeIrToResponse(clientProtocol, ir) {
  if (clientProtocol === 'anthropic-messages') {
    const content = []
    if (ir.reasoning) content.push({ type: 'thinking', thinking: ir.reasoning })
    if (ir.text) content.push({ type: 'text', text: ir.text })
    for (const tc of ir.toolCalls) {
      let input = {}
      try { input = JSON.parse(tc.arguments || '{}') } catch {}
      content.push({ type: 'tool_use', id: tc.id, name: tc.name, input })
    }
    if (!content.length) content.push({ type: 'text', text: '' })
    const usage = {
      input_tokens: ir.usage.inputTokens,
      output_tokens: ir.usage.outputTokens,
    }
    if (ir.usage.cacheReadTokens > 0) usage.cache_read_input_tokens = ir.usage.cacheReadTokens
    if (ir.usage.cacheWriteTokens > 0) usage.cache_creation_input_tokens = ir.usage.cacheWriteTokens
    return {
      id: ir.id,
      type: 'message',
      role: 'assistant',
      model: ir.model,
      content,
      stop_reason: ir.stopReason,
      stop_sequence: null,
      usage,
    }
  }

  if (clientProtocol === 'openai-responses') {
    const output = []
    if (ir.reasoning) {
      output.push({
        id: `rs_${crypto.randomBytes(6).toString('hex')}`,
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: ir.reasoning }],
      })
    }
    if (ir.text) {
      output.push({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: ir.text }],
      })
    }
    for (const tc of ir.toolCalls) {
      const cid = tc.id || `fc_${crypto.randomBytes(6).toString('hex')}`
      output.push({
        type: 'function_call',
        id: cid,
        call_id: cid,
        name: tc.name,
        arguments: tc.arguments,
      })
    }
    const cacheRead = ir.usage.cacheReadTokens || 0
    const totalIn = ir.usage.inputTokens + cacheRead
    const usage = {
      input_tokens: totalIn,
      output_tokens: ir.usage.outputTokens,
      total_tokens: totalIn + ir.usage.outputTokens,
    }
    if (cacheRead > 0) usage.input_tokens_details = { cached_tokens: cacheRead }
    return {
      id: ir.id,
      object: 'response',
      status: 'completed',
      model: ir.model,
      output_text: ir.text,
      output,
      usage,
    }
  }

  if (clientProtocol === 'google-generative-ai') {
    const parts = []
    if (ir.reasoning) parts.push({ thought: true, text: ir.reasoning })
    if (ir.text) parts.push({ text: ir.text })
    for (const tc of ir.toolCalls) {
      let args = {}
      try { args = JSON.parse(tc.arguments || '{}') } catch {}
      parts.push({ functionCall: { name: tc.name, args } })
    }
    if (!parts.length) parts.push({ text: '' })
    const cacheRead = ir.usage.cacheReadTokens || 0
    const totalIn = ir.usage.inputTokens + cacheRead
    const usageMetadata = {
      promptTokenCount: totalIn,
      candidatesTokenCount: ir.usage.outputTokens,
      totalTokenCount: totalIn + ir.usage.outputTokens,
    }
    if (cacheRead > 0) usageMetadata.cachedContentTokenCount = cacheRead
    return {
      candidates: [{
        index: 0,
        content: { role: 'model', parts },
        finishReason: ir.stopReason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP',
      }],
      usageMetadata,
    }
  }

  // 默认 openai-completions
  const message = { role: 'assistant', content: ir.text || (ir.toolCalls.length ? null : '') }
  if (ir.reasoning) message.reasoning_content = ir.reasoning
  if (ir.toolCalls.length) {
    message.tool_calls = ir.toolCalls.map(tc => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    }))
  }
  const cacheRead = ir.usage.cacheReadTokens || 0
  const totalIn = ir.usage.inputTokens + cacheRead
  const usage = {
    prompt_tokens: totalIn,
    completion_tokens: ir.usage.outputTokens,
    total_tokens: totalIn + ir.usage.outputTokens,
  }
  if (cacheRead > 0) usage.prompt_tokens_details = { cached_tokens: cacheRead }
  return {
    id: ir.id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: ir.model,
    choices: [{
      index: 0,
      message,
      finish_reason: ir.stopReason === 'tool_use' ? 'tool_calls' : (ir.stopReason === 'max_tokens' ? 'length' : 'stop'),
    }],
    usage,
  }
}

// === 5. 跨协议 SSE 流翻译器（静态投影 + 12 组全矩阵实时流转译） ===

export function encodeIrToSseFrames(clientProtocol, ir) {
  if (clientProtocol === 'anthropic-messages') {
    const frames = []
    const startUsage = { input_tokens: ir.usage.inputTokens, output_tokens: 0 }
    if (ir.usage.cacheReadTokens > 0) startUsage.cache_read_input_tokens = ir.usage.cacheReadTokens
    if (ir.usage.cacheWriteTokens > 0) startUsage.cache_creation_input_tokens = ir.usage.cacheWriteTokens
    frames.push(`event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: ir.id,
        type: 'message',
        role: 'assistant',
        model: ir.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: startUsage,
      },
    })}\n\n`)
    let blockIdx = 0
    if (ir.reasoning) {
      frames.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: blockIdx, content_block: { type: 'thinking', thinking: '' } })}\n\n`)
      frames.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIdx, delta: { type: 'thinking_delta', thinking: ir.reasoning } })}\n\n`)
      frames.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIdx })}\n\n`)
      blockIdx++
    }
    if (ir.text || !ir.toolCalls.length) {
      frames.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: blockIdx, content_block: { type: 'text', text: '' } })}\n\n`)
      if (ir.text) {
        frames.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIdx, delta: { type: 'text_delta', text: ir.text } })}\n\n`)
      }
      frames.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIdx })}\n\n`)
      blockIdx++
    }
    for (const tc of ir.toolCalls) {
      frames.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: blockIdx, content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} } })}\n\n`)
      frames.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIdx, delta: { type: 'input_json_delta', partial_json: tc.arguments || '{}' } })}\n\n`)
      frames.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIdx })}\n\n`)
      blockIdx++
    }
    const mdUsage = { input_tokens: ir.usage.inputTokens, output_tokens: ir.usage.outputTokens }
    if (ir.usage.cacheReadTokens > 0) mdUsage.cache_read_input_tokens = ir.usage.cacheReadTokens
    if (ir.usage.cacheWriteTokens > 0) mdUsage.cache_creation_input_tokens = ir.usage.cacheWriteTokens
    frames.push(`event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: ir.stopReason, stop_sequence: null },
      usage: mdUsage,
    })}\n\n`)
    frames.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    return frames
  }

  if (clientProtocol === 'openai-responses') {
    const respObj = encodeIrToResponse('openai-responses', ir)
    const frames = []
    frames.push(`event: response.created\ndata: ${JSON.stringify({
      type: 'response.created',
      response: { id: ir.id, object: 'response', status: 'in_progress', model: ir.model, output: [] },
    })}\n\n`)
    let outIdx = 0
    if (ir.reasoning) {
      const rsItemId = `rs_${crypto.randomBytes(6).toString('hex')}`
      frames.push(`event: response.output_item.added\ndata: ${JSON.stringify({
        type: 'response.output_item.added',
        output_index: outIdx,
        item: { id: rsItemId, type: 'reasoning', status: 'in_progress', summary: [] },
      })}\n\n`)
      frames.push(`event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
        type: 'response.reasoning_summary_text.delta', item_id: rsItemId, output_index: outIdx, summary_index: 0, delta: ir.reasoning,
      })}\n\n`)
      frames.push(`event: response.reasoning_summary_text.done\ndata: ${JSON.stringify({
        type: 'response.reasoning_summary_text.done', item_id: rsItemId, output_index: outIdx, summary_index: 0, text: ir.reasoning,
      })}\n\n`)
      frames.push(`event: response.output_item.done\ndata: ${JSON.stringify({
        type: 'response.output_item.done',
        output_index: outIdx,
        item: { id: rsItemId, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: ir.reasoning }] },
      })}\n\n`)
      outIdx++
    }
    if (ir.text) {
      const msgItemId = `msg_${crypto.randomBytes(6).toString('hex')}`
      frames.push(`event: response.output_item.added\ndata: ${JSON.stringify({
        type: 'response.output_item.added',
        output_index: outIdx,
        item: { id: msgItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      })}\n\n`)
      frames.push(`event: response.output_text.delta\ndata: ${JSON.stringify({
        type: 'response.output_text.delta', item_id: msgItemId, output_index: outIdx, content_index: 0, delta: ir.text,
      })}\n\n`)
      frames.push(`event: response.output_text.done\ndata: ${JSON.stringify({
        type: 'response.output_text.done', item_id: msgItemId, output_index: outIdx, content_index: 0, text: ir.text,
      })}\n\n`)
      frames.push(`event: response.output_item.done\ndata: ${JSON.stringify({
        type: 'response.output_item.done',
        output_index: outIdx,
        item: { id: msgItemId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: ir.text }] },
      })}\n\n`)
      outIdx++
    }
    for (const tc of ir.toolCalls) {
      const fcItemId = tc.id || `fc_${crypto.randomBytes(6).toString('hex')}`
      frames.push(`event: response.output_item.added\ndata: ${JSON.stringify({
        type: 'response.output_item.added',
        output_index: outIdx,
        item: { id: fcItemId, type: 'function_call', status: 'in_progress', call_id: fcItemId, name: tc.name, arguments: '' },
      })}\n\n`)
      if (tc.arguments) {
        frames.push(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
          type: 'response.function_call_arguments.delta', item_id: fcItemId, output_index: outIdx, delta: tc.arguments,
        })}\n\n`)
      }
      frames.push(`event: response.function_call_arguments.done\ndata: ${JSON.stringify({
        type: 'response.function_call_arguments.done', item_id: fcItemId, output_index: outIdx, arguments: tc.arguments,
      })}\n\n`)
      frames.push(`event: response.output_item.done\ndata: ${JSON.stringify({
        type: 'response.output_item.done',
        output_index: outIdx,
        item: { id: fcItemId, type: 'function_call', status: 'completed', call_id: fcItemId, name: tc.name, arguments: tc.arguments },
      })}\n\n`)
      outIdx++
    }
    frames.push(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: respObj })}\n\n`)
    return frames
  }

  if (clientProtocol === 'google-generative-ai') {
    return [`data: ${JSON.stringify(encodeIrToResponse('google-generative-ai', ir))}\n\n`]
  }

  // openai-completions
  const created = Math.floor(Date.now() / 1000)
  const delta = { role: 'assistant' }
  if (ir.text) delta.content = ir.text
  if (ir.reasoning) delta.reasoning_content = ir.reasoning
  if (ir.toolCalls.length) {
    delta.tool_calls = ir.toolCalls.map((tc, index) => ({
      index,
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    }))
  }
  const finishReason = ir.stopReason === 'tool_use' ? 'tool_calls' : (ir.stopReason === 'max_tokens' ? 'length' : 'stop')
  const cacheRead = ir.usage.cacheReadTokens || 0
  const totalIn = ir.usage.inputTokens + cacheRead
  const usage = { prompt_tokens: totalIn, completion_tokens: ir.usage.outputTokens, total_tokens: totalIn + ir.usage.outputTokens }
  if (cacheRead > 0) usage.prompt_tokens_details = { cached_tokens: cacheRead }
  return [
    `data: ${JSON.stringify({ id: ir.id, object: 'chat.completion.chunk', created, model: ir.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: ir.id, object: 'chat.completion.chunk', created, model: ir.model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`,
    'data: [DONE]\n\n',
  ]
}

export function sniffUsageFromSsePayload(
  protocol,
  rawPayload,
  acc = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
) {
  if (acc.cacheReadTokens === undefined) acc.cacheReadTokens = 0
  if (acc.cacheWriteTokens === undefined) acc.cacheWriteTokens = 0
  const payload = String(rawPayload || '').trim()
  if (!payload || payload === '[DONE]') return acc
  try {
    const obj = JSON.parse(payload)
    if (protocol === 'anthropic-messages') {
      const u = obj.message?.usage || obj.usage
      if (u) {
        if (u.input_tokens) acc.inputTokens = Math.max(acc.inputTokens, u.input_tokens)
        if (u.output_tokens) acc.outputTokens = Math.max(acc.outputTokens, u.output_tokens)
        if (u.cache_read_input_tokens) acc.cacheReadTokens = Math.max(acc.cacheReadTokens, u.cache_read_input_tokens)
        if (u.cache_creation_input_tokens) acc.cacheWriteTokens = Math.max(acc.cacheWriteTokens, u.cache_creation_input_tokens)
      }
    } else if (protocol === 'google-generative-ai') {
      const um = obj.usageMetadata
      if (um) {
        const prevCached = acc.cacheReadTokens
        if (um.cachedContentTokenCount) acc.cacheReadTokens = Math.max(acc.cacheReadTokens, Math.max(0, Number(um.cachedContentTokenCount)))
        if (um.promptTokenCount != null && Number(um.promptTokenCount) > 0) {
          const uncached = Math.max(0, Number(um.promptTokenCount) - acc.cacheReadTokens)
          acc.inputTokens = acc.cacheReadTokens > prevCached ? uncached : Math.max(acc.inputTokens, uncached)
        }
        const cand = Number(um.candidatesTokenCount || 0)
        const thoughts = Number(um.thoughtsTokenCount || 0)
        if (um.candidatesTokenCount != null || um.thoughtsTokenCount != null) {
          acc.outputTokens = Math.max(acc.outputTokens, Math.max(0, cand) + Math.max(0, thoughts))
        }
      }
    } else {
      const u = obj.usage || obj.response?.usage
      if (u) {
        const prevCached = acc.cacheReadTokens
        const cached = Math.max(0, Number(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0))
        if (cached > 0) acc.cacheReadTokens = Math.max(acc.cacheReadTokens, cached)
        const rawIn = u.prompt_tokens ?? u.input_tokens
        if (rawIn != null && Number(rawIn) > 0) {
          const uncached = Math.max(0, Number(rawIn) - acc.cacheReadTokens)
          acc.inputTokens = acc.cacheReadTokens > prevCached ? uncached : Math.max(acc.inputTokens, uncached)
        }
        const rawOut = u.completion_tokens ?? u.output_tokens
        if (rawOut) acc.outputTokens = Math.max(acc.outputTokens, rawOut)
      }
    }
  } catch {}
  return acc
}

/** 从 SSE 原始分片文本中被动嗅探 usage 字段（含 Prompt Cache Token、Gemini thoughtsTokenCount 与多行 data: 拼接） */
export function sniffUsageFromSseChunk(
  protocol,
  chunkText,
  acc = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
) {
  if (acc.cacheReadTokens === undefined) acc.cacheReadTokens = 0
  if (acc.cacheWriteTokens === undefined) acc.cacheWriteTokens = 0
  let dataLines = []
  for (const rawLine of String(chunkText || '').split(/\r?\n/)) {
    if (!rawLine.trim()) {
      if (dataLines.length) {
        sniffUsageFromSsePayload(protocol, dataLines.join('\n'), acc)
        dataLines = []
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
    sniffUsageFromSsePayload(protocol, dataLines.join('\n'), acc)
  }
  return acc
}

/** 跨 TCP 分片的行缓冲 SSE Usage 嗅探器 */
export class SseUsageSniffer {
  constructor(protocol) {
    this.protocol = protocol
    this.decoder = new TextDecoder()
    this.lineBuf = ''
    this.dataLines = []
    this.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  }

  _processLine(rawLine) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.trim()) {
      if (this.dataLines.length) {
        sniffUsageFromSsePayload(this.protocol, this.dataLines.join('\n'), this.usage)
        this.dataLines = []
      }
      return
    }
    if (line.startsWith(':')) return
    const trimmed = line.trimStart()
    if (trimmed.startsWith('data:')) {
      const rest = trimmed.slice(5)
      this.dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
    }
  }

  pushBytes(uint8Chunk) {
    const text = this.decoder.decode(uint8Chunk, { stream: true })
    if (text) this.pushText(text)
  }

  pushText(text) {
    this.lineBuf += text
    const lines = this.lineBuf.split(/\r?\n/)
    this.lineBuf = lines.pop() || ''
    for (const line of lines) {
      this._processLine(line)
    }
  }

  finish() {
    const tail = this.decoder.decode()
    if (tail) this.lineBuf += tail
    if (this.lineBuf.trim()) {
      const rem = this.lineBuf
      this.lineBuf = ''
      this._processLine(rem)
    }
    if (this.dataLines.length) {
      sniffUsageFromSsePayload(this.protocol, this.dataLines.join('\n'), this.usage)
      this.dataLines = []
    }
    return this.usage
  }
}

/** 统一 12 组跨协议实时 SSE 流翻译器 */
export class CrossProtocolSseTranslator {
  constructor(upstreamProto, inboundProto, model = '') {
    this.upstreamProto = upstreamProto
    this.inboundProto = inboundProto
    this.model = model
    this.msgId = `msg_${crypto.randomBytes(6).toString('hex')}`
    this.created = Math.floor(Date.now() / 1000)
    this.decoder = new TextDecoder()
    this.lineBuf = ''
    this.currentEvent = ''
    this.dataLines = []
    this.started = false
    this.finished = false
    this.stopReason = 'end_turn'
    this.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    this.streamError = null

    this.upToolMap = new Map()
    this.upToolHasArgs = new Set()
    this.nextUpSlot = 0
    this.sawToolCall = false

    this.nextBlockIndex = 0
    this.activeBlock = null
    this.downToolBlocks = new Map()
    this.accumulatedText = ''
    this.accumulatedReasoning = ''
    this.oaiRoleSent = false
    this.respReasoningItemId = `rs_${crypto.randomBytes(6).toString('hex')}`
    this.respReasoningIdx = null
    this.respTextItemId = `msg_${crypto.randomBytes(6).toString('hex')}`
    this.respTextIdx = null
    this.respToolItems = new Map()
    this.geminiEmittedPart = false
  }

  pushBytes(uint8Chunk) {
    const text = this.decoder.decode(uint8Chunk, { stream: true })
    return text ? this.push(text) : []
  }

  push(chunkText) {
    this.lineBuf += chunkText
    const lines = this.lineBuf.split(/\r?\n/)
    this.lineBuf = lines.pop() || ''
    const out = []
    for (const raw of lines) {
      this._processLine(raw, out)
    }
    return out
  }

  finish() {
    const out = []
    const tail = this.decoder.decode()
    if (tail) this.lineBuf += tail
    if (this.lineBuf.trim()) {
      const rem = this.lineBuf
      this.lineBuf = ''
      this._processLine(rem, out)
    }
    if (this.dataLines.length) {
      const joined = this.dataLines.join('\n')
      this.dataLines = []
      this._dispatchSseEvent(joined, out)
      this.currentEvent = ''
    }
    if (this.finished) return out
    this.finished = true
    this._emitFinish(out)
    return out
  }

  _processLine(rawLine, out) {
    if (this.finished) return
    const line = rawLine.replace(/\r$/, '')
    // WHATWG SSE 规范：空行派发事件并拼接同事件多行 data:
    if (!line.trim()) {
      if (this.dataLines.length) {
        const joined = this.dataLines.join('\n')
        this.dataLines = []
        this._dispatchSseEvent(joined, out)
      }
      this.currentEvent = ''
      return
    }
    if (line.startsWith(':')) return
    const trimmed = line.trimStart()
    if (trimmed.startsWith('event:')) {
      this.currentEvent = trimmed.slice(6).trim()
      return
    }
    if (trimmed.startsWith('data:')) {
      const rest = trimmed.slice(5)
      this.dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
    }
  }

  _dispatchSseEvent(rawData, out) {
    if (this.finished) return
    const data = String(rawData || '').trim()
    if (!data || data === '[DONE]') return
    sniffUsageFromSsePayload(this.upstreamProto, data, this.usage)
    let obj
    try { obj = JSON.parse(data) } catch { return }

    const evName = obj.type || this.currentEvent
    if (evName === 'error' || evName === 'response.failed') {
      const rawMsg = obj.error?.message || obj.response?.error?.message || obj.message || 'upstream stream error'
      const clean = sanitizeErrorText(rawMsg).slice(0, 240)
      this._encodeDownstreamEvent({ type: 'error', message: clean }, out)
      return
    }
    const fakeErr = detectFake200Error(data)
    if (fakeErr) {
      this._encodeDownstreamEvent({ type: 'error', message: fakeErr }, out)
      return
    }

    const events = this._decodeUpstreamEvent(obj)
    for (const ev of events) {
      if (this.finished) break
      this._encodeDownstreamEvent(ev, out)
    }
  }

  _allocUpSlot(key) {
    if (this.upToolMap.has(key)) return this.upToolMap.get(key)
    const slot = this.nextUpSlot++
    this.upToolMap.set(key, slot)
    return slot
  }

  _decodeUpstreamEvent(obj) {
    const events = []
    if (this.upstreamProto === 'anthropic-messages') {
      const etype = obj.type || this.currentEvent
      if (etype === 'message_start') {
        events.push({ type: 'start', model: obj.message?.model || '' })
      } else if (etype === 'content_block_start') {
        const idx = obj.index ?? 0
        if (obj.content_block?.type === 'tool_use') {
          this.sawToolCall = true
          const slot = this._allocUpSlot(`anth_${idx}`)
          events.push({
            type: 'tool_start',
            slot,
            id: String(obj.content_block.id || '').trim() || `call_${crypto.randomBytes(4).toString('hex')}`,
            name: obj.content_block.name || '',
          })
          const inp = obj.content_block.input
          const nonEmpty = inp != null && (
            (typeof inp === 'object' && !Array.isArray(inp) && Object.keys(inp).length > 0)
            || (typeof inp === 'string' && inp.trim() && inp.trim() !== '{}')
            || Array.isArray(inp)
          )
          if (nonEmpty) {
            this.upToolHasArgs.add(slot)
            events.push({
              type: 'tool_args',
              slot,
              delta: typeof inp === 'string' ? inp : JSON.stringify(inp),
            })
          }
        }
      } else if (etype === 'content_block_delta') {
        const idx = obj.index ?? 0
        const d = obj.delta || {}
        if (d.type === 'thinking_delta' && d.thinking) events.push({ type: 'thinking', text: d.thinking })
        else if (d.type === 'text_delta' && d.text) events.push({ type: 'text', text: d.text })
        else if (d.type === 'input_json_delta' && d.partial_json) {
          const slot = this._allocUpSlot(`anth_${idx}`)
          this.upToolHasArgs.add(slot)
          events.push({ type: 'tool_args', slot, delta: d.partial_json })
        }
      } else if (etype === 'content_block_stop') {
        const idx = obj.index ?? 0
        const slot = this.upToolMap.get(`anth_${idx}`)
        if (slot !== undefined && !this.upToolHasArgs.has(slot)) {
          this.upToolHasArgs.add(slot)
          events.push({ type: 'tool_args', slot, delta: '{}' })
        }
      } else if (etype === 'message_delta' && obj.delta?.stop_reason) {
        const sr = obj.delta.stop_reason
        events.push({ type: 'finish', stopReason: sr === 'tool_use' ? 'tool_use' : (sr === 'max_tokens' ? 'max_tokens' : 'end_turn') })
      }
      return events
    }

    if (this.upstreamProto === 'openai-responses') {
      const etype = obj.type || this.currentEvent
      if (etype === 'response.created' || etype === 'response.in_progress') {
        events.push({ type: 'start', model: obj.response?.model || '' })
      } else if ((etype === 'response.reasoning_summary_text.delta' || etype === 'response.reasoning_text.delta') && obj.delta) {
        events.push({ type: 'thinking', text: obj.delta })
      } else if (etype === 'response.output_text.delta' && obj.delta) {
        events.push({ type: 'text', text: obj.delta })
      } else if (etype === 'response.output_item.added' && obj.item?.type === 'function_call') {
        this.sawToolCall = true
        const key = obj.item.id ? `resp_${obj.item.id}` : `resp_idx_${obj.output_index ?? 0}`
        const slot = this._allocUpSlot(key)
        events.push({
          type: 'tool_start',
          slot,
          id: String(obj.item.call_id || obj.item.id || '').trim() || `call_${crypto.randomBytes(4).toString('hex')}`,
          name: obj.item.name || '',
        })
        if (typeof obj.item.arguments === 'string' && obj.item.arguments.trim()) {
          this.upToolHasArgs.add(slot)
          events.push({ type: 'tool_args', slot, delta: obj.item.arguments })
        }
      } else if (etype === 'response.function_call_arguments.delta' && obj.delta) {
        const key = obj.item_id ? `resp_${obj.item_id}` : `resp_idx_${obj.output_index ?? 0}`
        const slot = this._allocUpSlot(key)
        this.upToolHasArgs.add(slot)
        events.push({ type: 'tool_args', slot, delta: obj.delta })
      } else if (etype === 'response.function_call_arguments.done' && typeof obj.arguments === 'string' && obj.arguments.trim()) {
        const key = obj.item_id ? `resp_${obj.item_id}` : `resp_idx_${obj.output_index ?? 0}`
        const slot = this._allocUpSlot(key)
        if (!this.upToolHasArgs.has(slot)) {
          this.upToolHasArgs.add(slot)
          events.push({ type: 'tool_args', slot, delta: obj.arguments })
        }
      } else if (etype === 'response.output_item.done' && obj.item?.type === 'function_call' && typeof obj.item.arguments === 'string' && obj.item.arguments.trim()) {
        const key = obj.item.id ? `resp_${obj.item.id}` : `resp_idx_${obj.output_index ?? 0}`
        const slot = this._allocUpSlot(key)
        if (!this.upToolHasArgs.has(slot)) {
          this.upToolHasArgs.add(slot)
          events.push({ type: 'tool_args', slot, delta: obj.item.arguments })
        }
      } else if (etype === 'response.completed') {
        const reason = this.sawToolCall
          ? 'tool_use'
          : (obj.response?.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn')
        events.push({ type: 'finish', stopReason: reason })
      }
      return events
    }

    if (this.upstreamProto === 'google-generative-ai') {
      if (!this.started) events.push({ type: 'start', model: obj.modelVersion || '' })
      const parts = obj.candidates?.[0]?.content?.parts || []
      for (const p of parts) {
        if (p.thought === true && p.text) events.push({ type: 'thinking', text: p.text })
        else if (p.text) events.push({ type: 'text', text: p.text })
        else if (p.functionCall) {
          this.sawToolCall = true
          const slot = this._allocUpSlot(`gem_fc_${this.nextUpSlot}`)
          events.push({
            type: 'tool_start',
            slot,
            id: `call_${crypto.randomBytes(4).toString('hex')}`,
            name: p.functionCall.name || '',
          })
          events.push({ type: 'tool_args', slot, delta: JSON.stringify(p.functionCall.args || {}) })
        }
      }
      const fr = obj.candidates?.[0]?.finishReason
      if (fr) {
        events.push({ type: 'finish', stopReason: this.sawToolCall ? 'tool_use' : (fr === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn') })
      }
      return events
    }

    // openai-completions
    if (!this.started) events.push({ type: 'start', model: obj.model || '' })
    const choice = obj.choices?.[0]
    if (!choice) return events
    const delta = choice.delta || {}
    const rc = delta.reasoning_content || delta.reasoning
    if (typeof rc === 'string' && rc) events.push({ type: 'thinking', text: rc })
    if (typeof delta.content === 'string' && delta.content) events.push({ type: 'text', text: delta.content })
    if (Array.isArray(delta.tool_calls)) {
      this.sawToolCall = true
      for (const tc of delta.tool_calls) {
        const tcIdx = Number.isInteger(tc.index) ? tc.index : 0
        const key = `oai_${tcIdx}`
        const isNew = !this.upToolMap.has(key)
        const slot = this._allocUpSlot(key)
        if (isNew) {
          events.push({
            type: 'tool_start',
            slot,
            id: String(tc.id || '').trim() || `toolu_${crypto.randomBytes(4).toString('hex')}`,
            name: tc.function?.name || '',
          })
        }
        if (tc.function?.arguments) {
          events.push({ type: 'tool_args', slot, delta: tc.function.arguments })
        }
      }
    }
    if (choice.finish_reason) {
      events.push({
        type: 'finish',
        stopReason: choice.finish_reason === 'tool_calls' ? 'tool_use' : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn'),
      })
    }
    return events
  }

  _ensureStarted(hintModel, out) {
    if (this.started) return
    this.started = true
    if (!this.model && hintModel) this.model = hintModel
    if (this.inboundProto === 'anthropic-messages') {
      const u = { input_tokens: this.usage.inputTokens, output_tokens: 0 }
      if (this.usage.cacheReadTokens > 0) u.cache_read_input_tokens = this.usage.cacheReadTokens
      if (this.usage.cacheWriteTokens > 0) u.cache_creation_input_tokens = this.usage.cacheWriteTokens
      out.push(`event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: this.msgId, type: 'message', role: 'assistant', model: this.model,
          content: [], stop_reason: null, stop_sequence: null, usage: u,
        },
      })}\n\n`)
    } else if (this.inboundProto === 'openai-responses') {
      out.push(`event: response.created\ndata: ${JSON.stringify({
        type: 'response.created',
        response: { id: this.msgId, object: 'response', status: 'in_progress', model: this.model, output: [] },
      })}\n\n`)
    }
  }

  _closeActiveAnthropicBlock(out) {
    if (this.activeBlock) {
      if (this.activeBlock.slot !== undefined && this.activeBlock.slot !== null) {
        const tb = this.downToolBlocks.get(this.activeBlock.slot)
        if (tb) tb.closed = true
      }
      out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: this.activeBlock.index })}\n\n`)
      this.activeBlock = null
    }
  }

  _encodeDownstreamEvent(ev, out) {
    if (ev.type === 'start') {
      this._ensureStarted(ev.model, out)
      return
    }
    if (ev.type === 'thinking') {
      this._ensureStarted('', out)
      this.accumulatedReasoning += ev.text
      if (this.inboundProto === 'anthropic-messages') {
        if (!this.activeBlock || this.activeBlock.kind !== 'thinking') {
          this._closeActiveAnthropicBlock(out)
          this.activeBlock = { kind: 'thinking', index: this.nextBlockIndex++, slot: null, closed: false }
          out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: this.activeBlock.index, content_block: { type: 'thinking', thinking: '' } })}\n\n`)
        }
        out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: this.activeBlock.index, delta: { type: 'thinking_delta', thinking: ev.text } })}\n\n`)
      } else if (this.inboundProto === 'openai-completions') {
        const delta = { reasoning_content: ev.text }
        if (!this.oaiRoleSent) { delta.role = 'assistant'; this.oaiRoleSent = true }
        out.push(`data: ${JSON.stringify({ id: this.msgId, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
      } else if (this.inboundProto === 'openai-responses') {
        if (this.respReasoningIdx === null) {
          this.respReasoningIdx = this.nextBlockIndex++
          out.push(`event: response.output_item.added\ndata: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: this.respReasoningIdx,
            item: { id: this.respReasoningItemId, type: 'reasoning', status: 'in_progress', summary: [] },
          })}\n\n`)
        }
        out.push(`event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
          type: 'response.reasoning_summary_text.delta',
          item_id: this.respReasoningItemId,
          output_index: this.respReasoningIdx,
          summary_index: 0,
          delta: ev.text,
        })}\n\n`)
      } else if (this.inboundProto === 'google-generative-ai') {
        this.geminiEmittedPart = true
        out.push(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ thought: true, text: ev.text }] } }] })}\n\n`)
      }
      return
    }
    if (ev.type === 'text') {
      this._ensureStarted('', out)
      this.accumulatedText += ev.text
      if (this.inboundProto === 'anthropic-messages') {
        if (!this.activeBlock || this.activeBlock.kind !== 'text') {
          this._closeActiveAnthropicBlock(out)
          this.activeBlock = { kind: 'text', index: this.nextBlockIndex++, slot: null, closed: false }
          out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: this.activeBlock.index, content_block: { type: 'text', text: '' } })}\n\n`)
        }
        out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: this.activeBlock.index, delta: { type: 'text_delta', text: ev.text } })}\n\n`)
      } else if (this.inboundProto === 'openai-completions') {
        const delta = { content: ev.text }
        if (!this.oaiRoleSent) { delta.role = 'assistant'; this.oaiRoleSent = true }
        out.push(`data: ${JSON.stringify({ id: this.msgId, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
      } else if (this.inboundProto === 'openai-responses') {
        if (this.respTextIdx === null) {
          this.respTextIdx = this.nextBlockIndex++
          out.push(`event: response.output_item.added\ndata: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: this.respTextIdx,
            item: { id: this.respTextItemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          })}\n\n`)
        }
        out.push(`event: response.output_text.delta\ndata: ${JSON.stringify({
          type: 'response.output_text.delta', item_id: this.respTextItemId, output_index: this.respTextIdx, content_index: 0, delta: ev.text,
        })}\n\n`)
      } else if (this.inboundProto === 'google-generative-ai') {
        this.geminiEmittedPart = true
        out.push(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: ev.text }] } }] })}\n\n`)
      }
      return
    }
    if (ev.type === 'tool_start') {
      this._ensureStarted('', out)
      const safeId = String(ev.id || '').trim() || `fc_${crypto.randomBytes(6).toString('hex')}`
      if (this.inboundProto === 'anthropic-messages') {
        // 先闭合前一个活跃块（含前一个工具块），再开启新工具块
        this._closeActiveAnthropicBlock(out)
        if (!this.downToolBlocks.has(ev.slot)) {
          const idx = this.nextBlockIndex++
          const blk = { kind: 'tool_use', index: idx, slot: ev.slot, closed: false, id: safeId, name: ev.name, args: '' }
          this.downToolBlocks.set(ev.slot, blk)
          this.activeBlock = blk
          out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: safeId, name: ev.name, input: {} } })}\n\n`)
        }
      } else if (this.inboundProto === 'openai-completions') {
        const delta = { tool_calls: [{ index: ev.slot, id: safeId, type: 'function', function: { name: ev.name, arguments: '' } }] }
        if (!this.oaiRoleSent) { delta.role = 'assistant'; this.oaiRoleSent = true }
        out.push(`data: ${JSON.stringify({ id: this.msgId, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
      } else if (this.inboundProto === 'openai-responses') {
        const outIdx = this.nextBlockIndex++
        this.respToolItems.set(ev.slot, { outIdx, itemId: safeId, name: ev.name, args: '' })
        out.push(`event: response.output_item.added\ndata: ${JSON.stringify({
          type: 'response.output_item.added',
          output_index: outIdx,
          item: { id: safeId, type: 'function_call', status: 'in_progress', call_id: safeId, name: ev.name, arguments: '' },
        })}\n\n`)
      } else if (this.inboundProto === 'google-generative-ai') {
        this.downToolBlocks.set(ev.slot, { index: ev.slot, slot: ev.slot, closed: false, id: safeId, name: ev.name, args: '' })
      }
      return
    }
    if (ev.type === 'tool_args') {
      this._ensureStarted('', out)
      if (this.inboundProto === 'anthropic-messages') {
        const blk = this.downToolBlocks.get(ev.slot)
        if (blk && !blk.closed) {
          out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blk.index, delta: { type: 'input_json_delta', partial_json: ev.delta } })}\n\n`)
        }
      } else if (this.inboundProto === 'openai-completions') {
        out.push(`data: ${JSON.stringify({ id: this.msgId, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta: { tool_calls: [{ index: ev.slot, function: { arguments: ev.delta } }] }, finish_reason: null }] })}\n\n`)
      } else if (this.inboundProto === 'openai-responses') {
        const slot = this.respToolItems.get(ev.slot)
        if (slot) {
          slot.args += ev.delta
          out.push(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
            type: 'response.function_call_arguments.delta', item_id: slot.itemId, output_index: slot.outIdx, delta: ev.delta,
          })}\n\n`)
        }
      } else if (this.inboundProto === 'google-generative-ai') {
        const blk = this.downToolBlocks.get(ev.slot)
        if (blk) blk.args += ev.delta
      }
      return
    }
    if (ev.type === 'finish') {
      this.stopReason = ev.stopReason
      return
    }
    if (ev.type === 'error') {
      this.streamError = ev.message
      this.finished = true
      this._ensureStarted('', out)
      if (this.inboundProto === 'anthropic-messages') {
        this._closeActiveAnthropicBlock(out)
        out.push(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: ev.message } })}\n\n`)
      } else if (this.inboundProto === 'openai-responses') {
        out.push(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { code: 'upstream_error', message: ev.message } })}\n\n`)
      } else if (this.inboundProto === 'google-generative-ai') {
        out.push(`data: ${JSON.stringify({ error: { code: 502, message: ev.message, status: 'INTERNAL' } })}\n\n`)
      } else {
        out.push(`data: ${JSON.stringify({ error: { message: ev.message, type: 'server_error' } })}\n\n`)
        out.push('data: [DONE]\n\n')
      }
    }
  }

  _emitFinish(out) {
    this._ensureStarted('', out)
    if (this.inboundProto === 'anthropic-messages') {
      this._closeActiveAnthropicBlock(out)
      for (const blk of this.downToolBlocks.values()) {
        if (!blk.closed) {
          blk.closed = true
          out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blk.index })}\n\n`)
        }
      }
      const mdUsage = { input_tokens: this.usage.inputTokens, output_tokens: this.usage.outputTokens }
      if (this.usage.cacheReadTokens > 0) mdUsage.cache_read_input_tokens = this.usage.cacheReadTokens
      if (this.usage.cacheWriteTokens > 0) mdUsage.cache_creation_input_tokens = this.usage.cacheWriteTokens
      out.push(`event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: this.stopReason, stop_sequence: null },
        usage: mdUsage,
      })}\n\n`)
      out.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      return
    }
    if (this.inboundProto === 'openai-responses') {
      const outputByIdx = new Map()
      if (this.respReasoningIdx !== null) {
        out.push(`event: response.reasoning_summary_text.done\ndata: ${JSON.stringify({
          type: 'response.reasoning_summary_text.done',
          item_id: this.respReasoningItemId,
          output_index: this.respReasoningIdx,
          summary_index: 0,
          text: this.accumulatedReasoning,
        })}\n\n`)
        const rsItem = {
          id: this.respReasoningItemId,
          type: 'reasoning',
          status: 'completed',
          summary: [{ type: 'summary_text', text: this.accumulatedReasoning }],
        }
        out.push(`event: response.output_item.done\ndata: ${JSON.stringify({
          type: 'response.output_item.done', output_index: this.respReasoningIdx, item: rsItem,
        })}\n\n`)
        outputByIdx.set(this.respReasoningIdx, rsItem)
      }
      if (this.respTextIdx !== null) {
        out.push(`event: response.output_text.done\ndata: ${JSON.stringify({
          type: 'response.output_text.done', item_id: this.respTextItemId, output_index: this.respTextIdx, content_index: 0, text: this.accumulatedText,
        })}\n\n`)
        const msgItem = { id: this.respTextItemId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: this.accumulatedText }] }
        out.push(`event: response.output_item.done\ndata: ${JSON.stringify({
          type: 'response.output_item.done', output_index: this.respTextIdx, item: msgItem,
        })}\n\n`)
        outputByIdx.set(this.respTextIdx, msgItem)
      }
      for (const slot of this.respToolItems.values()) {
        const finalArgs = slot.args || '{}'
        out.push(`event: response.function_call_arguments.done\ndata: ${JSON.stringify({
          type: 'response.function_call_arguments.done', item_id: slot.itemId, output_index: slot.outIdx, arguments: finalArgs,
        })}\n\n`)
        const fcItem = { id: slot.itemId, type: 'function_call', status: 'completed', call_id: slot.itemId, name: slot.name, arguments: finalArgs }
        out.push(`event: response.output_item.done\ndata: ${JSON.stringify({
          type: 'response.output_item.done', output_index: slot.outIdx, item: fcItem,
        })}\n\n`)
        outputByIdx.set(slot.outIdx, fcItem)
      }
      const output = [...outputByIdx.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
      const cacheRead = this.usage.cacheReadTokens || 0
      const totalIn = this.usage.inputTokens + cacheRead
      const usage = { input_tokens: totalIn, output_tokens: this.usage.outputTokens, total_tokens: totalIn + this.usage.outputTokens }
      if (cacheRead > 0) usage.input_tokens_details = { cached_tokens: cacheRead }
      out.push(`event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: { id: this.msgId, object: 'response', status: 'completed', model: this.model, output_text: this.accumulatedText, output, usage },
      })}\n\n`)
      return
    }
    if (this.inboundProto === 'google-generative-ai') {
      const parts = []
      for (const blk of this.downToolBlocks.values()) {
        let args = {}
        try { args = JSON.parse(blk.args || '{}') } catch {}
        parts.push({ functionCall: { name: blk.name, args } })
      }
      const cacheRead = this.usage.cacheReadTokens || 0
      const totalIn = this.usage.inputTokens + cacheRead
      const usageMetadata = { promptTokenCount: totalIn, candidatesTokenCount: this.usage.outputTokens, totalTokenCount: totalIn + this.usage.outputTokens }
      if (cacheRead > 0) usageMetadata.cachedContentTokenCount = cacheRead
      const finishReason = this.stopReason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP'
      const candidate = parts.length
        ? { index: 0, content: { role: 'model', parts }, finishReason }
        : (!this.geminiEmittedPart
          ? { index: 0, content: { role: 'model', parts: [{ text: '' }] }, finishReason }
          : { index: 0, finishReason })
      out.push(`data: ${JSON.stringify({ candidates: [candidate], usageMetadata })}\n\n`)
      return
    }
    const finishReason = this.stopReason === 'tool_use' ? 'tool_calls' : (this.stopReason === 'max_tokens' ? 'length' : 'stop')
    const cacheRead = this.usage.cacheReadTokens || 0
    const totalIn = this.usage.inputTokens + cacheRead
    const usage = { prompt_tokens: totalIn, completion_tokens: this.usage.outputTokens, total_tokens: totalIn + this.usage.outputTokens }
    if (cacheRead > 0) usage.prompt_tokens_details = { cached_tokens: cacheRead }
    out.push(`data: ${JSON.stringify({
      id: this.msgId, object: 'chat.completion.chunk', created: this.created, model: this.model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage,
    })}\n\n`)
    out.push('data: [DONE]\n\n')
  }
}

/** 向后兼容别名：OpenAI Chat SSE -> Anthropic Messages SSE 实时流翻译器 */
export class OpenAiToAnthropicSseTranslator {
  constructor(model) {
    this._inner = new CrossProtocolSseTranslator('openai-completions', 'anthropic-messages', model)
    this.usage = this._inner.usage
  }

  push(chunkText) {
    return this._inner.push(chunkText)
  }

  finish() {
    return this._inner.finish()
  }
}
