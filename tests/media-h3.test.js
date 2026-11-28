import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'

async function listen(t, handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

test('H3 image jobs retain partial successes and send each generation request once', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawpanel-h3-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  for (const key of ['HOME', 'USERPROFILE']) {
    const previous = process.env[key]
    process.env[key] = home
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  const configDir = path.join(home, '.openclaw')
  fs.mkdirSync(configDir)
  fs.writeFileSync(path.join(configDir, 'clawpanel.json'), JSON.stringify({ ignoreRisk: true }))

  const requests = []
  const provider = await listen(t, async (req, res) => {
    if (req.url === '/image.jpg') {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      return res.end('fixture')
    }
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ path: req.url, method: req.method, auth: req.headers.authorization, body: JSON.parse(body) })
    if (requests.length === 1) {
      res.end(JSON.stringify({
        output_format: 'jpeg',
        data: [{ url: provider + '/image.jpg' }, { error: { code: '1027', message: 'Image withheld' } }],
      }))
    } else if (requests.length === 2) {
      res.end(JSON.stringify({ output_format: 'webp', data: [{ b64_json: Buffer.from('fixture').toString('base64') }] }))
    } else {
      res.writeHead(500)
      res.end(JSON.stringify({ type: 'error', error: { type: 'server_error', message: 'Generation failed' } }))
    }
  })
  const { _apiMiddleware } = await import('../scripts/dev-api.js')
  const panel = await listen(t, (req, res) => _apiMiddleware(req, res, () => res.end()))
  async function api(command, args) {
    const resp = await fetch(`${panel}/__api/${command}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args),
    })
    const result = await resp.json()
    assert.equal(resp.status, 200, JSON.stringify(result))
    return result
  }
  async function generate(model) {
    const request = { provider: 'newapi', model, prompt: 'A cat', count: 2, size: '1024x1024' }
    const queued = await api('generate_image', { request })
    for (let i = 0; i < 150; i++) {
      const { jobs } = await api('list_media_jobs', {})
      const job = jobs.find(item => item.id === queued.id)
      if (job && ['failed', 'succeeded'].includes(job.status)) return job
      await delay(20)
    }
    assert.fail('Image job did not finish')
  }
  await api('write_media_config', { config: { providers: { newapi: { baseUrl: provider + '/v1', apiKey: 'fixture', timeoutSeconds: 30 } } } })
  const partial = await generate('MiniMax-H3-Image')
  assert.equal(partial.status, 'succeeded')
  assert.equal(partial.assets.length, 1)
  assert.equal(partial.assets[0].mime, 'image/jpeg')
  assert.match(partial.error, /Image 2: Image withheld/)
  const encoded = await generate('MiniMax-H3-Image-Highspeed')
  assert.equal(encoded.status, 'succeeded')
  assert.equal(encoded.assets[0].mime, 'image/webp')
  const failed = await generate('MiniMax-H3-Image-Highspeed')
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /Generation failed/)
  assert.equal(requests.length, 3)
  for (const [index, request] of requests.entries()) {
    assert.equal(request.path, '/v1/images/generations')
    assert.equal(request.method, 'POST')
    assert.equal(request.auth, 'Bearer fixture')
    assert.deepEqual(request.body, {
      model: index === 0 ? 'MiniMax-H3-Image' : 'MiniMax-H3-Image-Highspeed',
      prompt: 'A cat', size: '1024x1024', n: 2, response_format: 'url',
    })
  }
})
