//! Switch-First 统一控制中枢模块
//!
//! 职责划分：
//! - `catalog`：共享声明式应用目录（`scripts/switch/app-catalog.json`）与跨平台路径解析
//! - `db`：SQLite WAL 单一事实源（`openclaw_dir()/clawpanel/switch.db`）与旧渠道无损迁移
//! - `snapshot`：外部 CLI 配置文件写入前原子快照、行级 Diff 预览与字节级回滚
//! - `router`：通用本地智能路由代理（四协议互转 + 3 态熔断 Failover + 流量记账）
//! - `adapters`：17 大工具统一适配器（Coding CLI / AI IDE / 受管引擎）
//! - `mcp` / `prompts` / `skills_hub`：跨工具 MCP 矩阵、全局 Prompts 预设与 Skills 中心仓

pub mod accounts;
pub mod adapters;
pub mod catalog;
pub mod cli_bridge;
pub mod db;
pub mod deeplink;
pub mod env_check;
pub mod instances;
pub mod lifecycle;
pub mod mcp;
pub mod presets_net;
pub mod prompts;
pub mod quota;
pub mod router;
pub mod sessions;
pub mod skills_hub;
pub mod snapshot;
pub mod sync;
pub mod terminal;
pub mod vault;
pub mod wsl;

use self::adapters::ApplyIntent;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU8, Ordering};
use tauri::{AppHandle, Emitter};

/// 轻量模式状态缓存（0=未初始化，1=关闭，2=开启），避免窗口关闭事件在 UI 线程重复打开 SQLite
static LIGHTWEIGHT_MODE_CACHE: AtomicU8 = AtomicU8::new(0);
const LIGHTWEIGHT_MODE_META_KEY: &str = "lightweight_mode";

pub async fn shutdown() {
    let _ = router::global_router().stop().await;
}

fn read_lightweight_mode_conn(conn: &rusqlite::Connection) -> Result<bool, String> {
    let raw = db::get_meta_json_conn(conn, LIGHTWEIGHT_MODE_META_KEY)?;
    Ok(raw
        .as_ref()
        .and_then(|v| {
            v.as_bool()
                .or_else(|| v.get("enabled").and_then(Value::as_bool))
        })
        .unwrap_or(false))
}

fn sync_lightweight_mode_cache(enabled: bool) {
    LIGHTWEIGHT_MODE_CACHE.store(if enabled { 2 } else { 1 }, Ordering::SeqCst);
}

/// 启动阶段从 switch.db 预热轻量模式状态缓存
pub fn init_lightweight_mode_cache() {
    if let Ok(conn) = db::open_default_db() {
        if let Ok(enabled) = read_lightweight_mode_conn(&conn) {
            sync_lightweight_mode_cache(enabled);
            return;
        }
    }
    sync_lightweight_mode_cache(false);
}

/// 同步读取轻量模式开关（供窗口关闭与进程退出事件使用）
pub fn is_lightweight_mode_enabled() -> bool {
    match LIGHTWEIGHT_MODE_CACHE.load(Ordering::SeqCst) {
        2 => true,
        1 => false,
        _ => {
            init_lightweight_mode_cache();
            LIGHTWEIGHT_MODE_CACHE.load(Ordering::SeqCst) == 2
        }
    }
}

/// 持久化并应用轻量模式状态（供命令与系统托盘菜单共用）
pub fn set_lightweight_mode_state(app: Option<&AppHandle>, enabled: bool) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    db::set_meta_json_conn(
        &conn,
        LIGHTWEIGHT_MODE_META_KEY,
        &json!({ "enabled": enabled }),
    )?;
    sync_lightweight_mode_cache(enabled);
    if let Some(app_handle) = app {
        refresh_tray_best_effort(app_handle);
        let _ = app_handle.emit(
            "switch://tray-updated",
            json!({ "kind": "lightweight_mode", "enabled": enabled }),
        );
    }
    Ok(json!({ "enabled": enabled, "supported": true }))
}

fn refresh_tray_best_effort(app: &AppHandle) {
    crate::tray::refresh_tray_menu(app);
}

#[tauri::command]
pub async fn switch_providers_list() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let status = router::global_router().status().await?;
    let breakers = status.get("breakers").cloned().unwrap_or_else(|| json!({}));
    let providers: Vec<Value> = db::list_providers_private_conn(&conn)?
        .into_iter()
        .map(|p| {
            let mut item = db::sanitize_provider_for_read(&p);
            let health = breakers
                .get(&p.id)
                .cloned()
                .unwrap_or_else(|| json!({"state":"closed","consecutiveFailures":0,"cooldownRemainingSecs":0,"lastError":""}));
            item["health"] = health;
            item
        })
        .collect();
    Ok(json!({ "providers": providers }))
}

#[tauri::command]
pub async fn switch_provider_save(app: AppHandle, provider: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let existing = provider
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .and_then(|id| db::get_provider_private_conn(&conn, id).ok().flatten());
    let next_priority = (db::list_providers_private_conn(&conn)?.len() as i64 + 1) * 10;
    let normalized = db::normalize_provider_input(&provider, existing.as_ref(), next_priority)?;
    db::upsert_provider_conn(&conn, &normalized)?;
    router::global_router().reset_breaker(&normalized.id).await;
    refresh_tray_best_effort(&app);
    Ok(json!({ "provider": db::sanitize_provider_for_read(&normalized) }))
}

#[tauri::command]
pub async fn switch_provider_delete(app: AppHandle, id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let deleted = db::delete_provider_conn(&conn, &id)?;
    router::global_router().reset_breaker(&id).await;
    refresh_tray_best_effort(&app);
    Ok(json!({ "deleted": deleted }))
}

#[tauri::command]
pub async fn switch_providers_probe(ids: Option<Vec<String>>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let mut providers: Vec<db::ProviderRecord> = db::list_providers_private_conn(&conn)?
        .into_iter()
        .filter(|p| p.enabled)
        .collect();
    if let Some(filter) = ids.filter(|v| !v.is_empty()) {
        providers.retain(|p| filter.contains(&p.id));
    }
    let results = router::probe::probe_providers(providers).await;
    Ok(json!({ "results": results }))
}

#[tauri::command]
pub async fn switch_stream_check_provider(
    provider_id: String,
    model_id: Option<String>,
) -> Result<Value, String> {
    router::probe::switch_stream_check_provider(provider_id, model_id).await
}

#[tauri::command]
pub async fn switch_router_status() -> Result<Value, String> {
    router::global_router().status().await
}

#[tauri::command]
pub async fn switch_router_control(
    app: AppHandle,
    action: Option<String>,
    port: Option<u16>,
    auto_start: Option<bool>,
    failover_threshold: Option<u32>,
    cooldown_secs: Option<u64>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let mut cur = db::get_router_settings_conn(&conn)?;
    let mut dirty = false;
    if let Some(p) = port.filter(|p| *p >= 1024) {
        cur.port = p;
        dirty = true;
    }
    if let Some(a) = auto_start {
        cur.auto_start = a;
        dirty = true;
    }
    if let Some(t) = failover_threshold.filter(|t| *t >= 1) {
        cur.failover_threshold = t;
        dirty = true;
    }
    if let Some(c) = cooldown_secs.filter(|c| *c >= 5) {
        cur.cooldown_secs = c;
        dirty = true;
    }
    if dirty {
        db::save_router_settings_conn(&conn, &cur)?;
        router::global_router().reload_settings().await;
    }
    drop(conn);

    let r = router::global_router();
    let res = match action.as_deref().unwrap_or("status") {
        "start" => r.start(Some(cur.port)).await?,
        "stop" => r.stop().await?,
        "restart" => {
            r.stop().await?;
            r.start(Some(cur.port)).await?
        }
        _ => r.status().await?,
    };
    refresh_tray_best_effort(&app);
    Ok(res)
}

#[tauri::command]
pub async fn switch_apps_status() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let apps = adapters::detect_all_apps(&conn)?;
    drop(conn);
    let r = router::global_router().status().await?;
    Ok(json!({ "apps": apps, "router": r }))
}

#[tauri::command]
pub async fn switch_app_plan_apply(
    app_id: String,
    route_mode: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    tier_models: Option<Value>,
) -> Result<Value, String> {
    let r = router::global_router().status().await?;
    let active_port = r
        .get("running")
        .and_then(Value::as_bool)
        .filter(|b| *b)
        .and_then(|_| r.get("port").and_then(Value::as_u64))
        .map(|p| p as u16);
    let conn = db::open_default_db()?;
    let plan = adapters::plan_app_apply(
        &conn,
        &ApplyIntent {
            app_id,
            route_mode: route_mode.unwrap_or_else(|| "direct".into()),
            provider_id: provider_id.unwrap_or_default(),
            model_id: model_id.unwrap_or_default(),
            tier_models: tier_models.unwrap_or_else(|| json!({})),
            failover_chain: None,
            failover_enabled: None,
            official_fallback: None,
        },
        active_port,
    )?;
    serde_json::to_value(plan).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn switch_app_apply(
    app: AppHandle,
    app_id: String,
    route_mode: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    tier_models: Option<Value>,
    failover_chain: Option<Vec<String>>,
    failover_enabled: Option<bool>,
    official_fallback: Option<bool>,
) -> Result<Value, String> {
    let mode = route_mode.unwrap_or_else(|| "direct".into());
    let needs_router = mode == "router"
        || mode == "aggregate"
        || (mode == "direct"
            && provider_id.as_deref().map(str::trim) == Some("clawpanel-official"));
    let r = router::global_router();
    let mut r_status = r.status().await?;
    if needs_router && r_status["running"] != true {
        r_status = r.start(None).await?;
    }
    let active_port = r_status
        .get("running")
        .and_then(Value::as_bool)
        .filter(|b| *b)
        .and_then(|_| r_status.get("port").and_then(Value::as_u64))
        .map(|p| p as u16);

    let conn = db::open_default_db()?;
    let receipt = adapters::apply_app_plan(
        &conn,
        &ApplyIntent {
            app_id,
            route_mode: mode,
            provider_id: provider_id.unwrap_or_default(),
            model_id: model_id.unwrap_or_default(),
            tier_models: tier_models.unwrap_or_else(|| json!({})),
            failover_chain,
            failover_enabled,
            official_fallback,
        },
        active_port,
    )?;
    refresh_tray_best_effort(&app);
    Ok(receipt)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn switch_app_update_routing(
    app: AppHandle,
    app_id: String,
    active_provider_id: Option<String>,
    active_model_id: Option<String>,
    tier_models: Option<Value>,
    failover_chain: Option<Vec<String>>,
    failover_enabled: Option<bool>,
    official_fallback: Option<bool>,
) -> Result<Value, String> {
    let id = app_id.trim();
    if id.is_empty() {
        return Err("appId 不能为空".into());
    }
    let conn = db::open_default_db()?;
    let prev = db::get_app_binding_conn(&conn, id)?.unwrap_or_else(|| db::AppBindingRecord {
        app_id: id.to_string(),
        route_mode: "router".into(),
        ..Default::default()
    });
    let next = db::AppBindingRecord {
        app_id: id.to_string(),
        route_mode: prev.route_mode,
        active_provider_id: active_provider_id.unwrap_or(prev.active_provider_id),
        active_model_id: active_model_id.unwrap_or(prev.active_model_id),
        tier_models: tier_models.unwrap_or(prev.tier_models),
        failover_chain: failover_chain.unwrap_or(prev.failover_chain),
        failover_enabled: failover_enabled.unwrap_or(prev.failover_enabled),
        official_fallback: official_fallback.unwrap_or(prev.official_fallback),
        last_synced_hash: prev.last_synced_hash,
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    db::upsert_app_binding_conn(&conn, &next)?;
    refresh_tray_best_effort(&app);
    Ok(json!({ "ok": true, "binding": next }))
}

/// 应用生命周期四件套共用入口：成功后自动更新安装时间戳，无论成败都刷新托盘状态
async fn run_lifecycle_command(
    app: &AppHandle,
    app_id: String,
    action: lifecycle::LifecycleAction,
) -> Result<Value, String> {
    let res = lifecycle::run_app_lifecycle(app_id.clone(), action).await;
    if let Ok(ref val) = res {
        if let Ok(conn) = db::open_default_db() {
            let binary_path = val.get("binaryPath").and_then(Value::as_str).unwrap_or("");
            let _ = lifecycle::record_lifecycle_installed_at(&conn, &app_id, action, binary_path);
        }
    }
    refresh_tray_best_effort(app);
    res
}

#[tauri::command]
pub async fn switch_app_install(app: AppHandle, app_id: String) -> Result<Value, String> {
    run_lifecycle_command(&app, app_id, lifecycle::LifecycleAction::Install).await
}

#[tauri::command]
pub async fn switch_app_upgrade(app: AppHandle, app_id: String) -> Result<Value, String> {
    run_lifecycle_command(&app, app_id, lifecycle::LifecycleAction::Upgrade).await
}

#[tauri::command]
pub async fn switch_app_reinstall(app: AppHandle, app_id: String) -> Result<Value, String> {
    run_lifecycle_command(&app, app_id, lifecycle::LifecycleAction::Reinstall).await
}

#[tauri::command]
pub async fn switch_app_uninstall(app: AppHandle, app_id: String) -> Result<Value, String> {
    run_lifecycle_command(&app, app_id, lifecycle::LifecycleAction::Uninstall).await
}

#[tauri::command]
pub async fn switch_app_lifecycle_progress() -> Result<Value, String> {
    Ok(lifecycle::get_lifecycle_progress())
}

#[tauri::command]
pub async fn switch_apps_reorder(
    app: AppHandle,
    ordered_app_ids: Vec<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let count = db::reorder_app_preferences_conn(&conn, &ordered_app_ids)?;
    refresh_tray_best_effort(&app);
    Ok(json!({ "ok": true, "count": count }))
}

#[tauri::command]
pub async fn switch_app_check_update(app_id: String) -> Result<Value, String> {
    adapters::check_app_update(app_id).await
}

#[tauri::command]
pub async fn switch_app_launch(app_id: String) -> Result<Value, String> {
    adapters::launch_app(&app_id)
}

#[tauri::command]
pub async fn switch_app_compat_check(
    app_id: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    route_mode: Option<String>,
) -> Result<Value, String> {
    adapters::app_compat_check(
        app_id,
        provider_id.unwrap_or_default(),
        model_id.unwrap_or_default(),
        route_mode.unwrap_or_default(),
    )
    .await
}

#[tauri::command]
pub async fn switch_get_common_config(app_id: Option<String>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    adapters::get_common_config_in(&conn, app_id.as_deref())
}

#[tauri::command]
pub async fn switch_save_common_config(
    app_id: Option<String>,
    snippet: Option<Value>,
    global: Option<Value>,
    apps: Option<Value>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    adapters::save_common_config_in(&conn, app_id.as_deref(), snippet, global, apps)
}

#[tauri::command]
pub async fn switch_traffic_query(
    app_id: Option<String>,
    provider_id: Option<String>,
    status_filter: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    db::query_traffic_conn(
        &conn,
        app_id.as_deref(),
        provider_id.as_deref(),
        status_filter.as_deref(),
        limit.unwrap_or(50),
        offset.unwrap_or(0),
    )
}

#[tauri::command]
pub async fn switch_snapshots_list(
    app_id: Option<String>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let list = db::list_snapshots_conn(&conn, app_id.as_deref(), limit.unwrap_or(50))?;
    Ok(json!({ "snapshots": list }))
}

#[tauri::command]
pub async fn switch_snapshot_restore(app: AppHandle, snapshot_id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let snap = snapshot::restore_snapshot(&conn, &crate::commands::openclaw_dir(), &snapshot_id)?;
    refresh_tray_best_effort(&app);
    Ok(json!({ "ok": true, "snapshot": snap }))
}

#[tauri::command]
pub async fn switch_app_prefs_save(
    app: AppHandle,
    app_id: String,
    visible: Option<bool>,
    pinned: Option<bool>,
    custom_config_dir: Option<String>,
    edition: Option<String>,
    sort_order: Option<i64>,
) -> Result<Value, String> {
    let id = app_id.trim();
    if catalog::find_catalog_app(id).is_none() {
        return Err(format!("未知工具: {id}"));
    }
    let conn = db::open_default_db()?;
    let prev = db::get_app_preference_conn(&conn, id)?.unwrap_or_else(|| db::AppPreferenceRecord {
        app_id: id.to_string(),
        ..Default::default()
    });
    let next = db::AppPreferenceRecord {
        app_id: id.to_string(),
        visible: visible.unwrap_or(prev.visible),
        pinned: pinned.unwrap_or(prev.pinned),
        custom_config_dir: custom_config_dir.unwrap_or(prev.custom_config_dir),
        edition: edition.unwrap_or(prev.edition),
        sort_order: sort_order.unwrap_or(prev.sort_order),
        installed_at: prev.installed_at,
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    db::upsert_app_preference_conn(&conn, &next)?;
    refresh_tray_best_effort(&app);
    Ok(json!({ "ok": true, "preference": next }))
}

#[tauri::command]
pub async fn switch_mcp_list() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    mcp::list_mcp_overview(&conn)
}

#[tauri::command]
pub async fn switch_mcp_save(server: Value, auto_sync: Option<bool>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    mcp::save_mcp_server(&conn, &server, auto_sync.unwrap_or(false))
}

#[tauri::command]
pub async fn switch_mcp_delete(id: String, auto_sync: Option<bool>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    mcp::delete_mcp_server(&conn, &id, auto_sync.unwrap_or(false))
}

#[tauri::command]
pub async fn switch_mcp_plan_sync(app_ids: Option<Vec<String>>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    mcp::plan_mcp_sync(&conn, app_ids)
}

#[tauri::command]
pub async fn switch_mcp_sync(app_ids: Option<Vec<String>>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    mcp::apply_mcp_sync(&conn, app_ids)
}

#[tauri::command]
pub async fn switch_mcp_import_from_apps(app_ids: Option<Vec<String>>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    mcp::import_mcp_from_apps(&conn, app_ids)
}

#[tauri::command]
pub async fn switch_prompts_list() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    prompts::list_prompts_overview(&conn)
}

#[tauri::command]
pub async fn switch_prompts_save(preset: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    prompts::save_prompt_preset(&conn, &preset)
}

#[tauri::command]
pub async fn switch_prompts_delete(id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    prompts::delete_prompt_preset(&conn, &id)
}

#[tauri::command]
pub async fn switch_prompts_apply(
    preset_id: String,
    app_ids: Option<Vec<String>>,
    dry_run: Option<bool>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    prompts::apply_prompt_preset(
        &conn,
        &preset_id,
        &app_ids.unwrap_or_default(),
        dry_run.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn switch_prompts_import_from_app(
    app_id: String,
    name: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    prompts::import_prompt_from_app(&conn, &app_id, name.as_deref())
}

#[tauri::command]
pub async fn switch_skills_list() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    skills_hub::list_skills_overview(&conn)
}

#[tauri::command]
pub async fn switch_skills_scan_import(
    source_path: String,
    source_app_id: Option<String>,
    install_mode: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let home = default_home_dir();
    let openclaw_dir = crate::commands::openclaw_dir();
    if let Some(mode) = install_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        skills_hub::scan_import_skill_with_options_in(
            &conn,
            std::path::Path::new(&source_path),
            source_app_id.as_deref(),
            None,
            None,
            None,
            Some(mode),
            &home,
            &openclaw_dir,
        )
    } else {
        skills_hub::scan_import_skill_in(
            &conn,
            std::path::Path::new(&source_path),
            source_app_id.as_deref(),
            &home,
            &openclaw_dir,
        )
    }
}

#[tauri::command]
pub async fn switch_skills_toggle(
    slug: String,
    enabled_apps: Vec<String>,
    install_mode: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let home = default_home_dir();
    let openclaw_dir = crate::commands::openclaw_dir();
    skills_hub::toggle_skill_apps_with_mode_in(
        &conn,
        &slug,
        &enabled_apps,
        install_mode.as_deref(),
        false,
        &home,
        &openclaw_dir,
    )
}

#[tauri::command]
pub async fn switch_skills_install(payload: Value) -> Result<Value, String> {
    skills_hub::install_skill(payload).await
}

#[tauri::command]
pub async fn switch_skills_delete(slug: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    skills_hub::delete_skill(&conn, &slug)
}

// === Milestone 3: Rectifier / 定价分析 / 环境变量体检 / 跨工具会话 ===

#[tauri::command]
pub async fn switch_rectifier_get() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let cfg: router::rectifier::RectifierConfig =
        db::get_meta_json_conn(&conn, "router_rectifier")?
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();
    serde_json::to_value(cfg).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn switch_rectifier_save(config: Value) -> Result<Value, String> {
    let cfg: router::rectifier::RectifierConfig =
        serde_json::from_value(config).map_err(|e| format!("Rectifier 配置无效: {e}"))?;
    let val = serde_json::to_value(&cfg).map_err(|e| e.to_string())?;
    let conn = db::open_default_db()?;
    db::set_meta_json_conn(&conn, "router_rectifier", &val)?;
    Ok(val)
}

#[tauri::command]
pub async fn switch_pricing_list() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let rules = db::list_model_pricing_conn(&conn)?;
    let prefs = db::get_meta_json_conn(&conn, "pricing_prefs")?
        .unwrap_or_else(|| json!({ "currency": "USD", "cnyRate": 7.25 }));
    Ok(json!({ "rules": rules, "prefs": prefs }))
}

#[tauri::command]
pub async fn switch_pricing_save(
    model_pattern: Option<String>,
    input_per_mtok: Option<f64>,
    output_per_mtok: Option<f64>,
    cache_read_per_mtok: Option<f64>,
    cache_write_per_mtok: Option<f64>,
    currency: Option<String>,
    cny_rate: Option<f64>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    if let Some(pat) = model_pattern.filter(|s| !s.trim().is_empty()) {
        db::upsert_model_pricing_conn(
            &conn,
            &pat,
            input_per_mtok.unwrap_or(1.0),
            output_per_mtok.unwrap_or(3.0),
            cache_read_per_mtok.unwrap_or(0.1),
            cache_write_per_mtok.unwrap_or(1.0),
        )?;
    }
    if currency.is_some() || cny_rate.is_some() {
        let prev = db::get_meta_json_conn(&conn, "pricing_prefs")?
            .unwrap_or_else(|| json!({ "currency": "USD", "cnyRate": 7.25 }));
        let next_cur = currency
            .filter(|s| s == "USD" || s == "CNY")
            .unwrap_or_else(|| prev["currency"].as_str().unwrap_or("USD").into());
        let next_rate = cny_rate
            .filter(|r| *r > 0.1 && *r < 100.0)
            .unwrap_or_else(|| prev["cnyRate"].as_f64().unwrap_or(7.25));
        db::set_meta_json_conn(
            &conn,
            "pricing_prefs",
            &json!({ "currency": next_cur, "cnyRate": next_rate }),
        )?;
    }
    switch_pricing_list().await
}

#[tauri::command]
pub async fn switch_pricing_delete(model_pattern: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let deleted = db::delete_model_pricing_conn(&conn, &model_pattern)?;
    Ok(json!({ "deleted": deleted }))
}

#[tauri::command]
pub async fn switch_traffic_analytics(days: Option<i64>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    db::query_traffic_analytics_conn(&conn, days.unwrap_or(14))
}

#[tauri::command]
pub async fn switch_env_scan() -> Result<Value, String> {
    Ok(env_check::scan_env_conflicts())
}

#[tauri::command]
pub async fn switch_env_comment_line(
    file_path: String,
    line_number: usize,
    var_name: String,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    env_check::comment_shell_env_line(&conn, &file_path, line_number, &var_name)
}

#[tauri::command]
pub async fn switch_sessions_list(
    app_id: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let max_items = limit.unwrap_or(60);
    tokio::task::spawn_blocking(move || {
        sessions::list_sessions(app_id.as_deref(), query.as_deref(), max_items)
    })
    .await
    .map_err(|e| format!("会话列表读取任务中断: {e}"))
}

#[tauri::command]
pub async fn switch_sessions_detail(file_path: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || sessions::read_session_detail(&file_path))
        .await
        .map_err(|e| format!("会话详情读取任务中断: {e}"))?
}

#[tauri::command]
pub async fn switch_sessions_delete(file_path: String) -> Result<Value, String> {
    sessions::delete_session(&file_path)
}

// === Milestone 4: DeepLink / 加密备份 / WebDAV 云同步 ===

#[tauri::command]
pub async fn switch_deeplink_parse(url: String) -> Result<Value, String> {
    deeplink::parse_deeplink(&url)
}

pub(crate) fn default_home_dir() -> std::path::PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(up) = std::env::var("USERPROFILE") {
            let trimmed = up.trim();
            if !trimmed.is_empty() {
                return std::path::PathBuf::from(trimmed);
            }
        }
    }
    dirs::home_dir().unwrap_or_default()
}

#[tauri::command]
pub async fn switch_deeplink_apply(app: AppHandle, url: String) -> Result<Value, String> {
    let home = default_home_dir();
    let res = deeplink::apply_deeplink_async(&url, &home, &crate::commands::openclaw_dir()).await?;
    refresh_tray_best_effort(&app);
    Ok(res)
}

#[tauri::command]
pub async fn switch_bundle_export(
    passphrase: Option<String>,
    include_secrets: Option<bool>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let bundle = sync::export_bundle_in(
        &conn,
        passphrase.as_deref().unwrap_or(""),
        include_secrets.unwrap_or(false),
    )?;
    let text = serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())?;
    Ok(json!({ "bundle": bundle, "bundleText": text }))
}

#[tauri::command]
pub async fn switch_bundle_import(
    app: AppHandle,
    bundle_text: String,
    passphrase: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let res = sync::import_bundle_in(
        &conn,
        &crate::commands::openclaw_dir(),
        &bundle_text,
        passphrase.as_deref().unwrap_or(""),
    )?;
    refresh_tray_best_effort(&app);
    Ok(res)
}

#[tauri::command]
pub async fn switch_webdav_config_get() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    sync::get_webdav_config_public(&conn)
}

#[tauri::command]
pub async fn switch_webdav_config_save(config: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    sync::save_webdav_config(&conn, &config)
}

#[tauri::command]
pub async fn switch_webdav_push() -> Result<Value, String> {
    sync::webdav_push().await
}

#[tauri::command]
pub async fn switch_webdav_pull(app: AppHandle) -> Result<Value, String> {
    let res = sync::webdav_pull().await?;
    refresh_tray_best_effort(&app);
    Ok(res)
}

#[tauri::command]
pub async fn switch_test_webdav(config: Option<Value>) -> Result<Value, String> {
    sync::test_webdav_connection(config.as_ref()).await
}

// === Milestone 5: 厂商预设 / 模型拉取 / 多端点测速 / 余额查询 / 出站代理 / 终端 / Skills 仓库与 ZIP / 官方多账号中心 ===

#[tauri::command]
pub async fn switch_list_provider_presets() -> Result<Value, String> {
    Ok(presets_net::provider_presets_doc())
}

#[tauri::command]
pub async fn switch_fetch_provider_models(request: Value) -> Result<Value, String> {
    presets_net::fetch_provider_models(&request).await
}

#[tauri::command]
pub async fn switch_test_provider_endpoints(request: Value) -> Result<Value, String> {
    presets_net::test_provider_endpoints(&request).await
}

#[tauri::command]
pub async fn switch_detect_provider_protocol(
    base_url: Option<String>,
    api_key: Option<String>,
    provider_id: Option<String>,
) -> Result<Value, String> {
    presets_net::detect_provider_protocol(&json!({
        "baseUrl": base_url.unwrap_or_default(),
        "apiKey": api_key.unwrap_or_default(),
        "providerId": provider_id.unwrap_or_default(),
    }))
    .await
}

#[tauri::command]
pub async fn switch_query_provider_balance(
    app: AppHandle,
    request: Value,
) -> Result<Value, String> {
    let res = presets_net::query_provider_balance(&request).await?;
    refresh_tray_best_effort(&app);
    Ok(res)
}

#[tauri::command]
pub async fn switch_get_outbound_proxy() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    presets_net::get_outbound_proxy(&conn)
}

#[tauri::command]
pub async fn switch_save_outbound_proxy(config: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    presets_net::save_outbound_proxy(&conn, &config)
}

#[tauri::command]
pub async fn switch_list_terminals() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    terminal::list_terminals(&conn)
}

#[tauri::command]
pub async fn switch_open_terminal(
    terminal_id: Option<String>,
    command: Option<String>,
    cwd: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    terminal::open_terminal(
        &conn,
        terminal_id.as_deref(),
        command.as_deref(),
        cwd.as_deref(),
    )
}

#[tauri::command]
pub async fn switch_save_preferred_terminal(terminal_id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    terminal::save_preferred_terminal(&conn, &terminal_id)
}

#[tauri::command]
pub async fn switch_skills_list_repos() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    skills_hub::list_skill_repos(&conn)
}

#[tauri::command]
pub async fn switch_skills_save_repos(repos: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    skills_hub::save_skill_repos(&conn, &repos)
}

#[tauri::command]
pub async fn switch_skills_browse_repo(
    owner: String,
    repo: String,
    branch: Option<String>,
    subpath: Option<String>,
) -> Result<Value, String> {
    skills_hub::browse_skill_repo(
        &owner,
        &repo,
        branch.as_deref().unwrap_or("main"),
        subpath.as_deref().unwrap_or(""),
    )
    .await
}

#[tauri::command]
pub async fn switch_skills_install_repo_skill(
    owner: String,
    repo: String,
    branch: Option<String>,
    skill_dir: String,
    enabled_apps: Option<Vec<String>>,
) -> Result<Value, String> {
    skills_hub::install_repo_skill(
        &owner,
        &repo,
        branch.as_deref().unwrap_or("main"),
        &skill_dir,
        &enabled_apps.unwrap_or_default(),
    )
    .await
}

#[tauri::command]
pub async fn switch_skills_install_zip(
    filename: String,
    zip_base64: String,
    enabled_apps: Option<Vec<String>>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    skills_hub::install_zip_skills(
        &conn,
        &filename,
        &zip_base64,
        &enabled_apps.unwrap_or_default(),
    )
}

#[tauri::command]
pub async fn switch_accounts_list(service: Option<String>) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    accounts::list_accounts(&conn, service.as_deref())
}

#[tauri::command]
pub async fn switch_accounts_capture(
    service: String,
    label: Option<String>,
    notes: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    accounts::capture_current_account(
        &conn,
        &service,
        label.as_deref().unwrap_or(""),
        notes.as_deref().unwrap_or(""),
    )
}

#[tauri::command]
pub async fn switch_accounts_save(account: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    accounts::save_account(&conn, &account)
}

#[tauri::command]
pub async fn switch_accounts_activate(app: AppHandle, id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let res = accounts::activate_account(&conn, &id)?;
    refresh_tray_best_effort(&app);
    Ok(res)
}

#[tauri::command]
pub async fn switch_accounts_delete(id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    accounts::delete_account_in(&conn, &id)
}

#[tauri::command]
pub async fn switch_get_lightweight_mode() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    let enabled = read_lightweight_mode_conn(&conn)?;
    sync_lightweight_mode_cache(enabled);
    Ok(json!({ "enabled": enabled, "supported": true }))
}

#[tauri::command]
pub async fn switch_set_lightweight_mode(app: AppHandle, enabled: bool) -> Result<Value, String> {
    set_lightweight_mode_state(Some(&app), enabled)
}

// === Milestone 6: 离线会话全工具用量汇总 ===

#[tauri::command]
pub async fn switch_usage_rollup_query(
    source: Option<String>,
    days: Option<i64>,
    app_id: Option<String>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    db::query_usage_rollup_conn(
        &conn,
        days.unwrap_or(14),
        source.as_deref().unwrap_or("auto"),
        app_id.as_deref(),
    )
}

#[tauri::command]
pub async fn switch_usage_rollup_refresh(force: Option<bool>) -> Result<Value, String> {
    let home = default_home_dir();
    let force_scan = force.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let conn = db::open_default_db()?;
        sessions::refresh_session_usage_rollup_in(&conn, &home, force_scan)
    })
    .await
    .map_err(|e| format!("会话用量扫描任务中断: {e}"))?
}

// === Milestone 7: 声明式多开实例工作区与 Windows WSL2 配置同步 ===

#[tauri::command]
pub async fn switch_instances_list(app_id: Option<String>) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || instances::list_instances(app_id.as_deref()))
        .await
        .map_err(|e| format!("查询多开实例失败: {e}"))?
}

#[tauri::command]
pub async fn switch_instance_save(input: instances::SaveInstanceInput) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || instances::save_instance(&input))
        .await
        .map_err(|e| format!("保存多开实例失败: {e}"))?
}

#[tauri::command]
pub async fn switch_instance_delete(
    id: String,
    delete_profile_dir: Option<bool>,
) -> Result<Value, String> {
    let clean_dir = delete_profile_dir.unwrap_or(false);
    tokio::task::spawn_blocking(move || instances::delete_instance(&id, clean_dir))
        .await
        .map_err(|e| format!("删除多开实例失败: {e}"))?
}

#[tauri::command]
pub async fn switch_instance_launch(id: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || instances::launch_instance(&id))
        .await
        .map_err(|e| format!("启动多开实例失败: {e}"))?
}

#[tauri::command]
pub async fn switch_instance_stop(id: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || instances::stop_instance(&id))
        .await
        .map_err(|e| format!("停止多开实例失败: {e}"))?
}

#[tauri::command]
pub async fn switch_instance_status(id: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || instances::instance_status(&id))
        .await
        .map_err(|e| format!("查询多开实例状态失败: {e}"))?
}

#[tauri::command]
pub async fn switch_wsl_list_distros() -> Result<Value, String> {
    tokio::task::spawn_blocking(wsl::wsl_list_distros)
        .await
        .map_err(|e| format!("枚举 WSL 发行版失败: {e}"))?
}

#[tauri::command]
pub async fn switch_wsl_plan_sync(
    distro: String,
    app_ids: Option<Vec<String>>,
) -> Result<Value, String> {
    let apps = app_ids.unwrap_or_default();
    tokio::task::spawn_blocking(move || wsl::wsl_plan_sync(&distro, &apps))
        .await
        .map_err(|e| format!("规划 WSL 同步失败: {e}"))?
}

#[tauri::command]
pub async fn switch_wsl_apply_sync(
    distro: String,
    app_ids: Option<Vec<String>>,
) -> Result<Value, String> {
    let apps = app_ids.unwrap_or_default();
    tokio::task::spawn_blocking(move || wsl::wsl_apply_sync(&distro, &apps))
        .await
        .map_err(|e| format!("执行 WSL 同步失败: {e}"))?
}

// === Milestone 8: Vault、官方账号额度检测与 30 天回收站 ===

#[tauri::command]
pub async fn switch_accounts_refresh_quota(id: String) -> Result<Value, String> {
    quota::refresh_account_quota(&id).await
}

#[tauri::command]
pub async fn switch_accounts_update_meta(payload: Value) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    accounts::update_account_meta_in(&conn, &payload)
}

#[tauri::command]
pub async fn switch_recycle_list() -> Result<Value, String> {
    let conn = db::open_default_db()?;
    Ok(json!({ "items": db::list_recycle_bin_conn(&conn)? }))
}

#[tauri::command]
pub async fn switch_recycle_restore(id: String) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    db::restore_recycle_item_conn(&conn, &id)
}

#[tauri::command]
pub async fn switch_recycle_purge(
    id: Option<String>,
    expired_only: Option<bool>,
    all: Option<bool>,
) -> Result<Value, String> {
    let conn = db::open_default_db()?;
    db::purge_recycle_bin_conn(
        &conn,
        id.as_deref(),
        expired_only.unwrap_or(false),
        all.unwrap_or(false),
    )
}

// === Milestone 9: CLI 与标准 Stdio MCP 集成桥接 ===

#[tauri::command]
pub async fn switch_cli_integration_status() -> Result<Value, String> {
    tokio::task::spawn_blocking(cli_bridge::get_cli_integration_status)
        .await
        .map_err(|e| format!("查询 CLI/MCP 状态失败: {e}"))?
}

#[tauri::command]
pub async fn switch_cli_install_integration(
    app_ids: Option<Vec<String>>,
    allow_writes: Option<bool>,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || cli_bridge::install_cli_integration(app_ids, allow_writes))
        .await
        .map_err(|e| format!("安装 CLI/MCP 集成失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lightweight_mode_meta_supports_bool_and_object_formats() {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-switch-lw-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = db::open_db_at(&dir).unwrap();

        // 默认关闭
        assert!(!read_lightweight_mode_conn(&conn).unwrap());

        // 支持布尔值与对象两种持久化格式
        db::set_meta_json_conn(&conn, LIGHTWEIGHT_MODE_META_KEY, &json!(true)).unwrap();
        assert!(read_lightweight_mode_conn(&conn).unwrap());

        db::set_meta_json_conn(
            &conn,
            LIGHTWEIGHT_MODE_META_KEY,
            &json!({ "enabled": false }),
        )
        .unwrap();
        assert!(!read_lightweight_mode_conn(&conn).unwrap());

        db::set_meta_json_conn(
            &conn,
            LIGHTWEIGHT_MODE_META_KEY,
            &json!({ "enabled": true }),
        )
        .unwrap();
        assert!(read_lightweight_mode_conn(&conn).unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
