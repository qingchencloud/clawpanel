/**
 * Switch Hub 路由的唯一事实来源。
 *
 * 这些页面属于 ClawPanel 的统一工作台（AI CLI / Agent 控制中心），与某个受管引擎
 * （OpenClaw / Hermes ...）的运行状态无关。凡是引擎专属的横幅、弹窗、拦截层和悬浮入口，
 * 都应通过 isSwitchHubRoute() 判断，绝不覆盖在这些页面之上。
 */
export const SWITCH_HUB_ROUTES = new Set([
  '/apps', '/router', '/assets', '/activity', '/settings',
  '/about', '/assistant', '/account', '/model-channels', '/media',
  '/x/landing', '/engine-select',
])

/** 当前 hash 对应的路由路径（去掉 `#` 与查询串；空 hash 与 `/` 视为默认首屏 `/apps`）。 */
export function currentRoutePath(hash = typeof window !== 'undefined' ? window.location.hash : '') {
  const raw = String(hash || '').replace(/^#/, '').split('?')[0].trim()
  if (!raw || raw === '/') return '/apps'
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw
}

export function isSwitchHubRoute(route = currentRoutePath()) {
  return SWITCH_HUB_ROUTES.has(route)
}
