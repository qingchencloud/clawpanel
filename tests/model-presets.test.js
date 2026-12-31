import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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

// ===== Provider Presets =====

test('服务商预设不再包含晴辰云和词元推广', () => {
  assert.equal(PROVIDER_PRESETS.some(item => ['qtcool', 'ciyapi'].includes(item.key)), false)
  assert.equal('QTCOOL' in presets, false)
  assert.equal('CIYAPI' in presets, false)
})

test('官方和本地普通服务商预设保持可选', () => {
  for (const key of ['openai', 'anthropic', 'deepseek', 'google', 'ollama']) {
    assert.ok(PROVIDER_PRESETS.some(item => item.key === key), `${key} 普通预设丢失`)
  }
})

test('读取普通模型预设不会自动发请求，旧快捷请求接口已移除', () => {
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

test('PROVIDER_PRESETS contains MiniMax entry', () => {
  const minimax = PROVIDER_PRESETS.find(p => p.key === 'minimax')
  assert.ok(minimax, 'MiniMax provider preset should exist')
  assert.equal(minimax.label, 'MiniMax')
  assert.equal(minimax.api, 'openai-completions')
})

test('MiniMax provider preset uses correct API base URL', () => {
  const minimax = PROVIDER_PRESETS.find(p => p.key === 'minimax')
  assert.equal(minimax.baseUrl, 'https://api.minimax.io/v1')
})

test('MiniMax provider preset has site and description', () => {
  const minimax = PROVIDER_PRESETS.find(p => p.key === 'minimax')
  assert.ok(minimax.site, 'MiniMax should have a site URL')
  assert.ok(minimax.desc, 'MiniMax should have a description')
})

test('Requesty 预设使用 OpenAI 兼容接口与官方 Key 页面', () => {
  const requesty = PROVIDER_PRESETS.find(p => p.key === 'requesty')
  assert.ok(requesty, 'Requesty provider preset should exist')
  assert.equal(requesty.label, 'Requesty')
  assert.equal(requesty.baseUrl, 'https://router.requesty.ai/v1')
  assert.equal(requesty.api, 'openai-completions')
  assert.equal(requesty.site, 'https://app.requesty.ai/api-keys')
  assert.ok(requesty.desc, 'Requesty should have a description')
})

test('Requesty 预设不带静态模型，也不进入赞助或免费推荐位', () => {
  const requesty = PROVIDER_PRESETS.find(p => p.key === 'requesty')
  assert.equal(MODEL_PRESETS.requesty, undefined)
  assert.equal(requesty.badge, undefined)
  assert.equal(requesty.sponsored, undefined)
  assert.equal(requesty.hidden, undefined)
})

test('AI API (aiapi.network) 预设使用 OpenAI 兼容接口与 Key 页面', () => {
  const aiapi = PROVIDER_PRESETS.find(p => p.key === 'aiapi-network')
  assert.ok(aiapi, 'AI API provider preset should exist')
  assert.equal(aiapi.label, 'AI API (aiapi.network)')
  assert.equal(aiapi.baseUrl, 'https://api.aiapi.network/v1')
  assert.equal(aiapi.api, 'openai-completions')
  assert.equal(aiapi.site, 'https://aiapi.network/keys')
  assert.ok(aiapi.desc, 'AI API should have a description')
})

test('AI API (aiapi.network) 预设不带静态模型，也不进入赞助或免费推荐位', () => {
  const aiapi = PROVIDER_PRESETS.find(p => p.key === 'aiapi-network')
  assert.equal(MODEL_PRESETS['aiapi-network'], undefined)
  assert.equal(aiapi.badge, undefined)
  assert.equal(aiapi.hidden, undefined)
})

test('all provider presets have required fields', () => {
  for (const p of PROVIDER_PRESETS) {
    assert.ok(p.key, `preset missing key`)
    assert.ok(p.label, `preset ${p.key} missing label`)
    assert.ok(p.baseUrl, `preset ${p.key} missing baseUrl`)
    assert.ok(p.api, `preset ${p.key} missing api type`)
    const valid = API_TYPES.map(t => t.value)
    assert.ok(valid.includes(p.api), `preset ${p.key} has invalid api type: ${p.api}`)
  }
})

test('no duplicate provider preset keys', () => {
  const keys = PROVIDER_PRESETS.map(p => p.key)
  const unique = new Set(keys)
  assert.equal(keys.length, unique.size, 'provider preset keys must be unique')
})

// ===== Model Presets =====

test('MODEL_PRESETS contains MiniMax models', () => {
  assert.ok(MODEL_PRESETS.minimax, 'MODEL_PRESETS should have a minimax key')
  assert.ok(Array.isArray(MODEL_PRESETS.minimax), 'minimax presets should be an array')
  assert.ok(MODEL_PRESETS.minimax.length >= 2, 'should have at least 2 MiniMax models')
})

test('MiniMax model presets include M3 and M2.7 variants', () => {
  const ids = MODEL_PRESETS.minimax.map(m => m.id)
  assert.ok(ids.includes('MiniMax-M3'), 'should include MiniMax-M3')
  assert.ok(ids.includes('MiniMax-M2.7'), 'should include MiniMax-M2.7')
  assert.ok(ids.includes('MiniMax-M2.7-highspeed'), 'should include MiniMax-M2.7-highspeed')
})

test('MiniMax M3 is listed as the new default (first entry)', () => {
  assert.equal(MODEL_PRESETS.minimax[0].id, 'MiniMax-M3', 'MiniMax-M3 should be the first model')
})

test('MiniMax model presets have required fields', () => {
  for (const m of MODEL_PRESETS.minimax) {
    assert.ok(m.id, `model missing id`)
    assert.ok(m.name, `model ${m.id} missing name`)
    assert.ok(typeof m.contextWindow === 'number' && m.contextWindow > 0,
      `model ${m.id} should have a positive contextWindow`)
  }
})

test('MiniMax-M4 is available with its one-million-token context', () => {
  const m4 = MODEL_PRESETS.minimax.find(model => model.id === 'MiniMax-M4')
  assert.equal(m4?.contextWindow, 1000000)
})

test('MiniMax M2.7 models have 1M context window', () => {
  const m27 = MODEL_PRESETS.minimax.find(m => m.id === 'MiniMax-M2.7')
  assert.equal(m27.contextWindow, 1000000)
  const m27hs = MODEL_PRESETS.minimax.find(m => m.id === 'MiniMax-M2.7-highspeed')
  assert.equal(m27hs.contextWindow, 1000000)
})

test('MiniMax M3 has 524K context window', () => {
  const m3 = MODEL_PRESETS.minimax.find(m => m.id === 'MiniMax-M3')
  assert.ok(m3, 'should include MiniMax-M3')
  assert.equal(m3.contextWindow, 524288)
})

test('all model preset groups have valid structure', () => {
  for (const [group, models] of Object.entries(MODEL_PRESETS)) {
    assert.ok(Array.isArray(models), `${group} should be an array`)
    for (const m of models) {
      assert.ok(m.id, `model in ${group} missing id`)
      assert.ok(m.name, `model ${m.id} in ${group} missing name`)
    }
  }
})

// ===== Integration: Provider ↔ Model Presets alignment =====

test('each MODEL_PRESETS group has a matching PROVIDER_PRESETS entry', () => {
  const providerKeys = new Set(PROVIDER_PRESETS.map(p => p.key))
  for (const group of Object.keys(MODEL_PRESETS)) {
    assert.ok(providerKeys.has(group),
      `MODEL_PRESETS group "${group}" has no matching PROVIDER_PRESETS entry`)
  }
})

test('从其他服务商改为 AI API (aiapi.network) 时必须填写新 Key', () => {
  const { isAiapiNetworkUrl, needsNewAiapiNetworkKey } = presets
  const aiapi = PROVIDER_PRESETS.find(p => p.key === 'aiapi-network').baseUrl
  assert.equal(isAiapiNetworkUrl(aiapi), true)
  assert.equal(isAiapiNetworkUrl('https://api.aiapi.network.example.com/v1'), false)

  const openai = { baseUrl: 'https://api.openai.com/v1', apiKeySaved: true }
  assert.equal(needsNewAiapiNetworkKey({ baseUrl: aiapi, typedKey: '' }, openai), true)
  assert.equal(needsNewAiapiNetworkKey({ baseUrl: aiapi, typedKey: 'new-key' }, openai), false)
  assert.equal(needsNewAiapiNetworkKey({ baseUrl: aiapi, typedKey: '' }, { baseUrl: aiapi, apiKeySaved: true }), false)
  assert.equal(needsNewAiapiNetworkKey({ baseUrl: 'https://api.deepseek.com', typedKey: '' }, openai), false)

  const channels = readFileSync(new URL('../src/pages/model-channels.js', import.meta.url), 'utf8')
  assert.match(channels, /if \(needsNewAiapiNetworkKey\([^\n]+return \}\n  const channel = \{/)
  assert.match(channels, /draft\.apiKeySaved && !needsNewAiapiNetworkKey\(/)
  assert.match(channels, /!isAiapiNetworkUrl\(baseUrlInput\?\.value\)\) keyInput\.value = ''/)
  const assistant = readFileSync(new URL('../src/pages/assistant.js', import.meta.url), 'utf8')
  assert.match(assistant, /!isAiapiNetworkUrl\(baseUrlInput\.value\)\) apiKeyInput\.value = ''\n      baseUrlInput\.value = btn\.dataset\.url/)
})
