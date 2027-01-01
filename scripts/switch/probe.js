/**
 * 渠道并发延迟测速（Node Web 端）
 */

export async function probeProvider(provider, { timeoutMs = 8000 } = {}) {
  const start = Date.now()
  const baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '')
  if (!baseUrl) {
    return { id: provider.id, ok: false, latencyMs: 0, httpStatus: 0, error: '未配置接口地址' }
  }
  const proto = provider.protocol || 'openai-completions'
  let url = `${baseUrl}/models`
  const headers = {}
  if (proto === 'anthropic-messages') {
    headers['x-api-key'] = provider.apiKey || ''
    headers['anthropic-version'] = '2023-06-01'
  } else if (proto === 'google-generative-ai') {
    url = `${baseUrl}/models${provider.apiKey ? `?key=${encodeURIComponent(provider.apiKey)}` : ''}`
  } else if (provider.apiKey) {
    headers.authorization = `Bearer ${provider.apiKey}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(url, { method: 'GET', headers, signal: controller.signal })
    const latencyMs = Date.now() - start
    // 部分厂商对 /models 返回 404/405，但 TCP+TLS 握手和鉴权通过；401/403 明确不可用
    const ok = resp.status >= 200 && resp.status < 400
    const error = ok ? '' : `HTTP ${resp.status}`
    return { id: provider.id, ok, latencyMs, httpStatus: resp.status, error }
  } catch (err) {
    return {
      id: provider.id,
      ok: false,
      latencyMs: Date.now() - start,
      httpStatus: 0,
      error: err?.name === 'AbortError' ? '连接超时' : String(err?.message || err).slice(0, 160),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeProviders(providers, options = {}) {
  return Promise.all((providers || []).map(p => probeProvider(p, options)))
}
