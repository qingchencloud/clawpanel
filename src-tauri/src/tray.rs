/// 动态系统托盘模块（Switch-First 高频热切入口）
///
/// 功能：
/// - 展示本地智能代理运行状态与今日估算费用（按用户配置币种与本地时区日界汇总）；
/// - 一键启停本地路由代理；
/// - 为本机已安装的 AI CLI / Agent 自动生成「秒切线路」二级子菜单（含 ClawPanel 官方通道，直连模式同步写盘与快照保护）；
/// - 支持轻量模式切换与主窗口按需重建；
/// - 仅当检测到 OpenClaw 时展示 Gateway 快捷启停子菜单。
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{
    image::Image,
    menu::{
        CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem,
        SubmenuBuilder,
    },
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, Wry,
};

const TRAY_ID: &str = "clawpanel-main-tray";
const THROTTLE_WINDOW_MS: u64 = 2000;

static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static EXPLICIT_EXIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static LAST_LIGHTWEIGHT_CLOSE_MS: AtomicU64 = AtomicU64::new(0);
static ROUTER_STATE_KNOWN: AtomicBool = AtomicBool::new(false);
static ROUTER_RUNNING: AtomicBool = AtomicBool::new(false);
static ROUTER_ACTIVE_PORT: AtomicU16 = AtomicU16::new(0);
static OFFICIAL_AVAILABLE: AtomicBool = AtomicBool::new(false);
static OFFICIAL_DEFAULT_MODEL: OnceLock<RwLock<String>> = OnceLock::new();
static LAST_THROTTLED_REFRESH_MS: AtomicU64 = AtomicU64::new(0);
static PENDING_THROTTLED_REFRESH: AtomicBool = AtomicBool::new(false);
static WINDOW_CREATE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static TRAY_HOT_SWITCH_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn tray_hot_switch_lock() -> &'static tokio::sync::Mutex<()> {
    TRAY_HOT_SWITCH_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn official_model_lock() -> &'static RwLock<String> {
    OFFICIAL_DEFAULT_MODEL.get_or_init(|| RwLock::new(String::new()))
}

fn cached_official_default_model() -> String {
    official_model_lock()
        .read()
        .map(|s| s.clone())
        .unwrap_or_default()
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 标记是否通过托盘「退出 ClawPanel」等显式动作退出进程
pub fn is_explicit_exit_requested() -> bool {
    EXPLICIT_EXIT_REQUESTED.load(Ordering::SeqCst)
}

/// 标记轻量模式主窗口刚触发关闭（用于区分关窗触发的 ExitRequested 与 Dock Quit/系统关机）
pub fn mark_lightweight_window_closing() {
    LAST_LIGHTWEIGHT_CLOSE_MS.store(now_epoch_ms().max(1), Ordering::SeqCst);
}

/// 消费轻量模式关闭时间窗口（1500ms 内视为关窗保持常驻，过期或显式退出均放行退出）
pub fn consume_recent_lightweight_window_close() -> bool {
    let ts = LAST_LIGHTWEIGHT_CLOSE_MS.swap(0, Ordering::SeqCst);
    ts > 0 && now_epoch_ms().saturating_sub(ts) <= 1500
}

pub(crate) fn should_prevent_lightweight_exit(
    explicit_exit: bool,
    has_exit_code: bool,
    lightweight_enabled: bool,
    windows_empty: bool,
    window_just_closed: bool,
) -> bool {
    !explicit_exit && !has_exit_code && lightweight_enabled && windows_empty && window_just_closed
}

pub(crate) fn explicit_quit(app: &AppHandle) {
    EXPLICIT_EXIT_REQUESTED.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// 计算本地时区「今日 00:00 ~ 明日 00:00」对应的 UTC RFC3339 边界，确保跨时区统计准确
fn local_day_utc_bounds() -> Option<(String, String)> {
    use chrono::{Duration, Local, NaiveTime, TimeZone, Utc};
    let today = Local::now().date_naive();
    let tomorrow = today.succ_opt()?;
    let midnight = NaiveTime::MIN;
    let start_local = Local
        .from_local_datetime(&today.and_time(midnight))
        .earliest()
        .or_else(|| {
            Local
                .from_local_datetime(&today.and_time(midnight))
                .latest()
        })?;
    let end_local = Local
        .from_local_datetime(&tomorrow.and_time(midnight))
        .earliest()
        .or_else(|| {
            Local
                .from_local_datetime(&tomorrow.and_time(midnight))
                .latest()
        })
        .unwrap_or_else(|| start_local + Duration::days(1));
    let fmt = |dt: chrono::DateTime<Local>| {
        dt.with_timezone(&Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    };
    Some((fmt(start_local), fmt(end_local)))
}

fn query_local_today_summary(conn: &rusqlite::Connection) -> (i64, f64) {
    if let Some((start_utc, end_utc)) = local_day_utc_bounds() {
        if let Ok((reqs, cost)) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(estimated_cost_usd), 0.0)
             FROM request_logs
             WHERE created_at >= ?1 AND created_at < ?2",
            rusqlite::params![start_utc, end_utc],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?)),
        ) {
            return (reqs, cost);
        }
    }
    let fallback_prefix = chrono::Local::now().format("%Y-%m-%d").to_string();
    let today = crate::commands::switch::db::query_today_summary_conn(conn, &fallback_prefix).ok();
    let cost = today
        .as_ref()
        .and_then(|v| v["estimatedCostUsd"].as_f64())
        .unwrap_or(0.0);
    let reqs = today
        .as_ref()
        .and_then(|v| v["requests"].as_i64())
        .unwrap_or(0);
    (reqs, cost)
}

fn format_tray_cost(conn: &rusqlite::Connection, cost_usd: f64) -> String {
    let prefs = crate::commands::switch::db::get_meta_json_conn(conn, "pricing_prefs")
        .ok()
        .flatten()
        .unwrap_or_else(|| serde_json::json!({}));
    let currency = prefs
        .get("currency")
        .and_then(|v| v.as_str())
        .unwrap_or("USD");
    let cny_rate = prefs
        .get("cnyRate")
        .or_else(|| prefs.get("cny_rate"))
        .and_then(|v| v.as_f64())
        .filter(|r| r.is_finite() && *r > 0.0)
        .unwrap_or(7.25);
    if currency.eq_ignore_ascii_case("CNY") {
        format!("¥{:.3}", cost_usd * cny_rate)
    } else {
        format!("${cost_usd:.3}")
    }
}

fn extract_official_default_model(snap: &serde_json::Value) -> String {
    let from_arr = |ptr: &str| {
        snap.pointer(ptr)
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find_map(|item| item.as_str().map(str::trim).filter(|s| !s.is_empty()))
            })
            .map(str::to_string)
    };
    from_arr("/member/eligible_model_ids")
        .or_else(|| from_arr("/entitlements/allowed_model_ids"))
        .or_else(|| {
            snap.pointer("/models/data")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter().find_map(|m| {
                        m.get("id")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                })
                .map(str::to_string)
        })
        .unwrap_or_default()
}

/// 刷新路由器运行状态与官网通道缓存，返回缓存是否发生变化
async fn sync_runtime_caches() -> bool {
    let mut changed = false;

    if let Ok(st) = crate::commands::switch::router::global_router()
        .status()
        .await
    {
        let running = st.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
        let port = st
            .get("port")
            .and_then(|v| v.as_u64())
            .map(|p| p.min(u16::MAX as u64) as u16)
            .unwrap_or(0);
        let prev_known = ROUTER_STATE_KNOWN.swap(true, Ordering::SeqCst);
        let prev_running = ROUTER_RUNNING.swap(running, Ordering::SeqCst);
        let prev_port = ROUTER_ACTIVE_PORT.swap(port, Ordering::SeqCst);
        if !prev_known || prev_running != running || prev_port != port {
            changed = true;
        }
    }

    if !crate::commands::platform::isolated_debug_enabled() {
        let (avail, model) = match crate::commands::platform::current_public_snapshot().await {
            Ok(snap) if snap.get("phase").and_then(|v| v.as_str()) == Some("bound") => {
                (true, extract_official_default_model(&snap))
            }
            _ => (false, String::new()),
        };
        let prev_avail = OFFICIAL_AVAILABLE.swap(avail, Ordering::SeqCst);
        if prev_avail != avail {
            changed = true;
        }
        if !model.is_empty() {
            if let Ok(mut guard) = official_model_lock().write() {
                if *guard != model {
                    *guard = model;
                }
            }
        } else if !avail {
            if let Ok(mut guard) = official_model_lock().write() {
                guard.clear();
            }
        }
    }

    changed
}

fn build_hot_switch_choices(
    official_available: bool,
    active_pid: &str,
    providers: &[crate::commands::switch::db::ProviderRecord],
) -> Vec<(String, String, bool)> {
    let mut items = Vec::new();
    if official_available || active_pid == "clawpanel-official" {
        items.push((
            "clawpanel-official".to_string(),
            "ClawPanel 官方通道".to_string(),
            active_pid == "clawpanel-official",
        ));
    }
    for p in providers {
        items.push((p.id.clone(), p.name.clone(), p.id == active_pid));
    }
    items
}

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
        let (reqs, cost_usd) = query_local_today_summary(&conn);
        let cost_str = format_tray_cost(&conn, cost_usd);
        let cached_port = ROUTER_ACTIVE_PORT.load(Ordering::SeqCst);
        let port = if ROUTER_STATE_KNOWN.load(Ordering::SeqCst) && cached_port > 0 {
            cached_port
        } else {
            router_cfg
                .as_ref()
                .map(|s| s.port)
                .unwrap_or(crate::commands::switch::db::DEFAULT_ROUTER_PORT)
        };
        let state_suffix = if !ROUTER_STATE_KNOWN.load(Ordering::SeqCst) {
            ""
        } else if ROUTER_RUNNING.load(Ordering::SeqCst) {
            " · 运行中"
        } else {
            " · 未启动"
        };

        let status_label = format!("本地路由 :{port}{state_suffix} · 今日 {reqs} 次 ({cost_str})");
        let status_item = MenuItemBuilder::with_id("router_info", status_label)
            .enabled(false)
            .build(app)?;
        let router_start =
            MenuItemBuilder::with_id("router_start", "启动/重启本地路由").build(app)?;
        let router_stop = MenuItemBuilder::with_id("router_stop", "停止本地路由").build(app)?;
        builder = builder
            .item(&status_item)
            .item(&router_start)
            .item(&router_stop);

        if let Ok(accounts) = crate::commands::switch::db::list_official_accounts_conn(&conn, None)
        {
            let quota_synced: Vec<String> = accounts
                .iter()
                .filter_map(|a| {
                    let sum = a
                        .quota
                        .get("summary")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| Some(a.plan_tier.trim()).filter(|s| !s.is_empty()));
                    sum.map(|s| format!("{}: {s}", a.label))
                })
                .collect();
            if !quota_synced.is_empty() {
                let preview = quota_synced
                    .iter()
                    .take(2)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" | ");
                let quota_item = MenuItemBuilder::with_id(
                    "quota_cached_summary",
                    format!("账号缓存额度 ({}) · {preview}", quota_synced.len()),
                )
                .enabled(false)
                .build(app)?;
                builder = builder.item(&quota_item);
            }
        }
        builder = builder.item(&PredefinedMenuItem::separator(app)?);

        if let Ok(all_insts) = crate::commands::switch::db::list_app_instances_conn(&conn, None) {
            let pinned_insts: Vec<_> = all_insts.into_iter().filter(|i| i.pinned).collect();
            if !pinned_insts.is_empty() {
                let mut inst_sub = SubmenuBuilder::new(app, "置顶多开实例");
                for inst in &pinned_insts {
                    let item = MenuItemBuilder::with_id(
                        format!("switch_inst_launch::{}", inst.id),
                        format!("{} ({})", inst.name, inst.app_id),
                    )
                    .build(app)?;
                    inst_sub = inst_sub.item(&item);
                }
                if let Ok(built_inst_sub) = inst_sub.build() {
                    builder = builder
                        .item(&built_inst_sub)
                        .item(&PredefinedMenuItem::separator(app)?);
                }
            }
        }

        let providers = crate::commands::switch::db::list_providers_private_conn(&conn)
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.enabled)
            .collect::<Vec<_>>();
        let bindings =
            crate::commands::switch::db::list_app_bindings_conn(&conn).unwrap_or_default();
        let official_avail = OFFICIAL_AVAILABLE.load(Ordering::SeqCst);

        // 仅检测配置文件存在性（避免托盘刷新频繁 spawn where/which），且与全局 USERPROFILE 规则对齐
        let home_dir = crate::commands::switch::default_home_dir();
        let apps = crate::commands::switch::adapters::detect_all_apps_in(
            &conn,
            &home_dir,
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
            let active_pid = binding.map(|b| b.active_provider_id.as_str()).unwrap_or("");
            let choices = build_hot_switch_choices(official_avail, active_pid, &providers);
            if choices.is_empty() {
                continue;
            }
            let mut sub = SubmenuBuilder::new(app, format!("热切 · {app_name}"));
            for (pid, label, is_active) in choices {
                let mark = if is_active { "✓ " } else { "   " };
                let item_id = format!("switch_hot::{app_id}::{pid}");
                let item =
                    MenuItemBuilder::with_id(item_id, format!("{mark}{label}")).build(app)?;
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

    let lightweight_enabled = crate::commands::switch::is_lightweight_mode_enabled();
    let lightweight_item =
        CheckMenuItemBuilder::with_id("toggle_lightweight", "轻量模式（关闭窗口释放内存）")
            .checked(lightweight_enabled)
            .build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "退出 ClawPanel").build(app)?;
    builder = builder
        .item(&lightweight_item)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&quit);
    Ok(builder.build()?)
}

fn recreate_main_window_on_main_thread(app: &AppHandle) {
    let lock = WINDOW_CREATE_LOCK.get_or_init(|| Mutex::new(()));
    let Ok(_guard) = lock.lock() else {
        return;
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    crate::mark_main_window_not_ready();
    let built = if let Some(cfg) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .or_else(|| app.config().app.windows.first())
    {
        tauri::WebviewWindowBuilder::from_config(app, cfg).and_then(|b| b.build())
    } else {
        tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
            .title("ClawPanel")
            .inner_size(1100.0, 700.0)
            .min_inner_size(800.0, 500.0)
            .build()
    };
    match built {
        Ok(window) => {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        Err(err) => {
            eprintln!("[tray] 重建主窗口失败: {err}");
        }
    }
}

/// 显示主窗口；若处于轻量模式且窗口已销毁，则按 `tauri.conf.json` 配置重新创建 `"main"` 窗口
pub fn ensure_main_window_shown(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    // 通过 async_runtime 调度到主线程创建 WebView，避免在 WM_COPYDATA 等同步回调中触发 COM 重入
    let app_for_spawn = app.clone();
    tauri::async_runtime::spawn(async move {
        let app_for_main = app_for_spawn.clone();
        let _ = app_for_spawn.run_on_main_thread(move || {
            recreate_main_window_on_main_thread(&app_for_main);
        });
    });
}

pub fn setup_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let _ = GLOBAL_APP_HANDLE.set(app.clone());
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
                ensure_main_window_shown(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

fn rebuild_tray_menu_sync(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(menu) = build_tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

/// 异步刷新运行时缓存并更新托盘菜单（供路由启动/流量更新/热切后调用）
pub async fn refresh_tray_menu_async(app: &AppHandle) {
    let _ = sync_runtime_caches().await;
    rebuild_tray_menu_sync(app);
}

/// 线路、工具绑定或路由状态变化时动态刷新托盘子菜单
pub fn refresh_tray_menu(app: &AppHandle) {
    rebuild_tray_menu_sync(app);
    if tokio::runtime::Handle::try_current().is_ok() {
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            if sync_runtime_caches().await {
                rebuild_tray_menu_sync(&app_clone);
            }
        });
    }
}

/// 节流刷新托盘统计（带尾随补偿，避免高频请求反复重建系统菜单并确保最终账单准确）
pub fn refresh_tray_throttled(app: &AppHandle) {
    let now = now_epoch_ms();
    let last = LAST_THROTTLED_REFRESH_MS.load(Ordering::Acquire);
    let elapsed = now.saturating_sub(last);
    if elapsed >= THROTTLE_WINDOW_MS
        && LAST_THROTTLED_REFRESH_MS
            .compare_exchange(last, now, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    {
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            refresh_tray_menu_async(&app_clone).await;
        });
        return;
    }

    if !PENDING_THROTTLED_REFRESH.swap(true, Ordering::AcqRel) {
        let wait_ms = THROTTLE_WINDOW_MS.saturating_sub(elapsed).max(150);
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
            PENDING_THROTTLED_REFRESH.store(false, Ordering::Release);
            LAST_THROTTLED_REFRESH_MS.store(now_epoch_ms(), Ordering::Release);
            refresh_tray_menu_async(&app_clone).await;
        });
    }
}

/// 供路由记账钩子调用的免参节流刷新入口
#[cfg_attr(test, allow(dead_code))]
pub fn notify_traffic_updated() {
    if let Some(app) = GLOBAL_APP_HANDLE.get() {
        refresh_tray_throttled(app);
    }
}

fn apply_hot_switch_in_dir(
    conn: &rusqlite::Connection,
    home_dir: &std::path::Path,
    openclaw_dir: &std::path::Path,
    intent: crate::commands::switch::adapters::ApplyIntent,
    active_port: Option<u16>,
) -> Result<serde_json::Value, String> {
    let app_id = intent.app_id.clone();
    let clear_model_id = intent.model_id.trim().is_empty();
    let receipt = crate::commands::switch::adapters::apply_app_plan_in(
        conn,
        &intent,
        home_dir,
        openclaw_dir,
        active_port,
    )?;

    // 若新渠道无 default_model，`apply_app_plan_in` 会保留旧 `active_model_id`，此处强制清零避免串模
    if clear_model_id {
        if let Some(mut binding) = crate::commands::switch::db::get_app_binding_conn(conn, &app_id)?
        {
            if !binding.active_model_id.is_empty() {
                binding.active_model_id.clear();
                binding.updated_at =
                    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                crate::commands::switch::db::upsert_app_binding_conn(conn, &binding)?;
            }
        }
    }

    Ok(receipt)
}

struct TrayHotSwitchPrepared {
    target_mode: String,
    target_model: String,
    tier_models: serde_json::Value,
}

fn prepare_tray_hot_switch(
    conn: &rusqlite::Connection,
    home_dir: &std::path::Path,
    openclaw_dir: &std::path::Path,
    app_id: &str,
    provider_id: &str,
) -> Result<TrayHotSwitchPrepared, String> {
    let prev_binding = crate::commands::switch::db::get_app_binding_conn(conn, app_id)?;
    let tier_models = prev_binding
        .as_ref()
        .map(|b| b.tier_models.clone())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    let prev_mode = if let Some(b) = prev_binding.as_ref() {
        b.route_mode.clone()
    } else {
        let apps = crate::commands::switch::adapters::detect_all_apps_in(
            conn,
            home_dir,
            openclaw_dir,
            false,
        )
        .unwrap_or_default();
        let live_mode = apps
            .iter()
            .find(|a| a["id"].as_str() == Some(app_id))
            .and_then(|a| a["liveMode"].as_str())
            .unwrap_or("direct");
        if live_mode == "router" {
            "router".to_string()
        } else {
            "direct".to_string()
        }
    };

    if provider_id == "clawpanel-official" {
        // 官方通道在 Switch Hub 中通过本地智能路由提供统一接入
        let mode = if prev_mode == "direct" {
            "router".to_string()
        } else {
            prev_mode
        };
        return Ok(TrayHotSwitchPrepared {
            target_mode: mode,
            target_model: cached_official_default_model(),
            tier_models,
        });
    }

    let provider = crate::commands::switch::db::get_provider_private_conn(conn, provider_id)?
        .ok_or_else(|| format!("未找到渠道: {provider_id}"))?;
    let default_model = if !provider.default_model.trim().is_empty() {
        provider.default_model.trim().to_string()
    } else {
        provider
            .models
            .iter()
            .find_map(|m| m.get("id").and_then(|v| v.as_str()))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string()
    };
    let is_cross_protocol =
        crate::commands::switch::catalog::find_catalog_app(app_id).is_some_and(|meta| {
            !provider.protocol.trim().is_empty() && meta.native_protocol != provider.protocol
        });
    // 跨协议渠道（如 OpenAI -> Claude Code）从直连自动升为本地路由模式互转
    let target_mode = if prev_mode == "direct" && is_cross_protocol {
        "router".to_string()
    } else {
        prev_mode
    };
    Ok(TrayHotSwitchPrepared {
        target_mode,
        target_model: default_model,
        tier_models,
    })
}

async fn perform_tray_hot_switch(app_handle: AppHandle, app_id: String, provider_id: String) {
    // 全局异步互斥串行化，防止快速连点托盘菜单产生竞态写坏配置
    let _hot_switch_guard = tray_hot_switch_lock().lock().await;

    let resolved = (|| -> Result<TrayHotSwitchPrepared, String> {
        let conn = crate::commands::switch::db::open_default_db()?;
        prepare_tray_hot_switch(
            &conn,
            &crate::commands::switch::default_home_dir(),
            &crate::commands::openclaw_dir(),
            &app_id,
            &provider_id,
        )
    })();

    let prepared = match resolved {
        Ok(p) => p,
        Err(err) => {
            eprintln!("[tray] 热切前准备失败 ({app_id} -> {provider_id}): {err}");
            refresh_tray_menu_async(&app_handle).await;
            return;
        }
    };
    let target_mode = prepared.target_mode;
    let mut target_model = prepared.target_model;
    let prev_tier_models = prepared.tier_models;

    if provider_id == "clawpanel-official"
        && target_model.is_empty()
        && !crate::commands::platform::isolated_debug_enabled()
    {
        if let Ok(conn) = crate::commands::platform::engine_connection("openclaw").await {
            if let Some(m) = conn
                .get("models")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|m| m.get("id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                target_model = m.to_string();
                if let Ok(mut guard) = official_model_lock().write() {
                    *guard = target_model.clone();
                }
            }
        }
    }

    let r = crate::commands::switch::router::global_router();
    let mut r_status = r.status().await.unwrap_or_default();
    if (target_mode == "router" || target_mode == "aggregate") && r_status["running"] != true {
        if let Ok(started) = r.start(None).await {
            r_status = started;
        }
    }
    let active_port = r_status
        .get("running")
        .and_then(|v| v.as_bool())
        .filter(|b| *b)
        .and_then(|_| r_status.get("port").and_then(|v| v.as_u64()))
        .map(|p| p as u16);

    // 执行真实的 plan + snapshot + 写盘应用，保留已有 tier_models 并同步刷新本地配置
    let apply_res = (|| -> Result<serde_json::Value, String> {
        let conn = crate::commands::switch::db::open_default_db()?;
        apply_hot_switch_in_dir(
            &conn,
            &crate::commands::switch::default_home_dir(),
            &crate::commands::openclaw_dir(),
            crate::commands::switch::adapters::ApplyIntent {
                app_id: app_id.clone(),
                route_mode: target_mode.clone(),
                provider_id: provider_id.clone(),
                model_id: target_model.clone(),
                tier_models: prev_tier_models,
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            active_port,
        )
    })();

    if let Err(err) = apply_res {
        eprintln!("[tray] 热切应用配置失败 ({app_id} -> {provider_id}): {err}");
        refresh_tray_menu_async(&app_handle).await;
        return;
    }

    refresh_tray_menu_async(&app_handle).await;
    let _ = app_handle.emit(
        "switch://tray-updated",
        serde_json::json!({
            "appId": app_id,
            "providerId": provider_id,
            "modelId": target_model,
        }),
    );
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    if let Some(inst_id) = id.strip_prefix("switch_inst_launch::") {
        let app_handle = app.clone();
        let target_id = inst_id.to_string();
        tauri::async_runtime::spawn(async move {
            let _ = tokio::task::spawn_blocking(move || {
                crate::commands::switch::instances::launch_instance(&target_id)
            })
            .await;
            refresh_tray_menu_async(&app_handle).await;
            let _ = app_handle.emit(
                "switch://tray-updated",
                serde_json::json!({ "kind": "instance", "action": "launch" }),
            );
        });
        return;
    }

    if let Some(rest) = id.strip_prefix("switch_hot::") {
        if let Some((app_id, provider_id)) = rest.split_once("::") {
            let app_handle = app.clone();
            let app_id = app_id.to_string();
            let provider_id = provider_id.to_string();
            tauri::async_runtime::spawn(async move {
                perform_tray_hot_switch(app_handle, app_id, provider_id).await;
            });
            return;
        }
    }

    match id {
        "show" => {
            ensure_main_window_shown(app);
        }
        "router_start" => {
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::switch::router::global_router()
                    .start(None)
                    .await;
                refresh_tray_menu_async(&app2).await;
                let _ = app2.emit(
                    "switch://tray-updated",
                    serde_json::json!({ "kind": "router", "action": "start" }),
                );
            });
        }
        "router_stop" => {
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::commands::switch::router::global_router()
                    .stop()
                    .await;
                refresh_tray_menu_async(&app2).await;
                let _ = app2.emit(
                    "switch://tray-updated",
                    serde_json::json!({ "kind": "router", "action": "stop" }),
                );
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
        "toggle_lightweight" => {
            let next = !crate::commands::switch::is_lightweight_mode_enabled();
            let _ = crate::commands::switch::set_lightweight_mode_state(Some(app), next);
            if next {
                if let Some(win) = app.get_webview_window("main") {
                    if matches!(win.is_visible(), Ok(false)) {
                        crate::mark_main_window_not_ready();
                        mark_lightweight_window_closing();
                        let _ = win.destroy();
                    }
                }
            }
        }
        "quit" => {
            explicit_quit(app);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{
        insert_traffic_log_conn, normalize_provider_input, open_db_at, set_meta_json_conn,
        TrafficLogEntry,
    };

    #[test]
    fn tray_cost_formatting_respects_currency_and_cny_rate() {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-tray-cost-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db_at(&dir).unwrap();

        assert_eq!(format_tray_cost(&conn, 1.2346), "$1.235");
        assert_eq!(format_tray_cost(&conn, 1.234), "$1.234");

        set_meta_json_conn(
            &conn,
            "pricing_prefs",
            &serde_json::json!({ "currency": "CNY", "cnyRate": 7.2 }),
        )
        .unwrap();
        assert_eq!(format_tray_cost(&conn, 1.0), "¥7.200");

        set_meta_json_conn(
            &conn,
            "pricing_prefs",
            &serde_json::json!({ "currency": "CNY", "cny_rate": 7.5 }),
        )
        .unwrap();
        assert_eq!(format_tray_cost(&conn, 2.0), "¥15.000");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tray_local_today_summary_respects_local_midnight_bounds() {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-tray-day-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = open_db_at(&dir).unwrap();

        let (start_utc, end_utc) = local_day_utc_bounds().unwrap();
        assert!(start_utc < end_utc);

        let now_utc = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let two_days_ago = (chrono::Utc::now() - chrono::Duration::days(2))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        insert_traffic_log_conn(
            &conn,
            &TrafficLogEntry {
                created_at: now_utc,
                app_id: "claude-code".into(),
                provider_id: "p1".into(),
                estimated_cost_usd: 0.25,
                status_code: 200,
                ..Default::default()
            },
        )
        .unwrap();
        insert_traffic_log_conn(
            &conn,
            &TrafficLogEntry {
                created_at: two_days_ago,
                app_id: "claude-code".into(),
                provider_id: "p1".into(),
                estimated_cost_usd: 9.99,
                status_code: 200,
                ..Default::default()
            },
        )
        .unwrap();

        let (reqs, cost) = query_local_today_summary(&conn);
        assert_eq!(reqs, 1);
        assert!((cost - 0.25).abs() < 1e-6);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tray_hot_switch_choices_include_official_when_available_even_without_custom_providers() {
        let only_official = build_hot_switch_choices(true, "clawpanel-official", &[]);
        assert_eq!(only_official.len(), 1);
        assert_eq!(only_official[0].0, "clawpanel-official");
        assert!(only_official[0].2);

        let custom = normalize_provider_input(
            &serde_json::json!({
                "id": "p-1",
                "name": "Custom One",
                "baseUrl": "https://api.example.com/v1",
                "apiKey": "sk-test-12345678",
                "models": [{ "id": "m1" }]
            }),
            None,
            10,
        )
        .unwrap();
        let combined = build_hot_switch_choices(true, "p-1", &[custom]);
        assert_eq!(combined.len(), 2);
        assert_eq!(combined[0].0, "clawpanel-official");
        assert!(!combined[0].2);
        assert_eq!(combined[1].0, "p-1");
        assert!(combined[1].2);
    }

    #[test]
    fn tray_direct_hot_switch_writes_disk_and_resets_active_model_id() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-tray-apply-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();

        let p1 = normalize_provider_input(
            &serde_json::json!({
                "id": "p-a",
                "name": "Provider A",
                "protocol": "anthropic-messages",
                "baseUrl": "https://a.example.com",
                "apiKey": "sk-key-aaaa-1234",
                "models": [{ "id": "claude-a" }],
                "defaultModel": "claude-a"
            }),
            None,
            10,
        )
        .unwrap();
        let p2 = normalize_provider_input(
            &serde_json::json!({
                "id": "p-b",
                "name": "Provider B",
                "protocol": "anthropic-messages",
                "baseUrl": "https://b.example.com",
                "apiKey": "sk-key-bbbb-5678",
                "models": [{ "id": "claude-b" }],
                "defaultModel": "claude-b"
            }),
            None,
            20,
        )
        .unwrap();
        let p3 = normalize_provider_input(
            &serde_json::json!({
                "id": "p-c",
                "name": "Provider C No Default",
                "protocol": "anthropic-messages",
                "baseUrl": "https://c.example.com",
                "apiKey": "sk-key-cccc-9012"
            }),
            None,
            30,
        )
        .unwrap();
        for p in [&p1, &p2, &p3] {
            crate::commands::switch::db::upsert_provider_conn(&conn, p).unwrap();
        }

        let cc_dir = home.join(".claude");
        std::fs::create_dir_all(&cc_dir).unwrap();
        std::fs::write(
            cc_dir.join("settings.json"),
            "{\"env\":{\"ANTHROPIC_BASE_URL\":\"https://a.example.com\",\"ANTHROPIC_MODEL\":\"claude-a\"}}\n",
        )
        .unwrap();

        // 从 A 切到 B（direct 模式真实写盘并切换 active_model_id 为 p2.default_model）
        let receipt = apply_hot_switch_in_dir(
            &conn,
            &home,
            &openclaw_dir,
            crate::commands::switch::adapters::ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "direct".into(),
                provider_id: "p-b".into(),
                model_id: "claude-b".into(),
                tier_models: serde_json::json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(receipt["ok"], true);
        let cc_after: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(cc_dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(
            cc_after["env"]["ANTHROPIC_BASE_URL"],
            "https://b.example.com"
        );
        assert_eq!(cc_after["env"]["ANTHROPIC_AUTH_TOKEN"], "sk-key-bbbb-5678");
        assert_eq!(cc_after["env"]["ANTHROPIC_MODEL"], "claude-b");
        let b1 = crate::commands::switch::db::get_app_binding_conn(&conn, "claude-code")
            .unwrap()
            .unwrap();
        assert_eq!(b1.active_provider_id, "p-b");
        assert_eq!(b1.active_model_id, "claude-b");

        // 再切到无默认模型的 C，active_model_id 必须清零而不残留 claude-b
        apply_hot_switch_in_dir(
            &conn,
            &home,
            &openclaw_dir,
            crate::commands::switch::adapters::ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "direct".into(),
                provider_id: "p-c".into(),
                model_id: String::new(),
                tier_models: serde_json::json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            None,
        )
        .unwrap();
        let cc_after_c: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(cc_dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(
            cc_after_c["env"]["ANTHROPIC_BASE_URL"],
            "https://c.example.com"
        );
        assert!(cc_after_c["env"].get("ANTHROPIC_MODEL").is_none());
        let b2 = crate::commands::switch::db::get_app_binding_conn(&conn, "claude-code")
            .unwrap()
            .unwrap();
        assert_eq!(b2.active_provider_id, "p-c");
        assert_eq!(b2.active_model_id, "");

        // 保留已有 tier_models，官方通道与跨协议渠道自动从 direct 升为 router
        let mut with_tiers = b2.clone();
        with_tiers.tier_models =
            serde_json::json!({ "sonnet": "claude-sonnet-4-5", "haiku": "claude-haiku-4-5" });
        crate::commands::switch::db::upsert_app_binding_conn(&conn, &with_tiers).unwrap();

        let p_openai = normalize_provider_input(
            &serde_json::json!({
                "id": "p-oa-cross",
                "name": "OpenAI Cross",
                "protocol": "openai-completions",
                "baseUrl": "https://oa.example.com/v1",
                "apiKey": "sk-oa-cross",
                "models": [{ "id": "gpt-5" }],
            }),
            None,
            40,
        )
        .unwrap();
        crate::commands::switch::db::upsert_provider_conn(&conn, &p_openai).unwrap();

        let prep_cross =
            prepare_tray_hot_switch(&conn, &home, &openclaw_dir, "claude-code", "p-oa-cross")
                .unwrap();
        assert_eq!(prep_cross.target_mode, "router");
        assert_eq!(prep_cross.target_model, "gpt-5");
        assert_eq!(prep_cross.tier_models["sonnet"], "claude-sonnet-4-5");

        let prep_official = prepare_tray_hot_switch(
            &conn,
            &home,
            &openclaw_dir,
            "claude-code",
            "clawpanel-official",
        )
        .unwrap();
        assert_eq!(prep_official.target_mode, "router");
        assert_eq!(prep_official.tier_models["haiku"], "claude-haiku-4-5");

        // 轻量模式退出拦截条件：仅当最近刚关闭窗口且无显式退出与非空退出码时拦截，不阻塞托盘/Dock/系统关机
        assert!(should_prevent_lightweight_exit(
            false, false, true, true, true
        ));
        assert!(!should_prevent_lightweight_exit(
            true, false, true, true, true
        ));
        assert!(!should_prevent_lightweight_exit(
            false, true, true, true, true
        ));
        assert!(!should_prevent_lightweight_exit(
            false, false, true, true, false
        ));

        let _ = std::fs::remove_dir_all(&home);
    }
}
