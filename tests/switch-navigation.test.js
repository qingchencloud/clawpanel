import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')

test('Switch-First 导航契约：默认首屏进入 /apps，5 大核心入口就绪，且旧路由全保留', () => {
  const main = read('src/main.js')
  const sidebar = read('src/components/sidebar.js')
  const settings = read('src/pages/settings.js')
  const about = read('src/pages/about.js')

  // 默认首屏路由与核心页面注册
  assert.match(main, /setDefaultRoute\('\/apps'\)/)
  for (const route of ['/apps', '/router', '/assets', '/activity', '/media', '/model-channels', '/x/landing']) {
    assert.ok(main.includes(`registerRoute('${route}'`), `main.js 缺少路由注册: ${route}`)
  }

  // 心甜Claw 移出主引擎注册，改为关于页生态入口，源码文件保留
  assert.doesNotMatch(main, /registerEngine\(xintianEngine\)/)
  assert.ok(fs.existsSync(path.join(root, 'src/engines/xintian/index.js')))
  assert.match(about, /ecosystemXintianTitle/)

  // 媒体中心移出主侧栏，收纳至设置实验室
  assert.match(sidebar, /NAV_ITEMS_SWITCH_HUB/)
  assert.match(sidebar, /#btn-back-to-hub|btn-back-to-hub/)
  assert.match(settings, /labsMediaTitle/)
  assert.match(settings, /href="#\/media"/)
})

test('Rust 桌面端与 Node Web 端声明的 switch_* 命令名完全对等 (102/102)', () => {
  const libRs = read('src-tauri/src/lib.rs')
  const switchModRs = read('src-tauri/src/commands/switch/mod.rs')
  const switchIndexJs = read('scripts/switch/index.js')
  const tauriApi = read('src/lib/tauri-api.js')

  const expectedCmds = [
    'switch_providers_list',
    'switch_provider_save',
    'switch_provider_delete',
    'switch_providers_probe',
    'switch_stream_check_provider',
    'switch_router_status',
    'switch_router_control',
    'switch_apps_status',
    'switch_app_plan_apply',
    'switch_app_apply',
    'switch_app_update_routing',
    'switch_app_install',
    'switch_app_upgrade',
    'switch_app_reinstall',
    'switch_app_uninstall',
    'switch_app_lifecycle_progress',
    'switch_apps_reorder',
    'switch_app_check_update',
    'switch_app_launch',
    'switch_app_compat_check',
    'switch_get_common_config',
    'switch_save_common_config',
    'switch_traffic_query',
    'switch_snapshots_list',
    'switch_snapshot_restore',
    'switch_app_prefs_save',
    'switch_mcp_list',
    'switch_mcp_save',
    'switch_mcp_delete',
    'switch_mcp_plan_sync',
    'switch_mcp_sync',
    'switch_mcp_import_from_apps',
    'switch_prompts_list',
    'switch_prompts_save',
    'switch_prompts_delete',
    'switch_prompts_apply',
    'switch_prompts_import_from_app',
    'switch_skills_list',
    'switch_skills_scan_import',
    'switch_skills_toggle',
    'switch_skills_install',
    'switch_skills_delete',
    'switch_rectifier_get',
    'switch_rectifier_save',
    'switch_pricing_list',
    'switch_pricing_save',
    'switch_pricing_delete',
    'switch_traffic_analytics',
    'switch_env_scan',
    'switch_env_comment_line',
    'switch_sessions_list',
    'switch_sessions_detail',
    'switch_sessions_delete',
    'switch_deeplink_parse',
    'switch_deeplink_apply',
    'switch_bundle_export',
    'switch_bundle_import',
    'switch_webdav_config_get',
    'switch_webdav_config_save',
    'switch_webdav_push',
    'switch_webdav_pull',
    'switch_test_webdav',
    'switch_list_provider_presets',
    'switch_fetch_provider_models',
    'switch_test_provider_endpoints',
    'switch_detect_provider_protocol',
    'switch_query_provider_balance',
    'switch_get_outbound_proxy',
    'switch_save_outbound_proxy',
    'switch_list_terminals',
    'switch_open_terminal',
    'switch_save_preferred_terminal',
    'switch_skills_list_repos',
    'switch_skills_save_repos',
    'switch_skills_browse_repo',
    'switch_skills_install_repo_skill',
    'switch_skills_install_zip',
    'switch_accounts_list',
    'switch_accounts_capture',
    'switch_accounts_save',
    'switch_accounts_activate',
    'switch_accounts_delete',
    'switch_get_lightweight_mode',
    'switch_set_lightweight_mode',
    'switch_usage_rollup_query',
    'switch_usage_rollup_refresh',
    'switch_instances_list',
    'switch_instance_save',
    'switch_instance_delete',
    'switch_instance_launch',
    'switch_instance_stop',
    'switch_instance_status',
    'switch_wsl_list_distros',
    'switch_wsl_plan_sync',
    'switch_wsl_apply_sync',
    'switch_accounts_refresh_quota',
    'switch_accounts_update_meta',
    'switch_recycle_list',
    'switch_recycle_restore',
    'switch_recycle_purge',
    'switch_cli_integration_status',
    'switch_cli_install_integration',
  ]

  assert.equal(expectedCmds.length, 102)
  const expectedSet = new Set(expectedCmds)
  assert.equal(expectedSet.size, 102)

  for (const cmd of expectedCmds) {
    assert.ok(libRs.includes(`switch::${cmd}`), `src-tauri/src/lib.rs 未注册命令: ${cmd}`)
    assert.match(switchModRs, new RegExp(`pub\\s+(?:async\\s+)?fn\\s+${cmd}\\s*\\(`), `src-tauri/src/commands/switch/mod.rs 未导出命令: ${cmd}`)
    assert.ok(switchIndexJs.includes(`async ${cmd}(`), `scripts/switch/index.js 未实现命令: ${cmd}`)
    assert.ok(tauriApi.includes(`'${cmd}'`), `src/lib/tauri-api.js 未封装命令: ${cmd}`)
  }

  const libCmds = new Set([...libRs.matchAll(/switch::(switch_[a-z0-9_]+)/g)].map(m => m[1]))
  const modCmds = new Set([...switchModRs.matchAll(/pub\s+(?:async\s+)?fn\s+(switch_[a-z0-9_]+)\s*\(/g)].map(m => m[1]))
  const idxCmds = new Set([...switchIndexJs.matchAll(/async\s+(switch_[a-z0-9_]+)\s*\(/g)].map(m => m[1]))
  const apiCmds = new Set([...tauriApi.matchAll(/'(switch_[a-z0-9_]+)'/g)].map(m => m[1]))

  assert.deepEqual([...libCmds].sort(), [...expectedSet].sort(), 'lib.rs 命令集合与 84 契约不一致')
  assert.deepEqual([...modCmds].sort(), [...expectedSet].sort(), 'switch/mod.rs 命令集合与 84 契约不一致')
  assert.deepEqual([...idxCmds].sort(), [...expectedSet].sort(), 'scripts/switch/index.js 命令集合与 84 契约不一致')
  assert.deepEqual([...apiCmds].sort(), [...expectedSet].sort(), 'src/lib/tauri-api.js 命令集合与 84 契约不一致')
})
