import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

globalThis.window = { location: { hostname: 'localhost' }, addEventListener() {} }
globalThis.localStorage = { getItem: () => null }
const { api } = await import('../src/lib/tauri-api.js')

// 页面只导出 render/cleanup。在测试进程内暴露真实入口，隔离机器快照和审批弹窗。
const url = new URL('../src/pages/assistant.js', import.meta.url).href
const hook = registerHooks({
  load(id, context, next) {
    const result = next(id, context)
    if (id !== url) return result
    result.source += `
      export { callAI, callAIWithTools }
      export function setup(config, confirm) {
        _config = config
        _isStreaming = true
        _abortController = null
        buildSystemPromptAsync = async () => 'system'
        confirmToolCall = confirm
      }
    `
    return result
  },
})
const assistant = await import(url)
hook.deregister()

const messages = [{ role: 'user', content: '你好' }]
const config = {
  baseUrl: 'https://example.org/v1', apiType: 'openai-responses',
  model: 'gpt-6.3-astra', apiKey: 'test-key', mode: 'execute',
}
const noop = () => {}
function stream(event) {
  return new Response('data: ' + JSON.stringify(event), { headers: { 'Content-Type': 'text/event-stream' } })
}

test('显式 Responses 单次流式请求，末帧无换行也保留', async t => {
  assistant.setup(config)
  const request = t.mock.method(globalThis, 'fetch', async () => stream({ type: 'response.output_text.delta', delta: '你好' }))
  const chunks = []
  await assistant.callAI(messages, text => chunks.push(text))
  assert.deepEqual(chunks, ['你好'])
  assert.equal(request.mock.callCount(), 1)
  const [url, options] = request.mock.calls[0].arguments
  assert.equal(url, config.baseUrl + '/responses')
  assert.equal(options.headers.Authorization, 'Bearer test-key')
  const body = JSON.parse(options.body)
  assert.equal(body.stream, true)
  assert.equal(body.instructions, 'system')
  assert.deepEqual(body.input, messages)
})

test('Responses 仅返回拒答时逐段显示，不重复已完成的内容', async t => {
  assistant.setup(config)
  const events = [
    { type: 'response.refusal.delta', delta: '无法' },
    { type: 'response.refusal.delta', delta: '回答。' },
    { type: 'response.refusal.done', refusal: '无法回答。' },
  ]
  t.mock.method(globalThis, 'fetch', async () => new Response(
    events.map(event => 'data: ' + JSON.stringify(event)).join('\n\n'),
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  const chunks = []
  await assistant.callAI(messages, text => chunks.push(text))
  assert.deepEqual(chunks, ['无法', '回答。'])
})

test('Responses 同轮多个工具逐个审批，回放所有输出并按 call_id 回传结果', async t => {
  const confirm = t.mock.fn(async () => false)
  assistant.setup({ ...config, tools: { terminal: true } }, confirm)
  const read = t.mock.method(api, 'assistantCheckPort', async port => ({ port, open: true }))
  const execute = t.mock.method(api, 'assistantExec', async () => assert.fail('拒绝后不应执行'))
  const output = [
    { type: 'reasoning', id: 'rs_1', summary: [] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'check_port', arguments: '{"port":1234}' },
    { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'run_command', arguments: '{"command":"pwd"}' },
  ]
  const bodies = []
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, config.baseUrl + '/responses')
    bodies.push(JSON.parse(options.body))
    return Response.json({ output: bodies.length === 1 ? output : [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] },
    ] })
  })
  const result = await assistant.callAIWithTools(messages, noop, noop, noop)
  assert.equal(request.mock.callCount(), 2)
  assert.equal(bodies[0].stream, false)
  const tool = bodies[0].tools.find(item => item.name === 'check_port')
  assert.equal(tool.type, 'function')
  assert.equal(tool.parameters.type, 'object')
  assert.equal(tool.strict, false)
  assert.equal(read.mock.callCount(), 1)
  assert.equal(confirm.mock.callCount(), 1)
  assert.equal(execute.mock.callCount(), 0)
  assert.equal(result.content, '完成')
  assert.deepEqual(result.toolHistory.map(item => item.approved), [true, false])
  assert.deepEqual(bodies[1].input, [...messages, ...output,
    { type: 'function_call_output', call_id: 'call_1', output: '{"port":1234,"open":true}' },
    { type: 'function_call_output', call_id: 'call_2', output: result.toolHistory[1].result },
  ])
})

test('Responses 错误信封原样报错，不重发或切换 Chat', async t => {
  assistant.setup(config)
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'no quota' } }))
  await assert.rejects(assistant.callAIWithTools(messages, noop, noop, noop), /no quota/)
  assert.equal(request.mock.callCount(), 1)
})

test('助手主模型和备用模型均不向无 Key 的 Xindu 发请求', async t => {
  const empty = { ...config, baseUrl: 'https://xindu.xyz/v1/', apiKey: '  ' }
  assistant.setup({ ...empty, fallbackModels: [empty] })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  await assert.rejects(assistant.callAI(messages, noop))
  await assert.rejects(assistant.callAIWithTools(messages, noop, noop, noop))
  assert.equal(request.mock.callCount(), 0)
})

test('保留原有 Chat 和 Gemini 别名的实际传输协议', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => stream({
    choices: [{ delta: { content: 'Chat' } }], candidates: [{ content: { parts: [{ text: 'Gemini' }] } }],
  }))
  const chunks = []
  for (const apiType of ['openai', 'google-gemini']) {
    assistant.setup({ ...config, apiType })
    await assistant.callAI(messages, text => chunks.push(text))
  }
  assert.deepEqual(chunks, ['Chat', 'Gemini'])
  assert.deepEqual(request.mock.calls.map(call => new URL(call.arguments[0]).pathname), [
    '/v1/chat/completions', '/v1/models/gpt-6.3-astra:streamGenerateContent',
  ])
})
