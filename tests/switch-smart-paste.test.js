import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSmartProviderPaste } from '../src/lib/switch-smart-paste.js'

test('智能粘贴解析：支持 .env / export、JSON、ccswitch:// 深链接与自由文本', () => {
  // 1. Shell export / .env（Anthropic 推断）
  const r1 = parseSmartProviderPaste(`
    export ANTHROPIC_BASE_URL="https://relay.example.com/anthropic"
    export ANTHROPIC_AUTH_TOKEN="sk-ant-demo-9876543210"
    export ANTHROPIC_MODEL="claude-sonnet-4-5"
  `)
  assert.equal(r1.source, 'env')
  assert.equal(r1.protocol, 'anthropic-messages')
  assert.equal(r1.baseUrl, 'https://relay.example.com/anthropic')
  assert.equal(r1.apiKey, 'sk-ant-demo-9876543210')
  assert.equal(r1.model, 'claude-sonnet-4-5')

  // 2. ccswitch:// 深链接
  const r2 = parseSmartProviderPaste(
    'ccswitch://v1/import?resource=provider&name=MyRelay&endpoint=https://api.myrelay.dev/v1&apiKey=sk-1234567890abcd&protocol=openai-completions&model=gpt-5'
  )
  assert.equal(r2.source, 'deeplink')
  assert.equal(r2.name, 'MyRelay')
  assert.equal(r2.baseUrl, 'https://api.myrelay.dev/v1')
  assert.equal(r2.apiKey, 'sk-1234567890abcd')
  assert.equal(r2.model, 'gpt-5')

  // 3. JSON 片段
  const r3 = parseSmartProviderPaste('{"baseUrl":"https://api.custom.io/v1","apiKey":"sk-jsonkey123456","model":"deepseek-chat"}')
  assert.equal(r3.source, 'json')
  assert.equal(r3.baseUrl, 'https://api.custom.io/v1')
  assert.equal(r3.apiKey, 'sk-jsonkey123456')
  assert.equal(r3.model, 'deepseek-chat')

  // 4. 自由文本提取 URL + sk-...
  const r4 = parseSmartProviderPaste('接口地址 https://proxy.demo.org/v1 密钥 sk-freeform12345678 请直接使用')
  assert.equal(r4.source, 'text')
  assert.equal(r4.baseUrl, 'https://proxy.demo.org/v1')
  assert.equal(r4.apiKey, 'sk-freeform12345678')
  assert.equal(r4.protocol, 'openai-completions')

  // 5. 单行字面量 \n 拼接的 export 片段也能精准拆分
  const r5 = parseSmartProviderPaste('export ANTHROPIC_BASE_URL="https://demo.example.com"\\nexport ANTHROPIC_AUTH_TOKEN="sk-demo1234567890"')
  assert.equal(r5.protocol, 'anthropic-messages')
  assert.equal(r5.baseUrl, 'https://demo.example.com')
  assert.equal(r5.apiKey, 'sk-demo1234567890')

  // 6. 空/无效文本返回 null
  assert.equal(parseSmartProviderPaste('只是普通文字'), null)
})
