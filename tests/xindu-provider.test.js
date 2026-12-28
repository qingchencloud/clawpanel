import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { MODEL_PRESETS, PROVIDER_PRESETS, providerOriginChanged, providerPresetRequiresApiKey } from '../src/lib/model-presets.js'

globalThis.window = { location: { hostname: 'localhost' }, addEventListener() {} }
const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
}
const channels = await import('../src/lib/model-channels.js')
const { api } = await import('../src/lib/tauri-api.js')
const preset = PROVIDER_PRESETS.find(item => item.key === 'xindu')

// 仅在测试进程内加载页面操作和 Web 后端处理器，替换依赖 DOM 的通知。
const modelPage = new URL('../src/pages/models.js', import.meta.url).href
const channelPage = new URL('../src/pages/model-channels.js', import.meta.url).href
const backend = new URL('../scripts/dev-api.js', import.meta.url).href
const toast = new URL('../src/components/toast.js', import.meta.url).href
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (url === modelPage) result.source += '\nexport { handleBatchTest, fetchRemoteModels, testModel }'
    if (url === channelPage) result.source += '\nexport { fetchModelsIntoEditor, saveEditor }'
    if (url === backend) result.source += '\nexport { handlers }'
    if (url === toast) result.source = 'export function toast() {}'
    return result
  },
})
const models = await import(modelPage)
const editor = await import(channelPage)
const { handlers } = await import(backend)
hook.deregister()

test('Xindu 使用原生 Responses 预设，不声明静态模型或推广属性', () => {
  assert.equal(preset.label, 'Xindu')
  assert.equal(preset.baseUrl, 'https://xindu.xyz/v1')
  assert.equal(preset.api, 'openai-responses')
  assert.equal(preset.site, 'https://xindu.xyz')
  assert.equal(MODEL_PRESETS.xindu, undefined)
  assert.equal(preset.badge, undefined)
  assert.equal(preset.sponsored, undefined)
  assert.equal(preset.hidden, undefined)
})

test('渠道保留独立标识和 Responses 协议，不误同步到 Hermes Chat 环境变量', async () => {
  const channel = { presetKey: preset.key, baseUrl: preset.baseUrl, apiType: preset.api, defaultModel: 'gpt-6.3-astra' }
  assert.equal(channels.channelProviderKey(channel), 'xindu')
  assert.equal(channels.assistantSyncSupported(channel), true)
  assert.equal(channels.hermesSyncSupported(channel), false)
  assert.equal(await channels.resolveHermesTarget(channel), null)
  channels.syncChannelToAssistant(channel, 'test-key')
  assert.deepEqual(JSON.parse(storage.get(channels.ASSISTANT_STORAGE_KEY)), {
    apiType: 'openai-responses', apiKey: 'test-key', baseUrl: preset.baseUrl, model: channel.defaultModel,
  })
})

test('预设切换按来源隔离密钥，同站接口和无密钥的本地服务不受影响', () => {
  assert.equal(providerOriginChanged('https://example.org/v1', preset.baseUrl), true)
  assert.equal(providerOriginChanged('https://XINDU.xyz:443/v1/', preset.baseUrl), false)
  assert.equal(providerPresetRequiresApiKey({ baseUrl: preset.baseUrl + '/models/' }), true)
  assert.equal(providerPresetRequiresApiKey({ baseUrl: 'http://127.0.0.1:11434/v1' }), false)
})

test('模型页空白密钥拦截发现、单项和批量测试，不依赖用户填写的供应商名', async t => {
  const list = t.mock.method(api, 'listRemoteModels', async () => [])
  const probe = t.mock.method(api, 'testModel', async () => '')
  const provider = { baseUrl: preset.baseUrl, apiKey: '  ', models: ['gpt-6.3-astra'] }
  const state = { config: { models: { providers: { custom: provider } } } }
  await models.fetchRemoteModels({}, {}, state, 'custom')
  await models.testModel({}, state, 'custom', 0)
  await models.handleBatchTest({}, state, 'custom')
  assert.equal(list.mock.callCount(), 0)
  assert.equal(probe.mock.callCount(), 0)
})

test('编辑已保存渠道后跨站探测或保存，不复用原站密钥', async t => {
  const reveal = t.mock.method(api, 'revealModelChannelKey', async () => 'old-key')
  const list = t.mock.method(api, 'listRemoteModels', async () => [])
  const save = t.mock.method(api, 'writeModelChannels', async () => ({}))
  const saved = { id: 'one', baseUrl: 'https://example.org/v1', apiKeySaved: true }
  const state = { doc: { channels: [saved] }, editing: { ...saved } }
  const values = { '#mch-name': preset.label, '#mch-preset': preset.key, '#mch-base-url': preset.baseUrl }
  const page = { querySelector: selector => ({ value: values[selector] || '' }) }
  await editor.fetchModelsIntoEditor(page, state)
  await editor.saveEditor(page, state)
  assert.equal(reveal.mock.callCount(), 0)
  assert.equal(list.mock.callCount(), 0)
  assert.equal(save.mock.callCount(), 0)
})

test('Web 模型发现使用当前密钥 GET /v1/models，仅返回当前目录', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'gpt-6.3-astra' }] }))
  const ids = await handlers.list_remote_models({ baseUrl: preset.baseUrl, apiKey: 'test-key', apiType: preset.api })
  assert.deepEqual(ids, ['gpt-6.3-astra'])
  assert.equal(request.mock.callCount(), 1)
  const [url, options] = request.mock.calls[0].arguments
  assert.equal(url, 'https://xindu.xyz/v1/models')
  assert.equal(options.method ?? 'GET', 'GET')
  assert.equal(options.headers.Authorization, 'Bearer test-key')
})
