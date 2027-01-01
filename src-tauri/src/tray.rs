/// 动态系统托盘模块（Switch-First 高频热切入口）
///
/// 功能：
/// - 展示本地智能代理状态与今日估算费用；
/// - 一键启停本地路由代理；
/// - 为本机已安装的 AI CLI / Agent 自动生成「秒切线路」二级子菜单（无需打开主窗口）；
/// - 仅当检测到 OpenClaw 时展示 Gateway 快捷启停子菜单。
use tauri::{
    image::Image,
    menu::{Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder},
    tray::TrayIconBuilder,
    AppHandle, Manager, Wry,
};

const TRAY_ID: &str = "clawpanel-main-tray";

fn build_tray_menu(app: &AppHandle) -> Result<Menu<Wry>, Box<dyn std::error::Error>> {
    let mut builder = MenuBuilder::new(app);
    let show = MenuItemBuilder::with_id("show", "显示 ClawPanel 主窗口").build(app)?;
    builder = builder
        .item(&show)
        .item(&PredefinedMenuItem::separator(app)?);

    // 读取 Switch 路由与已安装工具状态（失败时优雅降级，不阻塞托盘启动）
    let mut openclaw_installed = false;
    if let Ok(conn) = crate::commands::switch::db::open_default_db() {
        let router_cfg = crate::commands::switch::db::get_router_settings_conn(&conn).ok();
        let today_prefix = chrono::Utc::now().format("%Y-%m-%d").to_string();
        let today =
            crate::commands::switch::db::query_today_summary_conn(&conn, &today_prefix).ok();
        let cost = today
            .as_ref()
            .and_then(|v| v["estimatedCostUsd"].as_f64())
            .unwrap_or(0.0);
        let reqs = today
            .as_ref()
            .and_then(|v| v["requests"].as_i64())
            .unwrap_or(0);
        let port = router_cfg
            .as_ref()
            .map(|s| s.port)
            .unwrap_or(crate::commands::switch::db::DEFAULT_ROUTER_PORT);

        let status_label = format!("本地路由 :{port} · 今日 {reqs} 次 (${cost:.3})");
        let status_item = MenuItemBuilder::with_id("router_info", status_label)
            .enabled(false)
            .build(app)?;
        let router_start =
            MenuItemBuilder::with_id("router_start", "启动/重启本地路由").build(app)?;
        let router_stop = MenuItemBuilder::with_id("router_stop", "停止本地路由").build(app)?;
        builder = builder
            .item(&status_item)
            .item(&router_start)
            .item(&router_stop)
            .item(&PredefinedMenuItem::separator(app)?);

        let providers = crate::commands::switch::db::list_providers_private_conn(&conn)
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.enabled)
            .collect::<Vec<_>>();
        let bindings =
            crate::commands::switch::db::list_app_bindings_conn(&conn).unwrap_or_default();

        // 仅检测配置文件存在性（避免托盘刷新频繁 spawn where/which）
        let apps = crate::commands::switch::adapters::detect_all_apps_in(
            &conn,
            &dirs::home_dir().unwrap_or_default(),
            &crate::commands::openclaw_dir(),
            false,
        )
        .unwrap_or_default();

        let mut added_any_app = false;
        for app_val in &apps {
            let app_id = app_val["id"].as_str().unwrap_or("");
            let app_name = app_val["name"].as_str().unwrap_or(app_id);
            let config_exists = app_val["configExists"].as_bool().unwrap_or(false);
            if app_id == "openclaw" && config_exists {
                openclaw_installed = true;
            }
            let supports_provider = app_val["capabilities"]["provider"]
                .as_bool()
                .unwrap_or(false);
            let visible = app_val["preference"]["visible"].as_bool().unwrap_or(true);
            if !supports_provider || !visible {
                continue;
            }
            let binding = bindings.iter().find(|b| b.app_id == app_id);
            // 仅把已配置或已绑定的工具放入托盘热切列表，保持托盘简洁
            if !config_exists && binding.is_none() {
                continue;
            }
            if providers.is_empty() {
                continue;
            }
            let active_pid = binding.map(|b| b.active_provider_id.as_str()).unwrap_or("");
            let mut sub = SubmenuBuilder::new(app, format!("热切 · {app_name}"));
            for p in &providers {
                let mark = if p.id == active_pid { "✓ " } else { "   " };
                let item_id = format!("switch_hot::{}::{}", app_id, p.id);
                let item =
                    MenuItemBuilder::with_id(item_id, format!("{mark}{}", p.name)).build(app)?;
                sub = sub.item(&item);
            }
            if let Ok(built_sub) = sub.build() {
                builder = builder.item(&built_sub);
                added_any_app = true;
            }
        }
        if added_any_app {
            builder = builder.item(&PredefinedMenuItem::separator(app)?);
        }
    }

    if openclaw_installed {
        let gw_start = MenuItemBuilder::with_id("gateway_start", "启动 Gateway").build(app)?;
        let gw_stop = MenuItemBuilder::with_id("gateway_stop", "停止 Gateway").build(app)?;
        let gw_restart = MenuItemBuilder::with_id("gateway_restart", "重启 Gateway").build(app)?;
        let gw_sub = SubmenuBuilder::new(app, "OpenClaw Gateway")
            .item(&gw_start)
            .item(&gw_stop)
            .item(&gw_restart)
            .build()?;
        builder = builder
            .item(&gw_sub)
            .item(&PredefinedMenuItem::separator(app)?);
    }

    let quit = MenuItemBuilder::with_id("quit", "退出 ClawPanel").build(app)?;
    builder = builder.item(&quit);
    Ok(builder.build()?)
}

pub fn setup_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let menu = build_tray_menu(app)?;
    let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

    let _tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("ClawPanel · AI CLI & Agent 路由中枢")
        .menu(&menu)
        .on_menu_event(move |app, event| {
            handle_menu_event(app, event.id().as_ref());
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)?;

    Ok(())
}

/// 线路、工具绑定或路由状态变化时动态刷新托盘子菜单
pub fn refresh_tray_menu(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    if let Some(rest) = id.strip_prefix("switch_hot::") {
        if let Some((app_id, provider_id)) = rest.split_once("::") {
            let app_handle = app.clone();
            let app_id = app_id.to_string();
            let provider_id = provider_id.to_string();
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::switch::switch_app_update_routing(
                    app_handle,
                    app_id,
                    Some(provider_id),
                    None,
                    None,
                    None,
                    None,
                    None,
                )
                .await;
            });
            return;
        }
    }

    match id {
        "show" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        "router_start" => {
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::switch::router::global_router()
                    .start(None)
                    .await;
                refresh_tray_menu(&app2);
            });
        }
        "router_stop" => {
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::switch::router::global_router()
                    .stop()
                    .await;
                refresh_tray_menu(&app2);
            });
        }
        "gateway_start" => {
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::service::start_service(app2, "ai.openclaw.gateway".into())
                    .await;
            });
        }
        "gateway_stop" => {
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::service::stop_service("ai.openclaw.gateway".into()).await;
            });
        }
        "gateway_restart" => {
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ =
                    crate::commands::service::restart_service(app2, "ai.openclaw.gateway".into())
                        .await;
            });
        }
        "quit" => {
            app.exit(0);
        }
        _ => {}
    }
}
