/**
 * 四协议双向转换器（Canonical IR WireCodec，Node Web 端）
 *
 * 支持协议：
 * - `anthropic-messages`    (POST /v1/messages)
 * - `openai-completions`    (POST /v1/chat/completions)
 * - `openai-responses`      (POST /v1/responses)
 * - `google-generative-ai`  (POST /v1beta/models/<model>:generateContent / :streamGenerateContent)
 *
 * 与 Rust 端 `wire_codec.rs` 遵循同一份 Canonical IR 规范并通过共享黄金用例验证。
 */
import crypto from 'node:crypto'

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

export function decodeRequestToIr(protocol, body, { modelFromPath = '', streamFromPath = false } = {}) {
  const b = body && typeof body === 'object' ? body : {}
  if (protocol === 'anthropic-messages') {
    const system = extractTextFromAnthropicContent(b.system)
    const messages = []
    for (const msg of Array.isArray(b.messages) ? b.messages : []) {
      const role = msg.role === 'assistant' ? 'assistant' : 'user'
      if (typeof msg.content === 'string') {
        messages.push({ role, parts: [{ type: 'text', text: msg.content }] })
        continue
      }
      const parts = []
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type === 'text') {
          parts.push({ type: 'text', text: String(block.text || '') })
        } else if (block?.type === 'tool_use') {
          parts.push({
            type: 'tool_use',
            id: String(block.id || `call_${crypto.randomBytes(4).toString('hex')}`),
            name: String(block.name || ''),
            input: block.input && typeof block.input === 'object' ? block.input : {},
          })
        } else if (block?.type === 'tool_result') {
          const text = typeof block.content === 'string'
            ? block.content
            : extractTextFromAnthropicContent(block.content)
          parts.push({
            type: 'tool_result',
            toolUseId: String(block.tool_use_id || ''),
            content: text,
          })
        }
      }
      messages.push({ role, parts })
    }
    const tools = (Array.isArray(b.tools) ? b.tools : []).map(t => ({
      name: String(t.name || ''),
      description: String(t.description || ''),
      inputSchema: t.input_schema || { type: 'object', properties: {} },
    })).filter(t => t.name)
    return {
      model: String(b.model || ''),
      system,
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
        if (item?.type === 'function_call') {
          let input = {}
          try { input = JSON.parse(item.arguments || '{}') } catch {}
          messages.push({
            role: 'assistant',
            parts: [{ type: 'tool_use', id: String(item.call_id || item.id || ''), name: String(item.name || ''), input }],
          })
        } else if (item?.type === 'function_call_output') {
          messages.push({
            role: 'user',
            parts: [{ type: 'tool_result', toolUseId: String(item.call_id || ''), content: String(item.output || '') }],
          })
        } else if (item?.role === 'system' || item?.role === 'developer') {
          const txt = typeof item.content === 'string'
            ? item.content
            : (Array.isArray(item.content) ? item.content.map(c => c.text || '').join('') : '')
          if (txt) systemParts.push(txt)
        } else {
          const role = item?.role === 'assistant' ? 'assistant' : 'user'
          const txt = typeof item?.content === 'string'
            ? item.content
            : (Array.isArray(item?.content) ? item.content.map(c => c.text || '').join('') : '')
          messages.push({ role, parts: [{ type: 'text', text: txt }] })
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
    const sysParts = b.systemInstruction?.parts || b.system_instruction?.parts || []
    const system = Array.isArray(sysParts) ? sysParts.map(p => p.text || '').join('') : ''
    const messages = []
    for (const c of Array.isArray(b.contents) ? b.contents : []) {
      const role = c.role === 'model' ? 'assistant' : 'user'
      const parts = []
      for (const p of Array.isArray(c.parts) ? c.parts : []) {
        if (typeof p.text === 'string') parts.push({ type: 'text', text: p.text })
        else if (p.functionCall) {
          parts.push({
            type: 'tool_use',
            id: `call_${p.functionCall.name || 'fn'}`,
            name: String(p.functionCall.name || ''),
            input: p.functionCall.args || {},
          })
        } else if (p.functionResponse) {
          parts.push({
            type: 'tool_result',
            toolUseId: `call_${p.functionResponse.name || 'fn'}`,
            name: String(p.functionResponse.name || ''),
            content: typeof p.functionResponse.response === 'string'
              ? p.functionResponse.response
              : JSON.stringify(p.functionResponse.response || {}),
          })
        }
      }
      messages.push({ role, parts })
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
      system,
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
      const txt = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content) ? msg.content.filter(c => c.type === 'text').map(c => c.text || '').join('') : '')
      if (txt) systemParts.push(txt)
      continue
    }
    if (msg.role === 'tool') {
      messages.push({
        role: 'user',
        parts: [{
          type: 'tool_result',
          toolUseId: String(msg.tool_call_id || ''),
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
        }],
      })
      continue
    }
    const parts = []
    if (typeof msg.content === 'string' && msg.content) {
      parts.push({ type: 'text', text: msg.content })
    } else if (Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (c?.type === 'text') parts.push({ type: 'text', text: String(c.text || '') })
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        let input = {}
        try { input = JSON.parse(tc.function?.arguments || '{}') } catch {}
        parts.push({
          type: 'tool_use',
          id: String(tc.id || ''),
          name: String(tc.function?.name || ''),
          input,
        })
      }
    }
    messages.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', parts })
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
        else if (p.type === 'tool_use') blocks.push({ type: 'tool_use', id: p.id, name: p.name, input: p.input || {} })
        else if (p.type === 'tool_result') blocks.push({ type: 'tool_result', tool_use_id: p.toolUseId, content: p.content })
      }
      if (blocks.length) messages.push({ role: msg.role, content: blocks })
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
      for (const p of msg.parts) {
        if (p.type === 'text') {
          input.push({ role: msg.role, content: p.text })
        } else if (p.type === 'tool_use') {
          input.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            arguments: JSON.stringify(p.input || {}),
          })
        } else if (p.type === 'tool_result') {
          input.push({
            type: 'function_call_output',
            call_id: p.toolUseId,
            output: p.content,
          })
        }
      }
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
    const contents = []
    for (const msg of ir.messages) {
      const parts = []
      for (const p of msg.parts) {
        if (p.type === 'text') parts.push({ text: p.text })
        else if (p.type === 'tool_use') parts.push({ functionCall: { name: p.name, args: p.input || {} } })
        else if (p.type === 'tool_result') {
          parts.push({ functionResponse: { name: p.name || p.toolUseId, response: { content: p.content } } })
        }
      }
      if (parts.length) contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts })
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
      for (const tr of toolResults) {
        messages.push({ role: 'tool', tool_call_id: tr.toolUseId, content: tr.content })
      }
      if (textParts.length) messages.push({ role: 'user', content: textParts.join('') })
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
      },
    }
  }

  if (protocol === 'openai-responses') {
    const text = []
    const toolCalls = []
    if (typeof b.output_text === 'string' && b.output_text) text.push(b.output_text)
    for (const item of Array.isArray(b.output) ? b.output : []) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === 'output_text' || c?.type === 'text') text.push(c.text || '')
        }
      } else if (item?.type === 'function_call') {
        toolCalls.push({
          id: String(item.call_id || item.id || ''),
          name: String(item.name || ''),
          arguments: String(item.arguments || '{}'),
        })
      }
    }
    return {
      id: String(b.id || `resp_${crypto.randomBytes(6).toString('hex')}`),
      model: String(b.model || ''),
      text: text.join(''),
      reasoning: '',
      toolCalls,
      stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
      usage: {
        inputTokens: Number(b.usage?.input_tokens || 0),
        outputTokens: Number(b.usage?.output_tokens || 0),
      },
    }
  }

  if (protocol === 'google-generative-ai') {
    const cand = b.candidates?.[0] || {}
    const parts = cand.content?.parts || []
    const text = []
    const toolCalls = []
    for (const p of parts) {
      if (typeof p.text === 'string') text.push(p.text)
      else if (p.functionCall) {
        toolCalls.push({
          id: `call_${crypto.randomBytes(4).toString('hex')}`,
          name: String(p.functionCall.name || ''),
          arguments: JSON.stringify(p.functionCall.args || {}),
        })
      }
    }
    return {
      id: `gem_${crypto.randomBytes(6).toString('hex')}`,
      model: String(b.modelVersion || ''),
      text: text.join(''),
      reasoning: '',
      toolCalls,
      stopReason: toolCalls.length ? 'tool_use' : (cand.finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn'),
      usage: {
        inputTokens: Number(b.usageMetadata?.promptTokenCount || 0),
        outputTokens: Number(b.usageMetadata?.candidatesTokenCount || 0),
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
  return {
    id: String(b.id || `chatcmpl_${crypto.randomBytes(6).toString('hex')}`),
    model: String(b.model || ''),
    text: typeof msg.content === 'string' ? msg.content : '',
    reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '',
    toolCalls,
    stopReason: reason,
    usage: {
      inputTokens: Number(b.usage?.prompt_tokens || 0),
      outputTokens: Number(b.usage?.completion_tokens || 0),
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
    return {
      id: ir.id,
      type: 'message',
      role: 'assistant',
      model: ir.model,
      content,
      stop_reason: ir.stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: ir.usage.inputTokens,
        output_tokens: ir.usage.outputTokens,
      },
    }
  }

  if (clientProtocol === 'openai-responses') {
    const output = []
    if (ir.text) {
      output.push({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: ir.text }],
      })
    }
    for (const tc of ir.toolCalls) {
      output.push({
        type: 'function_call',
        call_id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      })
    }
    return {
      id: ir.id,
      object: 'response',
      status: 'completed',
      model: ir.model,
      output_text: ir.text,
      output,
      usage: {
        input_tokens: ir.usage.inputTokens,
        output_tokens: ir.usage.outputTokens,
        total_tokens: ir.usage.inputTokens + ir.usage.outputTokens,
      },
    }
  }

  if (clientProtocol === 'google-generative-ai') {
    const parts = []
    if (ir.text) parts.push({ text: ir.text })
    for (const tc of ir.toolCalls) {
      let args = {}
      try { args = JSON.parse(tc.arguments || '{}') } catch {}
      parts.push({ functionCall: { name: tc.name, args } })
    }
    return {
      candidates: [{
        index: 0,
        content: { role: 'model', parts },
        finishReason: ir.stopReason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: ir.usage.inputTokens,
        candidatesTokenCount: ir.usage.outputTokens,
        totalTokenCount: ir.usage.inputTokens + ir.usage.outputTokens,
      },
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
    usage: {
      prompt_tokens: ir.usage.inputTokens,
      completion_tokens: ir.usage.outputTokens,
      total_tokens: ir.usage.inputTokens + ir.usage.outputTokens,
    },
  }
}

// === 5. 跨协议 SSE 流翻译器（将 Canonical Response 投影为下游标准 SSE 帧，或实时转译流事件） ===

export function encodeIrToSseFrames(clientProtocol, ir) {
  if (clientProtocol === 'anthropic-messages') {
    const frames = []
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
        usage: { input_tokens: ir.usage.inputTokens, output_tokens: 0 },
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
    frames.push(`event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: ir.stopReason, stop_sequence: null },
      usage: { output_tokens: ir.usage.outputTokens },
    })}\n\n`)
    frames.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    return frames
  }

  if (clientProtocol === 'openai-responses') {
    const respObj = encodeIrToResponse('openai-responses', ir)
    const frames = []
    if (ir.text) {
      frames.push(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: ir.text })}\n\n`)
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
  return [
    `data: ${JSON.stringify({ id: ir.id, object: 'chat.completion.chunk', created, model: ir.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: ir.id, object: 'chat.completion.chunk', created, model: ir.model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: ir.usage.inputTokens, completion_tokens: ir.usage.outputTokens, total_tokens: ir.usage.inputTokens + ir.usage.outputTokens } })}\n\n`,
    'data: [DONE]\n\n',
  ]
}

/** 从 SSE 原始分片文本中被动嗅探 usage 字段（用于同协议直通零开销记账） */
export function sniffUsageFromSseChunk(protocol, chunkText, acc = { inputTokens: 0, outputTokens: 0 }) {
  for (const line of chunkText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const obj = JSON.parse(payload)
      if (protocol === 'anthropic-messages') {
        if (obj.message?.usage?.input_tokens) acc.inputTokens = Math.max(acc.inputTokens, obj.message.usage.input_tokens)
        if (obj.usage?.output_tokens) acc.outputTokens = Math.max(acc.outputTokens, obj.usage.output_tokens)
      } else if (protocol === 'google-generative-ai') {
        if (obj.usageMetadata?.promptTokenCount) acc.inputTokens = Math.max(acc.inputTokens, obj.usageMetadata.promptTokenCount)
        if (obj.usageMetadata?.candidatesTokenCount) acc.outputTokens = Math.max(acc.outputTokens, obj.usageMetadata.candidatesTokenCount)
      } else {
        const u = obj.usage || obj.response?.usage
        if (u) {
          if (u.prompt_tokens || u.input_tokens) acc.inputTokens = Math.max(acc.inputTokens, u.prompt_tokens || u.input_tokens)
          if (u.completion_tokens || u.output_tokens) acc.outputTokens = Math.max(acc.outputTokens, u.completion_tokens || u.output_tokens)
        }
      }
    } catch {}
  }
  return acc
}

/** 将实时上游 OpenAI Chat SSE 帧逐帧翻译为 Anthropic SSE 帧（用于 Claude Code 跨协议低延迟流式输出） */
export class OpenAiToAnthropicSseTranslator {
  constructor(model) {
    this.model = model
    this.started = false
    this.textBlockOpen = false
    this.textBlockIndex = -1
    this.nextBlockIndex = 0
    this.toolBlocks = new Map() // openai tool index -> { blockIndex, id, name }
    this.stopReason = 'end_turn'
    this.usage = { inputTokens: 0, outputTokens: 0 }
    this.buffer = ''
    this.msgId = `msg_${crypto.randomBytes(6).toString('hex')}`
  }

  push(chunkText) {
    this.buffer += chunkText
    const lines = this.buffer.split(/\r?\n/)
    this.buffer = lines.pop() || ''
    const out = []
    for (const raw of lines) {
      const line = raw.trim()
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let obj
      try { obj = JSON.parse(data) } catch { continue }
      if (obj.usage) {
        if (obj.usage.prompt_tokens) this.usage.inputTokens = obj.usage.prompt_tokens
        if (obj.usage.completion_tokens) this.usage.outputTokens = obj.usage.completion_tokens
      }
      if (!this.started) {
        this.started = true
        out.push(`event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: this.msgId,
            type: 'message',
            role: 'assistant',
            model: this.model || obj.model || '',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: this.usage.inputTokens, output_tokens: 0 },
          },
        })}\n\n`)
      }
      const choice = obj.choices?.[0]
      if (!choice) continue
      const delta = choice.delta || {}
      if (typeof delta.content === 'string' && delta.content) {
        if (!this.textBlockOpen) {
          this.textBlockOpen = true
          this.textBlockIndex = this.nextBlockIndex++
          out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: this.textBlockIndex, content_block: { type: 'text', text: '' } })}\n\n`)
        }
        out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: this.textBlockIndex, delta: { type: 'text_delta', text: delta.content } })}\n\n`)
      }
      if (Array.isArray(delta.tool_calls)) {
        if (this.textBlockOpen) {
          out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: this.textBlockIndex })}\n\n`)
          this.textBlockOpen = false
        }
        for (const tc of delta.tool_calls) {
          const idx = Number.isInteger(tc.index) ? tc.index : 0
          let slot = this.toolBlocks.get(idx)
          if (!slot) {
            slot = {
              blockIndex: this.nextBlockIndex++,
              id: tc.id || `toolu_${crypto.randomBytes(4).toString('hex')}`,
              name: tc.function?.name || '',
            }
            this.toolBlocks.set(idx, slot)
            out.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: slot.blockIndex, content_block: { type: 'tool_use', id: slot.id, name: slot.name, input: {} } })}\n\n`)
          }
          if (tc.function?.arguments) {
            out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: slot.blockIndex, delta: { type: 'input_json_delta', partial_json: tc.function.arguments } })}\n\n`)
          }
        }
      }
      if (choice.finish_reason) {
        this.stopReason = choice.finish_reason === 'tool_calls'
          ? 'tool_use'
          : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn')
      }
    }
    return out
  }

  finish() {
    const out = []
    if (!this.started) {
      this.started = true
      out.push(`event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { id: this.msgId, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: this.usage.inputTokens, output_tokens: 0 } },
      })}\n\n`)
    }
    if (this.textBlockOpen) {
      out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: this.textBlockIndex })}\n\n`)
      this.textBlockOpen = false
    }
    for (const slot of this.toolBlocks.values()) {
      out.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: slot.blockIndex })}\n\n`)
    }
    out.push(`event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: this.stopReason, stop_sequence: null },
      usage: { output_tokens: this.usage.outputTokens },
    })}\n\n`)
    out.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    return out
  }
}
