import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildWebRouterArgs,
  buildWebRouterEnv,
  clampWebRouterResults,
  parseWebRouterResults,
  searchWebRouter,
} from '../scripts/webrouter-search.js'

const page = readFileSync(new URL('../src/pages/assistant.js', import.meta.url), 'utf8')
const rust = readFileSync(new URL('../src-tauri/src/commands/webrouter.rs', import.meta.url), 'utf8')

test('查询词放在 -- 之后，结果数限制在 1 到 10', () => {
  const args = buildWebRouterArgs('-rf docker', 3)
  assert.deepEqual(args.slice(-2), ['--', '-rf docker'])
  assert.equal(args[args.indexOf('-n') + 1], '3')
  assert.deepEqual([50, -2, '4', undefined, 'x'].map(clampWebRouterResults), [10, 1, 4, 5, 5])
})

test('子进程环境不包含任何 API Key，并使用面板的代理与 PyPI 镜像', () => {
  const base = { PATH: '/usr/bin', HOME: '/home/me', NIMBLE_API_KEY: 'secret', TAVILY_API_KEY: 'secret', OPENAI_API_KEY: 'secret' }
  assert.deepEqual(buildWebRouterEnv(base, {}, false), { PATH: '/usr/bin', HOME: '/home/me' })
  const env = buildWebRouterEnv(base, { path: '/uv/bin', proxyUrl: 'http://127.0.0.1:7890', pypiMirror: 'https://mirror.example/simple' }, false)
  assert.equal(env.PATH, '/uv/bin')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.https_proxy, 'http://127.0.0.1:7890')
  assert.equal(env.UV_DEFAULT_INDEX, 'https://mirror.example/simple')
})

test('Windows 环境变量名不区分大小写', () => {
  const env = buildWebRouterEnv({ Path: 'C:\\bin', temp: 'C:\\a', TEMP: 'C:\\b', tavily_api_key: 'secret' }, {}, true)
  assert.deepEqual(env, { PATH: 'C:\\bin', TEMP: 'C:\\b' })
})

test('只保留 http(s) 链接，摘要优先正文并压成一行', () => {
  const results = parseWebRouterResults(JSON.stringify({ results: [
    { url: 'https://go.dev/blog', title: 'Go', description: 'Short.', content: 'Long\n text.' },
    { url: 'javascript:alert(1)', title: 'Bad' },
    { url: 'https:///no-host', title: 'Bad' },
    { url: 'https://go.dev/doc', title: '', description: 'Only description.' },
    { url: 'https://example.com', title: 'Over the limit' },
  ] }), 2)
  assert.deepEqual(results, [
    { title: 'Go', url: 'https://go.dev/blog', snippet: 'Long text.' },
    { title: 'https://go.dev/doc', url: 'https://go.dev/doc', snippet: 'Only description.' },
  ])
})

test('失败时只返回固定文案，不泄露子进程输出', async () => {
  const failWith = err => (_cmd, _args, _opts, done) => { done(err, '', 'secret stderr') }
  await assert.rejects(searchWebRouter('q', 5, {}, failWith(Object.assign(new Error('x'), { code: 'ENOENT' }))), /需要 uv/)
  await assert.rejects(searchWebRouter('q', 5, {}, failWith(Object.assign(new Error('x'), { killed: true }))), /超时/)
  await assert.rejects(searchWebRouter('q', 5, {}, failWith(new Error('secret'))), { message: 'WebRouter 搜索失败' })
})

test('WebRouter 需主动选择，默认仍为 DuckDuckGo', () => {
  assert.match(page, /value="duckduckgo" \$\{c\.webSearchProvider !== 'webrouter' \? 'selected'/)
  assert.match(page, /assistantWebSearch\(args\.query, args\.max_results, _config\.webSearchProvider\)/)
})

test('桌面端与 Web 端使用同一版本和同一环境变量白名单', () => {
  const node = readFileSync(new URL('../scripts/webrouter-search.js', import.meta.url), 'utf8')
  const version = /webrouter==[\d.]+/
  assert.equal(node.match(version)[0], rust.match(version)[0])
  const names = (source, start, end) => source.split(start)[1].split(end)[0].match(/[A-Za-z_]+(?=['"])/g).sort()
  assert.deepEqual(names(node, 'new Set([', '])'), names(rust, 'ENV_ALLOWLIST: &[&str] = &[', '];'))
})
