/**
 * 第三方接口智能粘贴解析器（零依赖）
 *
 * 支持用户从任意中转站或文档直接复制粘贴：
 * 1. `ccswitch://v1/import?...` 或 `clawpanel://v1/import?...` 深链接；
 * 2. `.env` / Shell `export` 片段（ANTHROPIC_BASE_URL / OPENAI_BASE_URL / GEMINI_API_KEY 等）；
 * 3. JSON 配置片段（{ baseUrl / base_url / endpoint, apiKey / api_key / token, model, protocol }）；
 * 4. 自由文本中的 https:// URL 与 sk-... / key 自动提取并推断协议类型。
 */

import { getLang } from './i18n.js'

function stripQuotes(v) {
  return String(v || '').trim().replace(/^['"`]|['"`]$/g, '').trim()
}

function inferProtocolFromHints(url, keyHint = '', rawText = '') {
  const u = String(url || '').toLowerCase()
  const k = String(keyHint || '').toLowerCase()
  const t = String(rawText || '').toLowerCase()
  if (u.includes('anthropic') || k.includes('anthropic') || t.includes('anthropic_base_url') || t.includes('anthropic_auth_token')) {
    return 'anthropic-messages'
  }
  if (u.includes('generativelanguage') || u.includes('v1beta') || k.includes('gemini') || t.includes('gemini_api_key')) {
    return 'google-generative-ai'
  }
  if (u.includes('/responses') || t.includes('wire_api') || t.includes('codex')) {
    return 'openai-responses'
  }
  return 'openai-completions'
}

function inferNameFromUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^api\./i, '').replace(/^www\./i, '')
    if (!host) return ''
    if (host === '127.0.0.1' || host === 'localhost') {
      return String(getLang() || '').startsWith('zh') ? '本地推理服务' : 'Local Inference'
    }
    const parts = host.split('.')
    const label = parts.length >= 2 ? parts[parts.length - 2] : parts[0]
    return label ? `${label.charAt(0).toUpperCase()}${label.slice(1)} API` : host
  } catch {
    return ''
  }
}

export function parseSmartProviderPaste(rawInput) {
  const text = String(rawInput || '').trim()
  if (!text) return null

  // 1. 深链接 ccswitch:// 或 clawpanel://
  const dlMatch = text.match(/\b(?:ccswitch|clawpanel):\/\/[^\s"'<>]+/i)
  if (dlMatch) {
    try {
      const u = new URL(dlMatch[0])
      const sp = u.searchParams
      const baseUrl = stripQuotes(sp.get('endpoint') || sp.get('baseUrl') || sp.get('base_url') || sp.get('url') || '')
      const apiKey = stripQuotes(sp.get('apiKey') || sp.get('api_key') || sp.get('key') || '')
      const model = stripQuotes(sp.get('model') || sp.get('defaultModel') || '')
      const name = stripQuotes(sp.get('name') || '') || inferNameFromUrl(baseUrl)
      const protoRaw = stripQuotes(sp.get('protocol') || sp.get('apiType') || '')
      const protocol = protoRaw || inferProtocolFromHints(baseUrl, '', dlMatch[0])
      if (baseUrl || apiKey) {
        return { source: 'deeplink', name, baseUrl, apiKey, model, protocol }
      }
    } catch {
      // 回落到通用解析
    }
  }

  // 2. JSON 片段
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const doc = JSON.parse(text)
      const envObj = doc.env && typeof doc.env === 'object' ? doc.env : doc
      const baseUrl = stripQuotes(
        envObj.baseUrl || envObj.base_url || envObj.endpoint || envObj.url
        || envObj.ANTHROPIC_BASE_URL || envObj.OPENAI_BASE_URL || envObj.GOOGLE_GEMINI_BASE_URL || ''
      )
      const apiKey = stripQuotes(
        envObj.apiKey || envObj.api_key || envObj.token
        || envObj.ANTHROPIC_AUTH_TOKEN || envObj.ANTHROPIC_API_KEY
        || envObj.OPENAI_API_KEY || envObj.GEMINI_API_KEY || ''
      )
      const model = stripQuotes(
        envObj.model || envObj.defaultModel || envObj.ANTHROPIC_MODEL || envObj.OPENAI_MODEL || ''
      )
      const name = stripQuotes(doc.name || '') || inferNameFromUrl(baseUrl)
      const protocol = stripQuotes(doc.protocol || doc.apiType || '') || inferProtocolFromHints(baseUrl, '', text)
      if (baseUrl || apiKey) {
        return { source: 'json', name, baseUrl, apiKey, model, protocol }
      }
    } catch {
      // 非严格 JSON，回落到键值与正则解析
    }
  }

  // 3. .env / export KEY=VALUE 行解析（同时兼容单行多条 export / && / ; 以及字面量 \n）
  const normalizedLines = text
    .replace(/\\r\\n|\\n/g, '\n')
    .replace(/\s*(?:&&|;)\s*/g, '\n')
    .replace(/\s+(?=(?:export|set|\$env:)\s+[A-Za-z_])/gi, '\n')
    .split(/\r?\n/)
  const kv = new Map()
  for (const line of normalizedLines) {
    const cleaned = line.trim().replace(/^(?:export|set|\$env:)\s*/i, '')
    const m = cleaned.match(/^([A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*(.+)$/)
    if (m) {
      kv.set(m[1].toUpperCase(), stripQuotes(m[2]))
    }
  }
  let baseUrl = kv.get('ANTHROPIC_BASE_URL')
    || kv.get('OPENAI_BASE_URL')
    || kv.get('OPENAI_API_BASE')
    || kv.get('GOOGLE_GEMINI_BASE_URL')
    || kv.get('BASE_URL')
    || kv.get('BASEURL')
    || kv.get('ENDPOINT')
    || ''
  let apiKey = kv.get('ANTHROPIC_AUTH_TOKEN')
    || kv.get('ANTHROPIC_API_KEY')
    || kv.get('OPENAI_API_KEY')
    || kv.get('GEMINI_API_KEY')
    || kv.get('API_KEY')
    || kv.get('APIKEY')
    || kv.get('TOKEN')
    || ''
  let model = kv.get('ANTHROPIC_MODEL')
    || kv.get('OPENAI_MODEL')
    || kv.get('GEMINI_MODEL')
    || kv.get('MODEL')
    || kv.get('DEFAULT_MODEL')
    || ''

  // 4. 自由文本提取 URL 和常见 Key 格式
  if (!baseUrl) {
    const urlMatch = text.match(/https?:\/\/[^\s"'<>|]+/i)
    if (urlMatch) baseUrl = urlMatch[0].replace(/[),.;]+$/, '')
  }
  if (!apiKey) {
    const keyMatch = text.match(/\b(?:sk-[A-Za-z0-9_\-.]{10,}|AIza[0-9A-Za-z_\-]{20,}|gsk_[A-Za-z0-9_\-]{12,}|xai-[A-Za-z0-9_\-]{12,})\b/)
    if (keyMatch) apiKey = keyMatch[0]
  }

  if (!baseUrl && !apiKey) return null
  const protocol = inferProtocolFromHints(baseUrl, Array.from(kv.keys()).join(' '), text)
  const name = kv.get('NAME') || inferNameFromUrl(baseUrl)
  return {
    source: kv.size ? 'env' : 'text',
    name,
    baseUrl,
    apiKey,
    model,
    protocol,
  }
}
