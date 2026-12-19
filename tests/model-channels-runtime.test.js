import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

globalThis.window = { location: { hostname: 'localhost' } }
const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}

const { api } = await import('../src/lib/tauri-api.js')
const channels = await import('../src/lib/model-channels.js')
const hermesProviders = await import('../src/engines/hermes/lib/providers.js')
const devApi = await import('../scripts/dev-api.js')

const originalApi = {
  readOpenclawConfig: api.readOpenclawConfig,
  writeOpenclawConfig: api.writeOpenclawConfig,
  revealModelChannelKey: api.revealModelChannelKey,
  probeGatewayPort: api.probeGatewayPort,
  restartGateway: api.restartGateway,
  reloadGateway: api.reloadGateway,
}

test.beforeEach(() => {
  // 运行时应用动作由专门测试覆盖；其余同步测试保持纯配置回读。
  api.probeGatewayPort = async () => false
  api.restartGateway = async () => true
  api.reloadGateway = async () => true
})

function restoreApi() {
  Object.assign(api, originalApi)
  storage.clear()
}

test.afterEach(restoreApi)

test('渠道指纹覆盖模型能力元数据和凭据版本', () => {
  const base = {
    id: 'ch-1', name: '渠道', baseUrl: 'https://example.com/v1',
    apiType: 'openai-responses', apiKeyMask: 'sk-***same', credentialVersion: 1,
    models: [{ id: 'vision', input: ['text', 'image'], reasoning: true, maxTokens: 4096 }],
    defaultModel: 'vision',
  }
  assert.notEqual(
    channels.channelFingerprint(base),
    channels.channelFingerprint({ ...base, models: [{ ...base.models[0], maxTokens: 8192 }] }),
  )
  assert.notEqual(
    channels.channelFingerprint(base),
    channels.channelFingerprint({ ...base, credentialVersion: 2 }),
  )
})

test('从 OpenClaw 导入渠道时保留完整模型能力字段', async () => {
  api.readOpenclawConfig = async () => ({
    models: {
      providers: {
        rich: {
          baseUrl: 'https://example.com/v1',
          api: 'openai-responses',
          apiKey: '${RICH_API_KEY}',
          headers: { 'x-tenant': 'tenant-a' },
          models: [{
            id: 'vision', name: 'Vision', input: ['text', 'image'], reasoning: true,
            contextWindow: 200000, contextTokens: 160000, maxTokens: 8192,
            compat: { supportsDeveloperRole: false }, cost: { input: 1, output: 2 },
          }],
        },
      },
    },
  })

  const [channel] = await channels.importChannelsFromOpenclaw([])
  assert.deepEqual(channel.models[0].input, ['text', 'image'])
  assert.equal(channel.models[0].reasoning, true)
  assert.equal(channel.models[0].contextTokens, 160000)
  assert.equal(channel.models[0].maxTokens, 8192)
  assert.deepEqual(channel.models[0].compat, { supportsDeveloperRole: false })
  assert.deepEqual(channel.models[0].cost, { input: 1, output: 2 })
  assert.deepEqual(channel.providerConfig.headers, { 'x-tenant': 'tenant-a' })
})

test('从 OpenClaw 导入和同步渠道时原样保留结构化 SecretRef', async () => {
  const secretRef = { source: 'env', provider: 'default', id: 'RICH_API_KEY' }
  let written = null
  api.readOpenclawConfig = async () => written
    ? { models: { providers: written.models.providers } }
    : ({
        models: {
          providers: {
            rich: {
              baseUrl: 'https://example.com/v1',
              api: 'openai-responses',
              apiKey: secretRef,
              models: [{ id: 'vision', name: 'Vision' }],
            },
          },
        },
      })
  api.revealModelChannelKey = async () => {
    throw new Error('SecretRef 同步 OpenClaw 时不应读取明文')
  }
  api.writeOpenclawConfig = async patch => { written = patch }

  const [channel] = await channels.importChannelsFromOpenclaw([])
  assert.equal(channel.apiKey, '')
  assert.deepEqual(channel.apiKeyRef, secretRef)

  const result = await channels.syncChannelToOpenclaw(channel)
  assert.equal(result.verified, true)
  assert.deepEqual(written.models.providers.rich.apiKey, secretRef)
})

test('Web 渠道存储保留 SecretRef，并允许新明文 Key 显式替换', () => {
  assert.equal(typeof devApi.normalizeModelChannelsDoc, 'function')
  const secretRef = { source: 'file', provider: 'default', id: 'providers/rich/apiKey' }
  const input = {
    channels: [{
      id: 'secret-ref', name: 'Secret Ref', baseUrl: 'https://example.com/v1',
      apiType: 'openai-responses', apiKey: '', apiKeyRef: secretRef,
      models: [{ id: 'vision' }],
    }],
  }
  const stored = devApi.normalizeModelChannelsDoc(input, null)
  assert.deepEqual(stored.channels[0].apiKeyRef, secretRef)
  assert.equal(stored.channels[0].apiKey, '')

  const replaced = devApi.normalizeModelChannelsDoc({
    channels: [{ ...stored.channels[0], apiKey: 'sk-new' }],
  }, stored)
  assert.equal(replaced.channels[0].apiKey, 'sk-new')
  assert.equal('apiKeyRef' in replaced.channels[0], false)
})

test('同步旧 Codex 渠道时写入 7.1 正式 API 类型', async () => {
  let written = null
  api.revealModelChannelKey = async () => 'sk-test'
  api.readOpenclawConfig = async () => written || ({ models: { providers: {} } })
  api.writeOpenclawConfig = async config => { written = config; return { verified: true } }

  await channels.syncChannelToOpenclaw({
    id: 'legacy', name: 'Legacy', baseUrl: 'https://example.com/v1',
    apiType: 'openai-codex-responses', models: [{ id: 'gpt-test' }], defaultModel: 'gpt-test',
  })

  assert.equal(written.models.providers.legacy.api, 'openai-chatgpt-responses')
})

test('Web 模型渠道同步后会重启运行中的 Gateway 以加载 Agent 模型注册表', async () => {
  let written = null
  let restartCount = 0
  api.probeGatewayPort = async () => true
  api.restartGateway = async () => { restartCount += 1 }
  api.revealModelChannelKey = async () => 'sk-test'
  api.readOpenclawConfig = async () => written || ({ models: { providers: {} } })
  api.writeOpenclawConfig = async config => { written = config }

  await channels.syncChannelToOpenclaw({
    id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1',
    apiType: 'openai-completions', models: [{ id: 'qwen-local' }], defaultModel: 'qwen-local',
  })

  assert.equal(restartCount, 1)
})

test('OpenClaw 同步必须通过目标配置回读核对', async () => {
  api.revealModelChannelKey = async () => 'sk-test'
  api.readOpenclawConfig = async () => ({ models: { providers: {} } })
  api.writeOpenclawConfig = async () => ({ verified: true })

  await assert.rejects(
    channels.syncChannelToOpenclaw({
      id: 'verify', name: 'Verify', baseUrl: 'https://example.com/v1',
      apiType: 'openai-responses', models: [{ id: 'gpt-test', maxTokens: 1024 }],
      defaultModel: 'gpt-test',
    }),
    /回读|核对|verify/i,
  )
})

test('OpenClaw 同步只发送目标 provider 的最小补丁', async () => {
  let written = null
  const existing = {
    gateway: { port: 18789, auth: { token: 'keep-private' } },
    models: { providers: { keep: { api: 'openai-completions', models: [] } } },
  }
  api.revealModelChannelKey = async () => 'sk-target'
  api.readOpenclawConfig = async () => written
    ? { ...existing, models: { providers: { ...existing.models.providers, ...written.models.providers } } }
    : existing
  api.writeOpenclawConfig = async patch => { written = patch }

  await channels.syncChannelToOpenclaw({
    id: 'target', name: 'Target', baseUrl: 'https://example.com/v1',
    apiType: 'openai-responses', models: [{ id: 'gpt-test' }], defaultModel: 'gpt-test',
  })

  assert.deepEqual(Object.keys(written), ['models'])
  assert.deepEqual(Object.keys(written.models.providers), ['target'])
  assert.equal(written.models.providers.target.apiKey, 'sk-target')
})

test('OpenClaw 同步回读必须核对凭据', async () => {
  api.revealModelChannelKey = async () => 'sk-expected'
  api.readOpenclawConfig = async () => ({
    models: { providers: { target: {
      baseUrl: 'https://example.com/v1', api: 'openai-responses', apiKey: 'sk-wrong',
      models: [{ id: 'gpt-test', name: 'gpt-test' }],
    } } },
  })
  api.writeOpenclawConfig = async () => undefined

  await assert.rejects(
    channels.syncChannelToOpenclaw({
      id: 'target', name: 'Target', baseUrl: 'https://example.com/v1',
      apiType: 'openai-responses', models: [{ id: 'gpt-test' }], defaultModel: 'gpt-test',
    }),
    /回读核对失败/,
  )
})

test('助手同步拒绝把环境变量引用当成 API Key 保存', () => {
  assert.throws(
    () => channels.syncChannelToAssistant({ baseUrl: 'https://example.com', apiType: 'openai-completions' }, '${OPENAI_API_KEY}'),
    /环境变量|env/i,
  )
  assert.equal(storage.has(channels.ASSISTANT_STORAGE_KEY), false)
})

test('助手同步仅在 localStorage 回读一致后返回 verified', () => {
  const result = channels.syncChannelToAssistant({
    baseUrl: 'https://example.com/v1',
    apiType: 'openai-responses',
    defaultModel: 'gpt-test',
  }, 'sk-test', 'gpt-test')

  assert.equal(result.verified, true)
  assert.deepEqual(JSON.parse(storage.get(channels.ASSISTANT_STORAGE_KEY)), {
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-test',
    apiType: 'openai-responses',
  })
})

test('Requesty 渠道写入独立 provider，Hermes 侧回退到 custom 端点', async () => {
  const channel = {
    id: 'rq', name: 'Requesty', presetKey: 'requesty', baseUrl: 'https://router.requesty.ai/v1',
    apiType: 'openai-completions', models: [{ id: 'openai/gpt-4o-mini' }], defaultModel: 'openai/gpt-4o-mini',
  }
  assert.equal(channels.channelProviderKey(channel), 'requesty')

  // Hermes 内核没有原生 requesty provider，应走 custom（OPENAI_BASE_URL + OPENAI_API_KEY）
  const originalList = api.hermesListProviders
  api.hermesListProviders = async () => [
    { id: 'openrouter', authType: 'api_key', apiKeyEnvVars: ['OPENROUTER_API_KEY'] },
    { id: 'custom', authType: 'api_key', apiKeyEnvVars: ['OPENAI_API_KEY', 'CUSTOM_API_KEY'] },
  ]
  try {
    const target = await channels.resolveHermesTarget(channel)
    assert.equal(target?.id, 'custom')
  } finally {
    api.hermesListProviders = originalList
  }
})

test('bf16.ai 渠道支持 BF16_API_KEY 环境变量引用与 OpenClaw SecretRef 同步', async () => {
  const secretRef = { source: 'env', provider: 'default', id: 'BF16_API_KEY' }
  const prevEnv = process.env.BF16_API_KEY
  try {
    // 未设置 BF16_API_KEY 时，解析与校验必须明确失败
    delete process.env.BF16_API_KEY
    assert.throws(() => devApi.resolveModelApiKey('${BF16_API_KEY}'), /BF16_API_KEY/)
    assert.throws(() => devApi.resolveModelApiKey(secretRef), /BF16_API_KEY/)
    assert.throws(
      () => devApi.validateModelProviderEnvRefs({
        models: {
          providers: {
            bf16: {
              baseUrl: 'https://api.bf16.ai/v1',
              api: 'openai-completions',
              apiKey: '${BF16_API_KEY}',
            },
          },
        },
      }),
      /BF16_API_KEY/,
    )

    // 设置 BF16_API_KEY 后，字符串占位与结构化 SecretRef 均可解析
    process.env.BF16_API_KEY = 'bf16-test-env-key'
    assert.equal(devApi.resolveModelApiKey('${BF16_API_KEY}'), 'bf16-test-env-key')
    assert.equal(devApi.resolveModelApiKey(secretRef), 'bf16-test-env-key')
    assert.doesNotThrow(() => devApi.validateModelProviderEnvRefs({
      models: {
        providers: {
          bf16: {
            baseUrl: 'https://api.bf16.ai/v1',
            api: 'openai-completions',
            apiKey: '${BF16_API_KEY}',
          },
        },
      },
    }))
  } finally {
    if (prevEnv === undefined) delete process.env.BF16_API_KEY
    else process.env.BF16_API_KEY = prevEnv
  }

  // OpenClaw 同步写入独立 bf16 provider，并原样保留 BF16_API_KEY SecretRef
  let written = null
  api.readOpenclawConfig = async () => written || ({ models: { providers: {} } })
  api.writeOpenclawConfig = async patch => { written = patch }
  api.revealModelChannelKey = async () => {
    throw new Error('SecretRef 同步 OpenClaw 时不应读取明文')
  }

  const channel = {
    id: 'bf16-ch',
    name: 'bf16.ai',
    presetKey: 'bf16',
    baseUrl: 'https://api.bf16.ai/v1',
    apiType: 'openai-completions',
    apiKeyRef: secretRef,
    models: [{ id: 'deepseek/deepseek-v4.1-flash-uncensored', name: 'DeepSeek V4.1 Flash (Uncensored)', contextWindow: 1048576 }],
    defaultModel: 'deepseek/deepseek-v4.1-flash-uncensored',
  }
  assert.equal(channels.channelProviderKey(channel), 'bf16')

  const result = await channels.syncChannelToOpenclaw(channel, { setDefault: true })
  assert.equal(result.verified, true)
  assert.equal(result.providerKey, 'bf16')
  assert.equal(written.models.providers.bf16.baseUrl, 'https://api.bf16.ai/v1')
  assert.equal(written.models.providers.bf16.api, 'openai-completions')
  assert.deepEqual(written.models.providers.bf16.apiKey, secretRef)
  assert.equal(written.agents.defaults.model.primary, 'bf16/deepseek/deepseek-v4.1-flash-uncensored')

  // 浏览器助手拒绝直接持久化未展开的 BF16_API_KEY 环境变量占位
  assert.throws(() => channels.syncChannelToAssistant(channel, '${BF16_API_KEY}'), /环境变量|env/i)
})

test('bf16.ai 渠道在 Hermes 侧回退到 custom 端点、保留受管键边界且不触发误推断', async () => {
  const channel = {
    id: 'bf16-ch',
    name: 'bf16.ai',
    presetKey: 'bf16',
    baseUrl: 'https://api.bf16.ai/v1',
    apiType: 'openai-completions',
    models: [{ id: 'deepseek/deepseek-v4.1-flash-uncensored' }],
    defaultModel: 'deepseek/deepseek-v4.1-flash-uncensored',
  }

  // Hermes 内核没有原生 bf16 provider：渠道应回退到 custom，且 Base URL 不应误匹配其他厂商
  const mockProviders = [
    { id: 'openai-api', authType: 'api_key', baseUrl: 'https://api.openai.com/v1', apiKeyEnvVars: ['OPENAI_API_KEY'] },
    { id: 'deepseek', authType: 'api_key', baseUrl: 'https://api.deepseek.com/v1', apiKeyEnvVars: ['DEEPSEEK_API_KEY'] },
    { id: 'openrouter', authType: 'api_key', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnvVars: ['OPENROUTER_API_KEY'] },
    { id: 'custom', authType: 'api_key', baseUrl: '', apiKeyEnvVars: ['OPENAI_API_KEY', 'CUSTOM_API_KEY'] },
  ]
  assert.equal(hermesProviders.inferProviderByBaseUrl(mockProviders, channel.baseUrl), null)

  const originalList = api.hermesListProviders
  api.hermesListProviders = async () => mockProviders
  try {
    const target = await channels.resolveHermesTarget(channel)
    assert.equal(target?.id, 'custom')
  } finally {
    api.hermesListProviders = originalList
  }

  // Hermes custom 同步写入 OPENAI_BASE_URL + OPENAI_API_KEY + CUSTOM_API_KEY，不篡改非受管的 BF16_API_KEY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-bf16-hermes-'))
  try {
    fs.writeFileSync(path.join(home, '.env'), 'BF16_API_KEY=keep-user-unmanaged\n')
    const syncRes = devApi.syncHermesProviderFilesAt(home, {
      provider: 'custom',
      apiKey: 'bf16-test-key',
      baseUrl: channel.baseUrl,
      model: channel.defaultModel,
      setDefault: true,
    })
    assert.equal(syncRes.verified, true)
    assert.equal(syncRes.providerId, 'custom')
    assert.equal(syncRes.envKey, 'OPENAI_API_KEY')

    const envText = fs.readFileSync(path.join(home, '.env'), 'utf8')
    assert.match(envText, /^OPENAI_API_KEY=bf16-test-key$/m)
    assert.match(envText, /^CUSTOM_API_KEY=bf16-test-key$/m)
    assert.match(envText, /^OPENAI_BASE_URL=https:\/\/api\.bf16\.ai\/v1$/m)
    assert.match(envText, /^BF16_API_KEY=keep-user-unmanaged$/m)

    const yamlText = fs.readFileSync(path.join(home, 'config.yaml'), 'utf8')
    assert.match(yamlText, /provider: custom/)
    assert.match(yamlText, /default: deepseek\/deepseek-v4\.1-flash-uncensored/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }

  // 确认 Hermes 受管环境变量列表仍由原生注册表驱动，不含未在内核注册的 BF16_API_KEY
  const hermesRust = fs.readFileSync(new URL('../src-tauri/src/commands/hermes_providers.rs', import.meta.url), 'utf8')
  assert.equal(hermesRust.includes('BF16_API_KEY'), false)
  assert.match(hermesRust, /base_url_env_var:\s*"OPENAI_BASE_URL"/)
  assert.match(hermesRust, /api_key_env_vars:\s*&\[\s*"OPENAI_API_KEY",\s*"CUSTOM_API_KEY"\s*\]/)
})
