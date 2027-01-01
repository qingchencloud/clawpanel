#!/usr/bin/env node
/**
 * ClawPanel 独立 Web 服务器（Headless 模式）
 * 无需 Tauri / Rust / GUI，纯 Node.js 运行
 * 适用于 Linux 服务器、Docker 等无桌面环境
 *
 * 用法：
 *   npm run serve              # 默认 0.0.0.0:1420
 *   npm run serve -- --port 8080
 *   npm run serve -- --host 127.0.0.1 --port 3000
 *   PORT=8080 npm run serve
 */
import http from 'http'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'
import net from 'net'
import { _initApi, _apiMiddleware, _handleDshUpgrade, _handleOpenCodeUpgrade, _isWebSocketAuthorized, _disposePiRuntime, _disposeSwitchRuntime, isOpenCodeEmbedRequest, isDshEmbedRequest } from './dev-api.js'
import { serializeGatewayWebSocketHeaders } from './gateway-ws-proxy.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(__dirname, '..', 'dist')

// === 解析命令行参数 ===
function parseArgs() {
  const args = process.argv.slice(2)
  let host = process.env.HOST || '0.0.0.0'
  let port = parseInt(process.env.PORT, 10) || 1420
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--host' && args[i + 1]) host = args[++i]
    if (args[i] === '--port' && args[i + 1]) port = parseInt(args[++i], 10)
    if (args[i] === '-p' && args[i + 1]) port = parseInt(args[++i], 10)
    if (args[i] === '--help' || args[i] === '-h') {
      console.log(`
ClawPanel Web Server (Headless)

用法: node scripts/serve.js [选项]

选项:
  --host <addr>   监听地址 (默认: 0.0.0.0)
  --port, -p <n>  监听端口 (默认: 1420)
  --help, -h      显示帮助

环境变量:
  HOST            监听地址
  PORT            监听端口

示例:
  npm run serve                    # 0.0.0.0:1420
  npm run serve -- --port 8080     # 0.0.0.0:8080
  npm run serve -- --host 127.0.0.1 -p 3000
`)
      process.exit(0)
    }
  }
  return { host, port }
}

// === MIME 类型映射 ===
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
}

// === 静态文件服务 ===
function isInsideDist(root, target) {
  const relative = path.relative(root, target)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

async function serveStatic(req, res, root) {
  const urlPath = req.url.split('?')[0]
  const index = path.join(root, 'index.html')
  const requested = urlPath === '/' ? index : path.join(root, urlPath)
  if (!isInsideDist(root, requested)) return res.writeHead(403).end('Forbidden')

  // SPA 回退入口与普通资源都要检查链接解析后的真实目录。
  const ext = path.extname(urlPath)
  const candidates = requested !== index && (!ext || ext === '.html') ? [requested, index] : [requested]
  for (const filePath of candidates) {
    let handle
    try {
      const realPath = await fs.promises.realpath(filePath)
      if (!isInsideDist(root, realPath)) return res.writeHead(403).end('Forbidden')
      if (!(await fs.promises.stat(realPath)).isFile()) continue
      handle = await fs.promises.open(realPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      const stream = handle.createReadStream()
      sendFile(res, filePath, stream)
      return
    } catch (error) {
      if (handle) await handle.close()
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      const denied = ['EACCES', 'EPERM', 'ELOOP'].includes(error.code)
      return res.writeHead(denied ? 403 : 500).end(denied ? 'Forbidden' : 'Internal Server Error')
    }
  }
  res.writeHead(404).end('Not Found')
}

function sendFile(res, filePath, stream) {
  const ext = path.extname(filePath)
  const contentType = MIME_TYPES[ext] || 'application/octet-stream'

  // 缓存策略：资源文件长缓存，HTML 不缓存
  if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  }

  res.setHeader('Content-Type', contentType)
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

// === 启动服务器 ===
async function main() {
  // 检查 dist 目录
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    console.error('❌ 未找到 dist/index.html，请先运行: npm run build')
    process.exit(1)
  }

  const { host, port } = parseArgs()
  const distRoot = await fs.promises.realpath(DIST_DIR)

  // 初始化 API
  _initApi()

  const server = http.createServer(async (req, res) => {
    // CORS 头：非内嵌路由且带 Origin 时回显精确来源并允许 Credentials + Authorization，兼容远程节点 Bearer 鉴权
    const reqOrigin = String(req.headers?.origin || '').trim()
    if (reqOrigin && !isOpenCodeEmbedRequest(req.url) && !isDshEmbedRequest(req.url)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Credentials', 'true')
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*')
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    // 嵌入 UI 的预检也必须经过能力令牌校验和自己的请求头契约。
    if (req.method === 'OPTIONS' && !isOpenCodeEmbedRequest(req.url) && !isDshEmbedRequest(req.url)) { res.statusCode = 204; res.end(); return }

    // API 请求
    await _apiMiddleware(req, res, () => serveStatic(req, res, distRoot))
  })

  // WebSocket 代理
  let gatewayPort = 18789
  try {
    const cfgPath = path.join(homedir(), '.openclaw', 'openclaw.json')
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    gatewayPort = cfg?.gateway?.port || 18789
  } catch {}

  server.on('upgrade', (req, socket, head) => {
    if (_handleOpenCodeUpgrade(req, socket, head)) return
    if (_handleDshUpgrade(req, socket, head)) return
    if (!req.url?.startsWith('/ws')) {
      socket.destroy()
      return
    }

    // WebSocket upgrade 不经过普通 HTTP API 中间件，必须单独校验面板 Session。
    if (!_isWebSocketAuthorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }

    const target = net.createConnection(gatewayPort, '127.0.0.1', () => {
      const reqLine = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`
      const headers = serializeGatewayWebSocketHeaders(req.headers, gatewayPort)
      target.write(reqLine + headers + '\r\n\r\n')
      if (head.length) target.write(head)
      socket.pipe(target)
      target.pipe(socket)
    })

    target.on('error', () => socket.destroy())
    socket.on('error', () => target.destroy())
  })

  server.listen(port, host, () => {
    console.log('')
    console.log('  ┌─────────────────────────────────────────┐')
    console.log('  │                                         │')
    console.log('  │   🦀 ClawPanel Web Server (Headless)    │')
    console.log('  │                                         │')
    console.log(`  │   http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`.padEnd(44) + '│')
    if (host === '0.0.0.0') {
      console.log(`  │   http://0.0.0.0:${port}/`.padEnd(44) + '│')
    }
    console.log('  │                                         │')
    console.log('  └─────────────────────────────────────────┘')
    console.log('')
    console.log('  按 Ctrl+C 停止服务')
    console.log('')
  })

  // 优雅退出
  const shutdown = async () => {
    await _disposeSwitchRuntime().catch(error => console.warn('[switch]', error.message))
    await _disposePiRuntime().catch(error => console.warn('[pi]', error.message))
    console.log('\n  👋 服务已停止')
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

main().catch(e => { console.error('启动失败:', e); process.exit(1) })
