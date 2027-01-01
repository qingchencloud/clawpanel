/**
 * 共享模型预设配置
 * 清理旧版第三方推广预设后，仅保留 ClawPanel 官方通道与通用协议模板，
 * 让 models.js / assistant.js / model-channels.js 保持极简、无硬编码推广外链。
 */

// API 接口类型选项（与 OpenClaw 7.1 契约对齐）
export const API_TYPES = [
  { value: 'openai-completions', label: 'OpenAI Chat Completions (最常用)' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'openai-chatgpt-responses', label: 'OpenAI ChatGPT Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
  { value: 'google-generative-ai', label: 'Google Gemini' },
  { value: 'google-vertex', label: 'Google Vertex AI' },
  { value: 'github-copilot', label: 'GitHub Copilot' },
  { value: 'bedrock-converse-stream', label: 'AWS Bedrock' },
  { value: 'ollama', label: 'Ollama 本地模型' },
  { value: 'azure-openai-responses', label: 'Azure OpenAI Responses' },
]

const API_TYPE_ALIASES = new Map([
  ['openai-codex-responses', 'openai-chatgpt-responses'],
  ['google-gemini', 'google-generative-ai'],
  ['gemini', 'google-generative-ai'],
  ['google', 'google-generative-ai'],
  ['anthropic', 'anthropic-messages'],
  ['openai', 'openai-completions'],
  ['openai-chat', 'openai-completions'],
])

export function normalizeModelApiType(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized) return 'openai-completions'
  return API_TYPE_ALIASES.get(normalized) || normalized
}

export function isSupportedModelApiType(value) {
  const normalized = normalizeModelApiType(value)
  return API_TYPES.some(item => item.value === normalized)
}

export function modelApiTypeOptions(value) {
  const normalized = normalizeModelApiType(value)
  if (isSupportedModelApiType(normalized)) return API_TYPES
  return [{ value: normalized, label: `${normalized} (OpenClaw)` }, ...API_TYPES]
}

// 仅保留 ClawPanel 官方通道与通用协议预设（移除所有第三方商业推广预设）
export const PROVIDER_PRESETS = [
  {
    key: 'clawpanel-official',
    label: 'ClawPanel 官方通道',
    baseUrl: 'https://claw.qt.cool',
    placeholderUrl: 'https://claw.qt.cool',
    api: 'openai-completions',
    site: 'https://claw.qt.cool',
    official: true,
    desc: 'ClawPanel 唯一内置官方接口（claw.qt.cool），官网账号统一额度，免配置第三方密钥。',
  },
  {
    key: 'openai-compatible',
    label: 'OpenAI 兼容',
    baseUrl: '',
    placeholderUrl: 'https://your-api.example.com/v1',
    api: 'openai-completions',
    desc: '通用 OpenAI Chat Completions 兼容接口，可自由填写真实 API 地址。',
  },
  {
    key: 'anthropic-compatible',
    label: 'Anthropic 兼容',
    baseUrl: '',
    placeholderUrl: 'https://your-anthropic.example.com',
    api: 'anthropic-messages',
    desc: '通用 Anthropic Messages 兼容接口，适用于 Claude 协议网关。',
  },
  {
    key: 'google-gemini',
    label: 'Google Gemini 兼容',
    baseUrl: '',
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta',
    api: 'google-generative-ai',
    desc: '通用 Google Gemini 协议接口，支持自定义端点或原生端点。',
  },
  {
    key: 'ollama',
    label: 'Ollama 本地',
    baseUrl: 'http://127.0.0.1:11434/v1',
    placeholderUrl: 'http://127.0.0.1:11434/v1',
    api: 'openai-completions',
    desc: '本地或局域网运行的 Ollama 模型服务，无需外部 API Key。',
  },
]

// 不再内置第三方厂商静态模型推广清单；由上游拉取或用户按需录入
export const MODEL_PRESETS = {}
