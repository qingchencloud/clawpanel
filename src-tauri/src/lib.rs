mod commands;
mod models;
mod tray;
mod utils;

use commands::{
    agent, assistant, cli_conflict, config, deepseek_harness, device, diagnose, engine_official,
    extensions, hermes, hermes_providers, logs, media, memory, messaging, model_channels,
    official_provider, openclaw_gateway_official, opencode, pairing, pi, platform, portable,
    service, site_api, skills, switch, update,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

static MAIN_PAGE_LOADED: AtomicBool = AtomicBool::new(false);
static PENDING_DEEPLINKS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
static LAST_DISPATCHED_DEEPLINK: OnceLock<Mutex<(String, u64)>> = OnceLock::new();

fn pending_deeplinks_lock() -> &'static Mutex<Vec<String>> {
    PENDING_DEEPLINKS.get_or_init(|| Mutex::new(Vec::new()))
}

fn last_dispatched_lock() -> &'static Mutex<(String, u64)> {
    LAST_DISPATCHED_DEEPLINK.get_or_init(|| Mutex::new((String::new(), 0)))
}

pub(crate) fn mark_main_window_not_ready() {
    MAIN_PAGE_LOADED.store(false, Ordering::SeqCst);
}

fn now_ms_monotonic_approx() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn is_supported_deeplink_url(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("clawpanel://") || lower.starts_with("ccswitch://")
}

pub(crate) fn extract_deeplink_urls<'a, I>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut out = Vec::new();
    for raw in args {
        let trimmed = raw.trim();
        if is_supported_deeplink_url(trimmed) && !out.iter().any(|u| u == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn push_pending_deeplink_urls(urls: Vec<String>) {
    let Ok(mut guard) = pending_deeplinks_lock().lock() else {
        return;
    };
    for url in urls {
        if guard.len() >= 16 {
            break;
        }
        if !guard.iter().any(|u| u == &url) {
            guard.push(url);
        }
    }
}

fn drain_pending_deeplink_urls() -> Vec<String> {
    let Ok(mut guard) = pending_deeplinks_lock().lock() else {
        return Vec::new();
    };
    std::mem::take(&mut *guard)
}

fn should_skip_recent_duplicate(url: &str) -> bool {
    let now = now_ms_monotonic_approx();
    let Ok(mut guard) = last_dispatched_lock().lock() else {
        return false;
    };
    if guard.0 == url && now.saturating_sub(guard.1) < 1000 {
        return true;
    }
    *guard = (url.to_string(), now);
    false
}

fn dispatch_deeplink_urls(app: &tauri::AppHandle, urls: Vec<String>) {
    let filtered: Vec<String> = urls
        .into_iter()
        .map(|u| u.trim().to_string())
        .filter(|u| is_supported_deeplink_url(u) && !should_skip_recent_duplicate(u))
        .collect();
    if filtered.is_empty() {
        return;
    }
    let can_emit_now =
        app.get_webview_window("main").is_some() && MAIN_PAGE_LOADED.load(Ordering::SeqCst);
    if can_emit_now {
        tray::ensure_main_window_shown(app);
        for url in filtered {
            let _ = app.emit("switch://deeplink", url);
        }
    } else {
        push_pending_deeplink_urls(filtered);
        tray::ensure_main_window_shown(app);
    }
}

mod desktop_commands {
    use super::*;

    /// 供前端启动就绪后主动拉取冷启动或轻量模式重建窗口期间暂存的深链接
    #[tauri::command]
    pub fn take_pending_deeplinks() -> Vec<String> {
        MAIN_PAGE_LOADED.store(true, Ordering::SeqCst);
        drain_pending_deeplink_urls()
    }
}

pub fn run() {
    // 便携模式检测必须最先执行：下一行 openclaw_dir() 已经依赖它，
    // 且 portable context 需在 ENHANCED_PATH_CACHE 等缓存填充之前就绪
    commands::portable::init();

    let hot_update_dir = commands::openclaw_dir()
        .join("clawpanel")
        .join("web-update");

    // issue #261: 装新版 app 时，如果旧的热更新目录里装的是更旧版本的前端
    // （或根本没 .version 标记），protocol handler 会优先读它，导致
    // 用户装了 v0.14.0 看到的还是 v0.9.8 的界面。
    // 启动时先比对版本，落后于当前 app 就直接清掉，让 protocol handler 回退到内嵌 bundle。
    if let Err(err) = update::recover_frontend_update(&hot_update_dir) {
        eprintln!("[clawpanel] {err}");
    }
    cleanup_stale_hot_update(&hot_update_dir);

    // 单个实例锁必须第一个注册（Tauri v2 规范），并在二次拉起时聚焦主窗口与转发深链接参数
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            let urls = extract_deeplink_urls(argv.iter().skip(1).map(String::as_str));
            if urls.is_empty() {
                tray::ensure_main_window_shown(app);
            } else {
                dispatch_deeplink_urls(app, urls);
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .register_uri_scheme_protocol("tauri", move |ctx, request| {
            let uri_path = request.uri().path();
            let path = if uri_path == "/" || uri_path.is_empty() {
                "index.html"
            } else {
                uri_path.strip_prefix('/').unwrap_or(uri_path)
            };

            // 1. 优先检查热更新目录
            let update_file = hot_update_dir.join(path);
            if update_file.is_file() {
                if let Ok(data) = std::fs::read(&update_file) {
                    return tauri::http::Response::builder()
                        .header(
                            tauri::http::header::CONTENT_TYPE,
                            update::mime_from_path(path),
                        )
                        .body(data)
                        .unwrap();
                }
            }

            // 2. 回退到内嵌资源
            if let Some(asset) = ctx.app_handle().asset_resolver().get(path.to_string()) {
                let builder = tauri::http::Response::builder()
                    .header(tauri::http::header::CONTENT_TYPE, &asset.mime_type);
                // Tauri 内嵌资源可能带 CSP header
                let builder = if let Some(csp) = asset.csp_header {
                    builder.header("Content-Security-Policy", csp)
                } else {
                    builder
                };
                builder.body(asset.bytes).unwrap()
            } else {
                tauri::http::Response::builder()
                    .status(tauri::http::StatusCode::NOT_FOUND)
                    .body(b"Not Found".to_vec())
                    .unwrap()
            }
        })
        .setup(|app| {
            // 显式隔离的 debug 联调不启动真实实例守护，也不发送外网心跳。
            if !platform::isolated_debug_enabled() {
                service::start_backend_guardian(app.handle().clone());
                site_api::start_heartbeat_loop();
            }
            tray::setup_tray(app.handle())?;
            // 已有官方模型接入时，按持久化端口恢复本机代理；失败不影响启动。
            tauri::async_runtime::spawn(async {
                commands::platform::ensure_official_proxy().await;
            });
            // 初始化 Switch SQLite 存储并按配置恢复本地智能路由代理与轻量模式缓存
            switch::db::init();
            switch::init_lightweight_mode_cache();

            // 桌面端仅向系统注册 clawpanel:// 协议，解析层仍静默兼容外部配置链接
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                #[cfg(any(target_os = "windows", target_os = "linux"))]
                if !platform::isolated_debug_enabled() {
                    if let Err(err) = app.deep_link().register_all() {
                        eprintln!("[clawpanel] 注册系统深链接协议失败（非致命）: {err}");
                    }
                }
                let app_for_dl = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    let urls: Vec<String> = event
                        .urls()
                        .into_iter()
                        .map(|u| u.to_string())
                        .filter(|s| is_supported_deeplink_url(s))
                        .collect();
                    if !urls.is_empty() {
                        dispatch_deeplink_urls(&app_for_dl, urls);
                    }
                });
            }

            // 捕获冷启动命令行中的深链接参数（如系统点击 clawpanel:// 或多参数拉起）
            let cold_args: Vec<String> = std::env::args().skip(1).collect();
            let cold_urls = extract_deeplink_urls(cold_args.iter().map(String::as_str));
            if !cold_urls.is_empty() {
                dispatch_deeplink_urls(app.handle(), cold_urls);
            }

            let app_for_router = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                switch::router::global_router().ensure_auto_started().await;
                tray::refresh_tray_menu_async(&app_for_router).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            platform::platform_call,
            // 配置
            config::read_openclaw_config,
            config::write_openclaw_config,
            config::validate_openclaw_config,
            config::read_mcp_config,
            config::write_mcp_config,
            config::get_version_info,
            config::check_installation,
            config::init_openclaw_config,
            config::calibrate_openclaw_config,
            config::check_node,
            config::check_node_at_path,
            config::check_openclaw_at_path,
            config::scan_node_paths,
            config::scan_openclaw_paths,
            config::save_custom_node_path,
            config::write_env_file,
            config::list_backups,
            config::create_backup,
            config::restore_backup,
            config::delete_backup,
            config::reload_gateway,
            config::restart_gateway,
            config::test_model,
            config::test_model_verbose,
            config::list_remote_models,
            config::scan_model_client_configs,
            config::list_openclaw_versions,
            config::upgrade_openclaw,
            config::uninstall_openclaw,
            config::install_gateway,
            config::uninstall_gateway,
            config::patch_model_vision,
            config::check_panel_update,
            config::get_openclaw_dir,
            config::read_panel_config,
            config::write_panel_config,
            portable::get_portable_status,
            portable::migrate_to_portable,
            portable::migrate_to_local,
            config::test_proxy,
            config::get_npm_registry,
            config::set_npm_registry,
            config::check_git,
            config::scan_git_paths,
            config::auto_install_git,
            config::auto_install_node,
            config::configure_git_https,
            config::invalidate_path_cache,
            config::get_status_summary,
            config::doctor_fix,
            config::doctor_check,
            config::relaunch_app,
            desktop_commands::take_pending_deeplinks,
            site_api::check_site_announcements,
            // 设备密钥 + Gateway 握手
            device::create_connect_frame,
            // 设备配对
            pairing::auto_pair_device,
            pairing::check_pairing_status,
            pairing::pairing_list_channel,
            pairing::pairing_approve_channel,
            // 服务
            service::get_services_status,
            service::start_service,
            service::stop_service,
            service::restart_service,
            service::claim_gateway,
            service::probe_gateway_port,
            service::guardian_status,
            // 诊断
            diagnose::diagnose_gateway_connection,
            diagnose::check_ciao_windowshide_bug,
            // CLI 冲突检测与隔离（PATH 中残留的非 standalone openclaw）
            cli_conflict::scan_openclaw_path_conflicts,
            cli_conflict::quarantine_openclaw_path,
            cli_conflict::quarantine_openclaw_paths_bulk,
            cli_conflict::list_quarantined_openclaw,
            cli_conflict::restore_quarantined_openclaw,
            // 日志
            logs::read_log_tail,
            logs::search_log,
            // 记忆文件
            memory::list_memory_files,
            memory::read_memory_file,
            memory::write_memory_file,
            memory::delete_memory_file,
            memory::export_memory_zip,
            // 扩展工具
            extensions::get_cftunnel_status,
            extensions::cftunnel_action,
            extensions::get_cftunnel_logs,
            extensions::get_clawapp_status,
            extensions::install_cftunnel,
            extensions::install_clawapp,
            // Agent 管理
            agent::list_agents,
            agent::get_agent_detail,
            agent::list_agent_files,
            agent::read_agent_file,
            agent::write_agent_file,
            agent::get_agent_workspace_info,
            agent::list_agent_workspace_entries,
            agent::read_agent_workspace_file,
            agent::write_agent_workspace_file,
            agent::add_agent,
            agent::delete_agent,
            agent::update_agent_config,
            agent::update_agent_identity,
            agent::update_agent_model,
            agent::backup_agent,
            // AI 助手工具
            assistant::assistant_exec,
            assistant::assistant_read_file,
            assistant::assistant_write_file,
            assistant::assistant_list_dir,
            assistant::assistant_system_info,
            assistant::assistant_list_processes,
            assistant::assistant_check_port,
            assistant::assistant_web_search,
            assistant::assistant_fetch_url,
            // 数据目录 & 图片存储
            assistant::assistant_ensure_data_dir,
            assistant::assistant_save_image,
            assistant::assistant_load_image,
            assistant::assistant_delete_image,
            // 统一模型渠道
            model_channels::read_model_channels,
            model_channels::write_model_channels,
            model_channels::reveal_model_channel_key,
            // Switch-First 统一路由、工具适配与快照回滚
            switch::switch_providers_list,
            switch::switch_provider_save,
            switch::switch_provider_delete,
            switch::switch_providers_probe,
            switch::switch_stream_check_provider,
            switch::switch_router_status,
            switch::switch_router_control,
            switch::switch_apps_status,
            switch::switch_app_plan_apply,
            switch::switch_app_apply,
            switch::switch_app_update_routing,
            switch::switch_app_install,
            switch::switch_app_upgrade,
            switch::switch_app_reinstall,
            switch::switch_app_uninstall,
            switch::switch_app_lifecycle_progress,
            switch::switch_apps_reorder,
            switch::switch_app_check_update,
            switch::switch_app_launch,
            switch::switch_app_compat_check,
            switch::switch_get_common_config,
            switch::switch_save_common_config,
            switch::switch_traffic_query,
            switch::switch_snapshots_list,
            switch::switch_snapshot_restore,
            switch::switch_app_prefs_save,
            switch::switch_mcp_list,
            switch::switch_mcp_save,
            switch::switch_mcp_delete,
            switch::switch_mcp_plan_sync,
            switch::switch_mcp_sync,
            switch::switch_mcp_import_from_apps,
            switch::switch_prompts_list,
            switch::switch_prompts_save,
            switch::switch_prompts_delete,
            switch::switch_prompts_apply,
            switch::switch_prompts_import_from_app,
            switch::switch_skills_list,
            switch::switch_skills_scan_import,
            switch::switch_skills_toggle,
            switch::switch_skills_install,
            switch::switch_skills_delete,
            switch::switch_rectifier_get,
            switch::switch_rectifier_save,
            switch::switch_pricing_list,
            switch::switch_pricing_save,
            switch::switch_pricing_delete,
            switch::switch_traffic_analytics,
            switch::switch_env_scan,
            switch::switch_env_comment_line,
            switch::switch_sessions_list,
            switch::switch_sessions_detail,
            switch::switch_sessions_delete,
            switch::switch_deeplink_parse,
            switch::switch_deeplink_apply,
            switch::switch_bundle_export,
            switch::switch_bundle_import,
            switch::switch_webdav_config_get,
            switch::switch_webdav_config_save,
            switch::switch_webdav_push,
            switch::switch_webdav_pull,
            switch::switch_test_webdav,
            switch::switch_list_provider_presets,
            switch::switch_fetch_provider_models,
            switch::switch_test_provider_endpoints,
            switch::switch_detect_provider_protocol,
            switch::switch_query_provider_balance,
            switch::switch_get_outbound_proxy,
            switch::switch_save_outbound_proxy,
            switch::switch_list_terminals,
            switch::switch_open_terminal,
            switch::switch_save_preferred_terminal,
            switch::switch_skills_list_repos,
            switch::switch_skills_save_repos,
            switch::switch_skills_browse_repo,
            switch::switch_skills_install_repo_skill,
            switch::switch_skills_install_zip,
            switch::switch_accounts_list,
            switch::switch_accounts_capture,
            switch::switch_accounts_save,
            switch::switch_accounts_activate,
            switch::switch_accounts_delete,
            switch::switch_get_lightweight_mode,
            switch::switch_set_lightweight_mode,
            switch::switch_usage_rollup_query,
            switch::switch_usage_rollup_refresh,
            switch::switch_instances_list,
            switch::switch_instance_save,
            switch::switch_instance_delete,
            switch::switch_instance_launch,
            switch::switch_instance_stop,
            switch::switch_instance_status,
            switch::switch_wsl_list_distros,
            switch::switch_wsl_plan_sync,
            switch::switch_wsl_apply_sync,
            switch::switch_accounts_refresh_quota,
            switch::switch_accounts_update_meta,
            switch::switch_recycle_list,
            switch::switch_recycle_restore,
            switch::switch_recycle_purge,
            switch::switch_cli_integration_status,
            switch::switch_cli_install_integration,
            // Pi：私有 Node 桥，共用 Web 运行时适配
            pi::pi_call,
            engine_official::official_engine_connect,
            engine_official::official_engine_access,
            official_provider::official_provider_status,
            official_provider::official_provider_install,
            official_provider::official_provider_remove,
            openclaw_gateway_official::openclaw_gateway_official,
            engine_official::official_engine_run,
            engine_official::official_engine_status,
            engine_official::official_engine_disconnect,
            engine_official::official_engine_cancel,
            // DeepSeek Harness 回环服务与模型同步
            deepseek_harness::dsh_status,
            deepseek_harness::dsh_embed_session,
            deepseek_harness::dsh_install,
            deepseek_harness::dsh_uninstall,
            deepseek_harness::dsh_start,
            deepseek_harness::dsh_connect_official,
            deepseek_harness::dsh_disconnect_official,
            deepseek_harness::dsh_stop,
            deepseek_harness::dsh_sync_provider,
            // OpenCode 回环服务与模型同步
            opencode::opencode_status,
            opencode::opencode_install,
            opencode::opencode_check_update,
            opencode::opencode_update,
            opencode::opencode_uninstall,
            opencode::opencode_start,
            opencode::opencode_connect_official,
            opencode::opencode_disconnect_official,
            opencode::opencode_stop,
            opencode::opencode_sync_provider,
            // 云端媒体生成
            media::read_media_config,
            media::write_media_config,
            media::test_media_provider,
            media::fetch_media_models,
            media::generate_image,
            media::create_video_task,
            media::poll_video_task,
            media::cancel_media_job,
            media::list_media_jobs,
            media::delete_media_job,
            media::reveal_media_asset,
            media::reveal_media_output_dir,
            media::load_media_asset,
            // 消息渠道管理
            messaging::read_platform_config,
            messaging::save_messaging_platform,
            messaging::remove_messaging_platform,
            messaging::toggle_messaging_platform,
            messaging::verify_bot_token,
            messaging::diagnose_channel,
            messaging::repair_qqbot_channel_setup,
            messaging::list_configured_platforms,
            messaging::get_channel_plugin_status,
            messaging::list_all_plugins,
            messaging::toggle_plugin,
            messaging::install_plugin,
            messaging::install_channel_plugin,
            messaging::install_qqbot_plugin,
            messaging::run_channel_action,
            messaging::check_weixin_plugin_status,
            // Agent 渠道绑定管理
            messaging::get_agent_bindings,
            messaging::list_all_bindings,
            messaging::save_agent_binding,
            messaging::delete_agent_binding,
            messaging::delete_agent_all_bindings,
            // Skills 管理
            skills::skills_list,
            skills::skills_info,
            skills::skills_check,
            skills::skills_install_dep,
            skills::skills_uninstall,
            skills::skills_validate,
            // SkillHub SDK（内置 HTTP，不依赖 CLI）
            skills::skillhub_search,
            skills::skillhub_index,
            skills::skillhub_install,
            // 前端热更新
            update::check_frontend_update,
            update::download_frontend_update,
            update::rollback_frontend_update,
            update::get_update_status,
            update::download_app_installer,
            update::cancel_app_installer_download,
            update::install_downloaded_app_installer,
            update::reveal_downloaded_installer,
            // Hermes Agent 管理
            hermes::check_python,
            hermes::check_hermes,
            hermes::install_hermes,
            hermes::configure_hermes,
            hermes::hermes_gateway_action,
            hermes::hermes_health_check,
            hermes::hermes_probe_gateway,
            hermes::hermes_capabilities,
            hermes::hermes_api_proxy,
            hermes::hermes_agent_run,
            hermes::hermes_run_stop,
            hermes::hermes_run_approval,
            hermes::hermes_run_status,
            hermes::hermes_session_export,
            hermes::hermes_dashboard_api_proxy,
            hermes::hermes_multi_gateway_list,
            hermes::hermes_multi_gateway_add,
            hermes::hermes_multi_gateway_remove,
            hermes::hermes_multi_gateway_start,
            hermes::hermes_multi_gateway_stop,
            hermes::hermes_fs_list,
            hermes::hermes_fs_read,
            hermes::hermes_fs_write,
            hermes::hermes_read_config,
            hermes::hermes_read_config_full,
            hermes::hermes_channel_config_read,
            hermes::hermes_channel_config_save,
            hermes::hermes_session_runtime_config_read,
            hermes::hermes_session_runtime_config_save,
            hermes::hermes_compression_config_read,
            hermes::hermes_compression_config_save,
            hermes::hermes_prompt_caching_config_read,
            hermes::hermes_prompt_caching_config_save,
            hermes::hermes_openrouter_cache_config_read,
            hermes::hermes_openrouter_cache_config_save,
            hermes::hermes_provider_routing_config_read,
            hermes::hermes_provider_routing_config_save,
            hermes::hermes_auxiliary_config_read,
            hermes::hermes_auxiliary_config_save,
            hermes::hermes_tool_loop_guardrails_config_read,
            hermes::hermes_tool_loop_guardrails_config_save,
            hermes::hermes_memory_config_read,
            hermes::hermes_memory_config_save,
            hermes::hermes_skills_config_read,
            hermes::hermes_skills_config_save,
            hermes::hermes_curator_config_read,
            hermes::hermes_curator_config_save,
            hermes::hermes_quick_commands_config_read,
            hermes::hermes_quick_commands_config_save,
            hermes::hermes_model_config_read,
            hermes::hermes_model_config_save,
            hermes::hermes_model_aliases_config_read,
            hermes::hermes_model_aliases_config_save,
            hermes::hermes_hooks_config_read,
            hermes::hermes_hooks_config_save,
            hermes::hermes_provider_overrides_config_read,
            hermes::hermes_provider_overrides_config_save,
            hermes::hermes_mcp_servers_config_read,
            hermes::hermes_mcp_servers_config_save,
            hermes::hermes_agent_toolsets_config_read,
            hermes::hermes_agent_toolsets_config_save,
            hermes::hermes_platform_toolsets_config_read,
            hermes::hermes_platform_toolsets_config_save,
            hermes::hermes_agent_runtime_config_read,
            hermes::hermes_agent_runtime_config_save,
            hermes::hermes_unauthorized_dm_config_read,
            hermes::hermes_unauthorized_dm_config_save,
            hermes::hermes_security_config_read,
            hermes::hermes_security_config_save,
            hermes::hermes_display_config_read,
            hermes::hermes_display_config_save,
            hermes::hermes_kanban_config_read,
            hermes::hermes_kanban_config_save,
            hermes::hermes_human_delay_config_read,
            hermes::hermes_human_delay_config_save,
            hermes::hermes_streaming_config_read,
            hermes::hermes_streaming_config_save,
            hermes::hermes_execution_limits_config_read,
            hermes::hermes_execution_limits_config_save,
            hermes::hermes_io_safety_config_read,
            hermes::hermes_io_safety_config_save,
            hermes::hermes_checkpoints_config_read,
            hermes::hermes_checkpoints_config_save,
            hermes::hermes_cron_config_read,
            hermes::hermes_cron_config_save,
            hermes::hermes_sessions_maintenance_config_read,
            hermes::hermes_sessions_maintenance_config_save,
            hermes::hermes_updates_config_read,
            hermes::hermes_updates_config_save,
            hermes::hermes_logging_config_read,
            hermes::hermes_logging_config_save,
            hermes::hermes_approvals_config_read,
            hermes::hermes_approvals_config_save,
            hermes::hermes_privacy_config_read,
            hermes::hermes_privacy_config_save,
            hermes::hermes_browser_config_read,
            hermes::hermes_browser_config_save,
            hermes::hermes_web_config_read,
            hermes::hermes_web_config_save,
            hermes::hermes_lsp_config_read,
            hermes::hermes_lsp_config_save,
            hermes::hermes_model_catalog_config_read,
            hermes::hermes_model_catalog_config_save,
            hermes::hermes_x_search_config_read,
            hermes::hermes_x_search_config_save,
            hermes::hermes_context_config_read,
            hermes::hermes_context_config_save,
            hermes::hermes_stt_config_read,
            hermes::hermes_stt_config_save,
            hermes::hermes_tts_voice_config_read,
            hermes::hermes_tts_voice_config_save,
            hermes::hermes_terminal_config_read,
            hermes::hermes_terminal_config_save,
            hermes::hermes_lazy_deps_features,
            hermes::hermes_lazy_deps_status,
            hermes::hermes_lazy_deps_ensure,
            hermes::hermes_fetch_models,
            hermes::hermes_update_model,
            hermes::hermes_detect_environments,
            hermes_providers::hermes_list_providers,
            hermes::hermes_env_read_unmanaged,
            hermes::hermes_env_set,
            hermes::hermes_sync_provider,
            hermes::hermes_env_delete,
            hermes::hermes_env_reveal,
            hermes::hermes_config_raw_read,
            hermes::hermes_config_raw_write,
            hermes::hermes_set_gateway_url,
            hermes::update_hermes,
            hermes::uninstall_hermes,
            hermes::hermes_sessions_list,
            hermes::hermes_sessions_summary_list,
            hermes::hermes_usage_analytics,
            hermes::hermes_session_detail,
            hermes::hermes_session_delete,
            hermes::hermes_session_rename,
            hermes::hermes_profiles_list,
            hermes::hermes_profile_use,
            hermes::hermes_logs_list,
            hermes::hermes_logs_read,
            hermes::hermes_skills_list,
            hermes::hermes_skill_detail,
            hermes::hermes_skill_toggle,
            hermes::hermes_skill_files,
            hermes::hermes_skill_write,
            hermes::hermes_memory_read,
            hermes::hermes_memory_write,
            hermes::hermes_memory_read_all,
            hermes::hermes_logs_download,
            hermes::hermes_dashboard_themes,
            hermes::hermes_dashboard_theme_set,
            hermes::hermes_dashboard_plugins,
            hermes::hermes_dashboard_plugins_rescan,
            hermes::hermes_dashboard_probe,
            hermes::hermes_dashboard_start,
            hermes::hermes_dashboard_stop,
            hermes::hermes_toolsets_list,
            hermes::hermes_cron_jobs_list,
        ])
        .on_page_load(|webview, payload| {
            if webview.label() != "main" {
                return;
            }
            match payload.event() {
                tauri::webview::PageLoadEvent::Started => {
                    MAIN_PAGE_LOADED.store(false, Ordering::SeqCst);
                }
                tauri::webview::PageLoadEvent::Finished => {
                    // 前端挂载后会主动调用 desktop_commands::take_pending_deeplinks() 拉取暂存深链接，此处不再盲目延时清空队列防竞态漏投递
                    MAIN_PAGE_LOADED.store(true, Ordering::SeqCst);
                }
            }
        })
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if window.label() == "main" && switch::is_lightweight_mode_enabled() {
                        // 轻量模式：允许销毁主 WebView 释放内存，保持 Rust 路由与系统托盘常驻
                        MAIN_PAGE_LOADED.store(false, Ordering::SeqCst);
                        tray::mark_lightweight_window_closing();
                    } else {
                        // 标准模式：关闭窗口时最小化到托盘，不退出应用
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                tauri::WindowEvent::Destroyed if window.label() == "main" => {
                    MAIN_PAGE_LOADED.store(false, Ordering::SeqCst);
                    if switch::is_lightweight_mode_enabled() {
                        tray::mark_lightweight_window_closing();
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 ClawPanel 失败")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                let explicit_exit = tray::is_explicit_exit_requested();
                let window_just_closed = tray::consume_recent_lightweight_window_close();
                if tray::should_prevent_lightweight_exit(
                    explicit_exit,
                    code.is_some(),
                    switch::is_lightweight_mode_enabled(),
                    app.webview_windows().is_empty(),
                    window_just_closed,
                ) {
                    api.prevent_exit();
                    return;
                }
                static STOPPING: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if !STOPPING.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_exit();
                    let app = app.clone();
                    let code = code.unwrap_or(0);
                    tauri::async_runtime::spawn(async move {
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(12),
                            platform::stop_official_runtimes(None),
                        )
                        .await;
                        switch::shutdown().await;
                        pi::shutdown();
                        app.exit(code);
                    });
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                pi::shutdown();
            }
        });
}

/// 仅 debug 测试进程复用相同原生服务；生产构建没有此入口。
#[cfg(debug_assertions)]
pub async fn run_platform_harness() -> Result<(), String> {
    commands::platform::run_harness().await
}

/// 启动时清理落后版本的热更新目录（issue #261）。
///
/// 规则：
/// - 目录不存在：noop
/// - 目录存在，`.version` 文件不存在：视为"版本未知"，保守清理
///   （老版 ClawPanel 没写 .version，不清理就会永远卡在旧前端）
/// - 目录存在，`.version >= app 版本`：保留（正常热更新场景）
/// - 目录存在，`.version < app 版本`：清理（用户装了新 app，旧热更新残留）
fn cleanup_stale_hot_update(dir: &std::path::Path) {
    if !dir.exists() {
        return;
    }
    let app_version = env!("CARGO_PKG_VERSION");
    let web_version = std::fs::read_to_string(dir.join(".version"))
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    // 有标记且 >= app 版本：保留
    if dir.join("index.html").is_file()
        && !web_version.is_empty()
        && update::version_ge(&web_version, app_version)
    {
        return;
    }

    // 落后或无标记：清理，让 protocol handler 回退到 asset_resolver
    eprintln!(
        "[clawpanel] clearing stale web-update dir (app={}, web={})",
        app_version,
        if web_version.is_empty() {
            "<missing>"
        } else {
            web_version.as_str()
        }
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(test)]
mod desktop_tests {
    use super::*;

    #[test]
    fn deeplink_url_extraction_and_pending_queue_dedup() {
        assert!(is_supported_deeplink_url(
            "ccswitch://v1/import?resource=provider"
        ));
        assert!(is_supported_deeplink_url(
            "CLAWPANEL://v1/import?resource=mcp"
        ));
        assert!(!is_supported_deeplink_url("https://example.com"));
        assert!(!is_supported_deeplink_url("javascript:alert(1)"));

        let extracted = extract_deeplink_urls([
            "--minimized",
            "https://claw.qt.cool",
            "ccswitch://v1/import?name=A",
            "ccswitch://v1/import?name=A",
            "clawpanel://v1/import?name=B",
        ]);
        assert_eq!(
            extracted,
            vec![
                "ccswitch://v1/import?name=A".to_string(),
                "clawpanel://v1/import?name=B".to_string()
            ]
        );

        let _ = drain_pending_deeplink_urls();
        push_pending_deeplink_urls(extracted.clone());
        push_pending_deeplink_urls(vec!["ccswitch://v1/import?name=A".to_string()]);
        let drained = drain_pending_deeplink_urls();
        assert_eq!(drained, extracted);
        assert!(drain_pending_deeplink_urls().is_empty());
    }
}
