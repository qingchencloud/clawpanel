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

test('bf16.ai 预设使用 OpenAI 兼容接口、官方 Key 页面与中性技术文案', () => {
  const bf16 = PROVIDER_PRESETS.find(p => p.key === 'bf16')
  assert.ok(bf16, 'bf16.ai provider preset should exist')
  assert.equal(bf16.label, 'bf16.ai')
  assert.equal(bf16.baseUrl, 'https://api.bf16.ai/v1')
  assert.equal(bf16.api, 'openai-completions')
  assert.equal(bf16.site, 'https://bf16.ai/dashboard/keys')
  assert.ok(bf16.desc, 'bf16.ai should have a description')

  const baseUrl = new URL(bf16.baseUrl)
  assert.equal(baseUrl.protocol, 'https:')
  assert.equal(baseUrl.hostname, 'api.bf16.ai')
  assert.equal(baseUrl.pathname, '/v1')
  assert.equal(baseUrl.search, '')

  const siteUrl = new URL(bf16.site)
  assert.equal(siteUrl.protocol, 'https:')
  assert.equal(siteUrl.hostname, 'bf16.ai')
  assert.equal(siteUrl.search, '', 'site URL 不得携带 UTM 或跟踪参数')

  // 文案保持中性，且不夸大未实现的图片/视频/语音生成能力
  assert.doesNotMatch(bf16.desc, /最佳|官方推荐|独家|免费|折扣|utm_|图片生成|视频生成|语音生成/i)
})

test('bf16.ai 预设不占默认推荐位、助手常用列表或赞助标记', () => {
  const bf16 = PROVIDER_PRESETS.find(p => p.key === 'bf16')
  assert.equal(bf16.badge, undefined)
  assert.equal(bf16.sponsored, undefined)
  assert.equal(bf16.hidden, undefined)

  const keys = PROVIDER_PRESETS.map(p => p.key)
  assert.equal(keys[0], 'shengsuanyun')
  assert.equal(keys.indexOf('bf16'), keys.indexOf('requesty') + 1)

  const assistantSource = readFileSync(new URL('../src/pages/assistant.js', import.meta.url), 'utf8')
  const topMatch = assistantSource.match(/const TOP_PRESETS = \[([^\]]*)\]/)
  assert.ok(topMatch, 'assistant.js 应定义 TOP_PRESETS')
  assert.doesNotMatch(topMatch[1], /'bf16'|"bf16"/)
})

test('bf16.ai 静态模型预设有效且不与其他服务商或 Hermes 模型名冲突', () => {
  const models = MODEL_PRESETS.bf16
  assert.ok(Array.isArray(models) && models.length >= 6, 'bf16 应包含已核验的静态模型预设')
  assert.equal(models[0].id, 'deepseek/deepseek-v4.1-flash-uncensored')

  const expectedIds = [
    'deepseek/deepseek-v4.1-flash-uncensored',
    'deepseek/deepseek-v4.1-flash-uncensored-fast',
    'qwen/qwen4-35b-a3b-uncensored',
    'zai-org/glm-5.3-flash-uncensored',
    'zai-org/glm-5.3-uncensored',
    'moonshotai/kimi-k3.1-pro-uncensored',
    'bf16/auto',
  ]
  assert.deepEqual(models.map(m => m.id), expectedIds)

  for (const m of models) {
    assert.match(m.id, /^[a-z0-9-]+\/[a-z0-9.:-]+$/, `${m.id} 应使用 厂商/模型 格式`)
    assert.ok(m.name, `${m.id} 缺少显示名`)
    assert.equal(m.contextWindow, 1048576, `${m.id} 上下文长度应为 1048576`)
    assert.equal(m.reasoning, true, `${m.id} 应标记支持推理`)
  }

  // 检查与其他 OpenClaw 预设组无重名，避免破坏模型反查
  const otherPresetIds = new Map()
  for (const [group, list] of Object.entries(MODEL_PRESETS)) {
    if (group === 'bf16') continue
    for (const m of list) otherPresetIds.set(m.id, group)
  }
  for (const m of models) {
    assert.equal(otherPresetIds.has(m.id), false, `${m.id} 与 ${otherPresetIds.get(m.id)} 静态模型冲突`)
  }

  // 检查与 Hermes Rust 静态模型目录无重名，避免影响 find_provider_by_model
  const hermesRust = readFileSync(new URL('../src-tauri/src/commands/hermes_providers.rs', import.meta.url), 'utf8')
  for (const m of models) {
    assert.equal(hermesRust.includes(`"${m.id}"`), false, `${m.id} 与 Hermes 静态模型目录冲突`)
  }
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
