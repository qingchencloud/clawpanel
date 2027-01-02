/**
 * WebRouter 搜索：免 API Key，通过 uv 运行开源的 WebRouter CLI。
 * 子进程只拿到白名单内的环境变量，本机为其他工具设置的 API Key 不会传入。
 * 桌面端对应实现见 src-tauri/src/commands/webrouter.rs，两边需保持一致。
 */
import { execFile } from 'node:child_process'
import os from 'node:os'

const WEBROUTER_PACKAGE = 'webrouter==0.19.0'
// 首次运行需要下载 WebRouter，超时按这种情况预留
const WEBROUTER_TIMEOUT_MS = 60000
const MAX_RESULTS = 10
const MAX_SNIPPET_CHARS = 1000

const ENV_ALLOWLIST = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
  'SYSTEMROOT', 'LOCALAPPDATA', 'APPDATA', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR', 'UV_INDEX_URL', 'UV_EXTRA_INDEX_URL',
  'UV_DEFAULT_INDEX', 'UV_INDEX', 'UV_NATIVE_TLS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
])

export function clampWebRouterResults(value) {
  const count = Math.trunc(Number(value))
  return Number.isFinite(count) && count !== 0 ? Math.min(Math.max(count, 1), MAX_RESULTS) : 5
}

// 查询词放在 -- 之后，以 - 开头的查询不会被当成参数
export function buildWebRouterArgs(query, maxResults) {
  return [
    'tool', 'run', '--python', '>=3.11', '--from', WEBROUTER_PACKAGE,
    'webrouter', 'search', '-n', String(clampWebRouterResults(maxResults)),
    '--no-data-apis', '--timeout', '30', '--', String(query),
  ]
}

export function buildWebRouterEnv(baseEnv, { path, proxyUrl, pypiMirror } = {}, windows = process.platform === 'win32') {
  const env = {}
  for (const [name, value] of Object.entries(baseEnv)) {
    // Windows 环境变量名不区分大小写（如 Path、SystemRoot）
    const key = windows ? name.toUpperCase() : name
    if (value !== undefined && ENV_ALLOWLIST.has(key) && (name === key || !(key in env))) env[key] = value
  }
  if (path) env.PATH = path
  const proxy = String(proxyUrl || '').trim()
  if (proxy) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY']) env[key] = proxy
    env.NO_PROXY = 'localhost,127.0.0.1,::1'
    if (!windows) {
      env.http_proxy = proxy
      env.https_proxy = proxy
      env.no_proxy = env.NO_PROXY
    }
  }
  const mirror = String(pypiMirror || '').trim()
  if (mirror) env.UV_DEFAULT_INDEX = mirror
  return env
}

function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

export function parseWebRouterResults(stdout, maxResults) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error('WebRouter 返回了无法解析的结果')
  }
  const results = []
  for (const item of Array.isArray(parsed?.results) ? parsed.results : []) {
    const url = oneLine(item?.url)
    if (!/^https?:\/\/[^/\s]/i.test(url)) continue
    const snippet = oneLine(item.content) || oneLine(item.description)
    results.push({
      title: oneLine(item.title) || url,
      url,
      snippet: Array.from(snippet).slice(0, MAX_SNIPPET_CHARS).join(''),
    })
    if (results.length >= clampWebRouterResults(maxResults)) break
  }
  return results
}

export function searchWebRouter(query, maxResults, options = {}, run = execFile) {
  return new Promise((resolve, reject) => {
    const child = run('uv', buildWebRouterArgs(query, maxResults), {
      cwd: os.tmpdir(),
      env: buildWebRouterEnv(process.env, options),
      timeout: WEBROUTER_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    }, (err, stdout) => {
      // 只返回固定文案，不把子进程的 stderr 带进对话
      if (err?.code === 'ENOENT') return reject(new Error('WebRouter 需要 uv，请先安装：https://docs.astral.sh/uv/'))
      if (err?.killed) return reject(new Error('WebRouter 搜索超时'))
      if (err) return reject(new Error('WebRouter 搜索失败'))
      try {
        resolve(parseWebRouterResults(stdout, maxResults))
      } catch (parseError) {
        reject(parseError)
      }
    })
    child?.stdin?.end()
  })
}
