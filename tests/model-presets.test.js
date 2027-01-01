import test from 'node:test'
import assert from 'node:assert/strict'

import * as presets from '../src/lib/model-presets.js'

const { API_TYPES, PROVIDER_PRESETS, MODEL_PRESETS } = presets

test('OpenClaw 7.1 API 类型与上游契约一致', () => {
  assert.deepEqual(API_TYPES.map(item => item.value), [
    'openai-completions',
    'openai-responses',
    'openai-chatgpt-responses',
    'anthropic-messages',
    'google-generative-ai',
    'google-vertex',
    'github-copilot',
    'bedrock-converse-stream',
    'ollama',
    'azure-openai-responses',
  ])
})

test('旧 Codex Responses API 类型迁移到 7.1 正式名称', () => {
  assert.equal(typeof presets.normalizeModelApiType, 'function')
  assert.equal(presets.normalizeModelApiType('openai-codex-responses'), 'openai-chatgpt-responses')
  assert.equal(presets.normalizeModelApiType('openai-responses'), 'openai-responses')
  assert.equal(presets.normalizeModelApiType('future-adapter'), 'future-adapter')
})

test('编辑未知 OpenClaw API 类型时保留原值供用户选择', () => {
  const options = presets.modelApiTypeOptions('future-adapter')
  assert.equal(options[0].value, 'future-adapter')
  assert.equal(options.filter(item => item.value === 'future-adapter').length, 1)
  assert.ok(options.some(item => item.value === 'openai-completions'))
})

// ===== 官方与通用协议预设（移除全部第三方推广预设） =====

test('服务商预设不再包含任何第三方厂商推广与旧推广导出', () => {
  const removedVendors = [
    'qtcool', 'ciyapi', 'shengsuanyun',
    'siliconflow', 'volcengine', 'aliyun', 'zhipu', 'minimax',
    'moonshot', 'openai', 'anthropic', 'deepseek', 'google',
    'xai', 'groq', 'openrouter', 'requesty', 'nvidia',
  ]
  assert.equal(PROVIDER_PRESETS.some(item => removedVendors.includes(item.key)), false)
  assert.equal('QTCOOL' in presets, false)
  assert.equal('CIYAPI' in presets, false)
  assert.equal('SHENGSUANYUN' in presets, false)
})

test('仅保留 ClawPanel 官方通道与通用协议预设（OpenAI / Anthropic / Gemini / Ollama）', () => {
  assert.deepEqual(
    PROVIDER_PRESETS.map(p => p.key),
    ['clawpanel-official', 'openai-compatible', 'anthropic-compatible', 'google-gemini', 'ollama'],
  )
  const official = PROVIDER_PRESETS.find(p => p.key === 'clawpanel-official')
  assert.equal(official.official, true)
  assert.equal(official.baseUrl, 'https://claw.qt.cool')
})

test('读取预设不会自动发请求，旧快捷请求接口已移除', () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    throw new Error('不应发起请求')
  }
  try {
    assert.ok(PROVIDER_PRESETS.length > 0)
    assert.equal('fetchQtcoolModels' in presets, false)
    assert.equal('fetchCiyapiModels' in presets, false)
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('all provider presets have required fields and valid api types', () => {
  const valid = API_TYPES.map(t => t.value)
  for (const p of PROVIDER_PRESETS) {
    assert.ok(p.key, 'preset missing key')
    assert.ok(p.label, `preset ${p.key} missing label`)
    assert.equal(typeof p.baseUrl, 'string', `preset ${p.key} baseUrl must be string`)
    assert.ok(p.api, `preset ${p.key} missing api type`)
    assert.ok(valid.includes(p.api), `preset ${p.key} has invalid api type: ${p.api}`)
    assert.equal(p.badge, undefined)
    assert.equal(p.sponsored, undefined)
    assert.equal(p.hidden, undefined)
  }
})

test('no duplicate provider preset keys', () => {
  const keys = PROVIDER_PRESETS.map(p => p.key)
  assert.equal(keys.length, new Set(keys).size, 'provider preset keys must be unique')
})

test('MODEL_PRESETS 不再保留第三方厂商静态模型清单', () => {
  assert.deepEqual(MODEL_PRESETS, {})
})
