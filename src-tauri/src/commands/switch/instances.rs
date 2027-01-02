//! 声明式多开实例工作区引擎（Rust 桌面端）
//!
//! 为具备 `instanceSpec` 的 15 款 AI CLI / IDE 提供隔离配置目录、环境变量/参数隔离启动、
//! 渠道配置无污染物化（`plan_app_apply_with_custom_dir_in`）、运行态 PID 监测与安全清理。
//! 与 Node 端 `scripts/switch/instances.js` 保持完整行为与安全边界对齐。

use super::adapters::{find_binary_in, plan_app_apply_with_custom_dir_in, ApplyIntent};
use super::catalog::{canonical_app_id, find_catalog_app, resolve_app_paths};
use super::db::{
    delete_app_instance_conn, get_app_instance_conn, list_app_instances_conn, open_default_db,
    switch_dir_in, update_app_instance_runtime_conn, upsert_app_instance_conn, AppInstanceRecord,
};
use super::snapshot::write_text_atomic;
use super::terminal::open_terminal_with_env;
use rand::RngCore;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

const BLOCKED_INSTANCE_ENV: &[&str] = &[
    "PATH",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "NODE_OPTIONS",
    "PYTHONPATH",
    "COMSPEC",
    "PATHEXT",
    "WINDIR",
    "SYSTEMROOT",
];

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveInstanceInput {
    pub id: String,
    pub app_id: String,
    pub name: String,
    pub profile_dir: String,
    pub provider_id: String,
    pub model_id: String,
    pub route_mode: String,
    pub extra_args: Vec<String>,
    pub extra_env: BTreeMap<String, String>,
    pub launch_mode: String,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceView {
    pub id: String,
    pub app_id: String,
    pub name: String,
    pub profile_dir: String,
    pub provider_id: String,
    pub model_id: String,
    pub route_mode: String,
    pub extra_args: Vec<String>,
    pub extra_env: BTreeMap<String, String>,
    pub launch_mode: String,
    pub pinned: bool,
    pub last_pid: i64,
    pub last_started_at: String,
    pub updated_at: String,
    pub running: bool,
    pub instance_kind: String,
    pub env_var: String,
    pub flag: String,
}

fn default_home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(up) = std::env::var("USERPROFILE") {
            let t = up.trim();
            if !t.is_empty() {
                return PathBuf::from(t);
            }
        }
    }
    dirs::home_dir().unwrap_or_default()
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn gen_instance_id() -> String {
    let mut bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("inst-{hex}")
}

fn validate_instance_id(raw: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() {
        return Ok(gen_instance_id());
    }
    let valid_first = id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric());
    let valid_rest = id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid_first || !valid_rest {
        return Err("实例 ID 仅支持 1~64 位字母、数字、连字符或下划线".into());
    }
    Ok(id.to_string())
}

pub fn validate_instance_env(
    raw: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    let mut clean = BTreeMap::new();
    for (raw_k, raw_v) in raw {
        let k = raw_k.trim();
        let mut chars = k.chars();
        let ok_first = chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
        let ok_rest = chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !ok_first || !ok_rest {
            return Err(format!("非法环境变量名: {k}"));
        }
        if BLOCKED_INSTANCE_ENV
            .iter()
            .any(|b| b.eq_ignore_ascii_case(k))
        {
            return Err(format!(
                "出于安全限制，禁止在多开实例中覆盖系统环境变量: {k}"
            ));
        }
        if raw_v.contains('\0') {
            return Err(format!("环境变量 {k} 包含非法空字符"));
        }
        let val: String = raw_v
            .chars()
            .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
            .collect();
        clean.insert(k.to_string(), val);
    }
    Ok(clean)
}

pub fn validate_instance_args(raw: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for item in raw {
        let arg = item.trim();
        if arg.is_empty() {
            continue;
        }
        if arg.contains('\0') || arg.contains('\r') || arg.contains('\n') {
            return Err("启动参数不能包含控制字符或换行符".into());
        }
        out.push(arg.to_string());
    }
    Ok(out)
}

fn validate_profile_dir(raw: &str, default_dir: &Path) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(default_dir.to_path_buf());
    }
    if trimmed.contains('\0') {
        return Err("实例配置目录路径包含非法字符".into());
    }
    let p = PathBuf::from(trimmed);
    if !p.is_absolute() {
        return Err("自定义实例目录必须为绝对路径".into());
    }
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("实例配置目录不允许包含 `..` 路径跳转".into());
    }
    Ok(p)
}

fn instances_app_root(openclaw_dir: &Path, app_id: &str) -> PathBuf {
    switch_dir_in(openclaw_dir).join("instances").join(app_id)
}

fn canonical_contains(parent: &Path, child: &Path) -> bool {
    let Ok(canon_parent) = std::fs::canonicalize(parent) else {
        return false;
    };
    let Ok(canon_child) = std::fs::canonicalize(child) else {
        return false;
    };
    canon_child.starts_with(&canon_parent) && canon_child != canon_parent
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = stack.last() {
                    if matches!(last, Component::Normal(_)) {
                        stack.pop();
                    }
                }
            }
            other => stack.push(other),
        }
    }
    stack.into_iter().collect()
}

fn effective_custom_config_dir(app_id: &str, profile_dir: &Path) -> PathBuf {
    if app_id == "gemini-cli" {
        profile_dir.join(".gemini")
    } else {
        profile_dir.to_path_buf()
    }
}

fn materialize_instance_config_in(
    conn: &Connection,
    rec: &AppInstanceRecord,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Vec<String>, String> {
    let meta = find_catalog_app(&rec.app_id).ok_or_else(|| format!("未知应用: {}", rec.app_id))?;
    let profile_path = PathBuf::from(&rec.profile_dir);
    std::fs::create_dir_all(&profile_path).map_err(|e| format!("创建实例隔离目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&profile_path, std::fs::Permissions::from_mode(0o700));
    }

    if rec.provider_id.trim().is_empty() || !meta.capabilities.provider {
        return Ok(Vec::new());
    }

    let target_cfg_dir = effective_custom_config_dir(&meta.id, &profile_path);
    std::fs::create_dir_all(&target_cfg_dir).map_err(|e| format!("创建实例子配置目录失败: {e}"))?;

    let intent = ApplyIntent {
        app_id: meta.id.clone(),
        route_mode: rec.route_mode.clone(),
        provider_id: rec.provider_id.clone(),
        model_id: rec.model_id.clone(),
        tier_models: Value::Null,
        failover_chain: None,
        failover_enabled: None,
        official_fallback: None,
    };
    let cfg_dir_str = target_cfg_dir.to_string_lossy().into_owned();
    let plan = plan_app_apply_with_custom_dir_in(
        conn,
        &intent,
        home_dir,
        openclaw_dir,
        None,
        Some(&cfg_dir_str),
    )?;

    let lex_root = normalize_lexical(&profile_path);
    let mut written = Vec::new();
    for file in &plan.files {
        let p = PathBuf::from(&file.path);
        let lex_file = normalize_lexical(&p);
        if !lex_file.starts_with(&lex_root) {
            return Err(format!(
                "安全拦截：实例配置路径越界（{} 超出 {}）",
                file.path, rec.profile_dir
            ));
        }
        write_text_atomic(&p, &file.after, true)?;
        written.push(file.path.clone());
    }
    Ok(written)
}

pub fn is_pid_running(pid: i64) -> bool {
    if pid <= 1 {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let filter = format!("PID eq {pid}");
        let Ok(out) = Command::new("tasklist")
            .args(["/FI", &filter, "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let pid_str = pid.to_string();
        text.lines()
            .any(|line| line.split_whitespace().any(|tok| tok == pid_str))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

fn terminate_pid(pid: i64) -> Result<bool, String> {
    if pid <= 1 {
        return Ok(false);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let out = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("停止实例进程失败: {e}"))?;
        Ok(out.status.success())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let out = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map_err(|e| format!("停止实例进程失败: {e}"))?;
        Ok(out.status.success())
    }
}

fn build_instance_view(rec: AppInstanceRecord, running: bool) -> InstanceView {
    let spec = find_catalog_app(&rec.app_id)
        .and_then(|m| m.instance_spec.clone())
        .unwrap_or_default();
    InstanceView {
        id: rec.id,
        app_id: rec.app_id,
        name: rec.name,
        profile_dir: rec.profile_dir,
        provider_id: rec.provider_id,
        model_id: rec.model_id,
        route_mode: rec.route_mode,
        extra_args: rec.extra_args,
        extra_env: rec.extra_env,
        launch_mode: rec.launch_mode,
        pinned: rec.pinned,
        last_pid: rec.last_pid,
        last_started_at: rec.last_started_at,
        updated_at: rec.updated_at,
        running,
        instance_kind: spec.kind,
        env_var: spec.env_var,
        flag: spec.flag,
    }
}

pub fn list_instances_in(conn: &Connection, app_id: Option<&str>) -> Result<Value, String> {
    let filter = app_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(canonical_app_id);
    let rows = list_app_instances_conn(conn, filter)?;
    let mut views = Vec::with_capacity(rows.len());
    for mut rec in rows {
        let running = is_pid_running(rec.last_pid);
        if rec.last_pid > 0 && !running {
            let _ = update_app_instance_runtime_conn(conn, &rec.id, 0, "");
            rec.last_pid = 0;
        }
        views.push(build_instance_view(rec, running));
    }
    Ok(json!({ "instances": views }))
}

pub fn list_instances(app_id: Option<&str>) -> Result<Value, String> {
    let conn = open_default_db()?;
    list_instances_in(&conn, app_id)
}

pub fn save_instance_in(
    conn: &Connection,
    input: &SaveInstanceInput,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let app_id = canonical_app_id(&input.app_id);
    let meta = find_catalog_app(app_id).ok_or_else(|| format!("未知工具: {}", input.app_id))?;
    let spec = meta
        .instance_spec
        .as_ref()
        .ok_or_else(|| format!("{} 暂不支持声明式多开隔离", meta.name))?;

    let id = validate_instance_id(&input.id)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err("实例名称不能为空".into());
    }
    let existing = get_app_instance_conn(conn, &id)?;
    let default_dir = instances_app_root(openclaw_dir, app_id).join(&id);
    let profile_dir = validate_profile_dir(&input.profile_dir, &default_dir)?;
    let extra_env = validate_instance_env(&input.extra_env)?;
    let extra_args = validate_instance_args(&input.extra_args)?;

    let launch_mode = if input.launch_mode.trim() == "gui"
        || (input.launch_mode.trim().is_empty() && spec.kind == "user-data-dir")
    {
        "gui".to_string()
    } else {
        "terminal".to_string()
    };

    let rec = AppInstanceRecord {
        id: id.clone(),
        app_id: app_id.to_string(),
        name: name.to_string(),
        profile_dir: profile_dir.to_string_lossy().into_owned(),
        provider_id: input.provider_id.trim().to_string(),
        model_id: input.model_id.trim().to_string(),
        route_mode: if input.route_mode.trim().is_empty() {
            "direct".into()
        } else {
            input.route_mode.trim().to_string()
        },
        extra_args,
        extra_env,
        launch_mode,
        pinned: input.pinned,
        last_pid: existing.as_ref().map(|e| e.last_pid).unwrap_or(0),
        last_started_at: existing
            .as_ref()
            .map(|e| e.last_started_at.clone())
            .unwrap_or_default(),
        updated_at: now_iso(),
    };

    let written_files = materialize_instance_config_in(conn, &rec, home_dir, openclaw_dir)?;
    let saved = upsert_app_instance_conn(conn, &rec)?;
    let running = is_pid_running(saved.last_pid);
    Ok(json!({
        "ok": true,
        "instance": build_instance_view(saved, running),
        "materializedFiles": written_files,
    }))
}

pub fn save_instance(input: &SaveInstanceInput) -> Result<Value, String> {
    let conn = open_default_db()?;
    save_instance_in(
        &conn,
        input,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

pub fn delete_instance_in(
    conn: &Connection,
    id: &str,
    delete_profile_dir: bool,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let key = id.trim();
    if key.is_empty() {
        return Err("实例 ID 不能为空".into());
    }
    let existing =
        get_app_instance_conn(conn, key)?.ok_or_else(|| format!("未找到多开实例: {key}"))?;

    if delete_profile_dir {
        let sandbox_root = instances_app_root(openclaw_dir, &existing.app_id);
        let profile = PathBuf::from(&existing.profile_dir);
        if profile.exists() {
            if std::fs::symlink_metadata(&profile)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                return Err("安全拦截：拒绝删除符号链接多开目录".into());
            }
            if !sandbox_root.exists() || !canonical_contains(&sandbox_root, &profile) {
                return Err(format!(
                    "安全拦截：仅允许自动删除受管沙盒目录（{}）内的隔离目录",
                    sandbox_root.display()
                ));
            }
            std::fs::remove_dir_all(&profile).map_err(|e| format!("清理实例隔离目录失败: {e}"))?;
        }
    }

    if existing.last_pid > 1 && is_pid_running(existing.last_pid) {
        let _ = terminate_pid(existing.last_pid);
    }

    let deleted = delete_app_instance_conn(conn, key)?;
    Ok(json!({
        "ok": deleted,
        "id": key,
        "deletedProfileDir": delete_profile_dir,
    }))
}

pub fn delete_instance(id: &str, delete_profile_dir: bool) -> Result<Value, String> {
    let conn = open_default_db()?;
    delete_instance_in(
        &conn,
        id,
        delete_profile_dir,
        &crate::commands::openclaw_dir(),
    )
}

fn validate_shell_arg_tokens(args: &[String]) -> Result<(), String> {
    const FORBIDDEN_SNIPPETS: &[&str] =
        &[";", "&&", "||", "|", "`", "$(", ">", "<", "\r", "\n", "\0"];
    for a in args {
        if FORBIDDEN_SNIPPETS.iter().any(|s| a.contains(s)) {
            return Err(format!("终端模式启动参数包含不允许的元字符: {a}"));
        }
    }
    Ok(())
}

fn quote_cli_arg_for_shell(s: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        if s.chars()
            .any(|c| c.is_whitespace() || c == '\'' || c == '"')
        {
            format!("'{}'", s.replace('\'', "''"))
        } else {
            s.to_string()
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

pub fn launch_instance_in(
    conn: &Connection,
    id: &str,
    home_dir: &Path,
    openclaw_dir: &Path,
) -> Result<Value, String> {
    let key = id.trim();
    let rec = get_app_instance_conn(conn, key)?.ok_or_else(|| format!("未找到多开实例: {key}"))?;
    let meta = find_catalog_app(&rec.app_id).ok_or_else(|| format!("未知工具: {}", rec.app_id))?;
    let spec = meta
        .instance_spec
        .as_ref()
        .ok_or_else(|| format!("{} 不支持多开启动", meta.name))?;

    materialize_instance_config_in(conn, &rec, home_dir, openclaw_dir)?;

    let safe_env = validate_instance_env(&rec.extra_env)?;
    let safe_args = validate_instance_args(&rec.extra_args)?;
    let started_at = now_iso();

    let launched_pid: i64 = if spec.kind == "user-data-dir" {
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, None)?;
        let exe_candidate = paths
            .launch_path
            .as_ref()
            .filter(|p| p.exists())
            .map(|p| p.to_string_lossy().into_owned())
            .or_else(|| {
                if !meta.binary.is_empty() {
                    find_binary_in(&meta.binary, home_dir)
                } else {
                    None
                }
            })
            .ok_or_else(|| format!("未检测到 {} 客户端可执行文件，请先安装", meta.name))?;

        let flag = if spec.flag.trim().is_empty() {
            "--user-data-dir"
        } else {
            spec.flag.trim()
        };

        #[cfg(target_os = "macos")]
        let child = {
            if exe_candidate.ends_with(".app") {
                let mut c = Command::new("open");
                c.args(["-n", "-a", &exe_candidate, "--args", flag, &rec.profile_dir]);
                c.args(&safe_args);
                c.envs(&safe_env);
                c.stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                c.spawn()
                    .map_err(|e| format!("启动 {} 实例失败: {e}", meta.name))?
            } else {
                let mut c = Command::new(&exe_candidate);
                c.args([flag, &rec.profile_dir]);
                c.args(&safe_args);
                c.envs(&safe_env);
                c.stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                c.spawn()
                    .map_err(|e| format!("启动 {} 实例失败: {e}", meta.name))?
            }
        };
        #[cfg(target_os = "windows")]
        let child = {
            use std::os::windows::process::CommandExt;
            let mut c = Command::new(&exe_candidate);
            c.args([flag, &rec.profile_dir]);
            c.args(&safe_args);
            c.envs(&safe_env);
            c.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x00000200);
            c.spawn()
                .map_err(|e| format!("启动 {} 实例失败: {e}", meta.name))?
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let child = {
            let mut c = Command::new(&exe_candidate);
            c.args([flag, &rec.profile_dir]);
            c.args(&safe_args);
            c.envs(&safe_env);
            c.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            c.spawn()
                .map_err(|e| format!("启动 {} 实例失败: {e}", meta.name))?
        };
        i64::from(child.id())
    } else {
        validate_shell_arg_tokens(&safe_args)?;
        let mut launch_env = BTreeMap::new();
        if !spec.env_var.trim().is_empty() {
            launch_env.insert(spec.env_var.trim().to_string(), rec.profile_dir.clone());
        }
        if meta.id == "opencode" {
            launch_env.insert("OPENCODE_CONFIG_DIR".into(), rec.profile_dir.clone());
            launch_env.insert("XDG_CONFIG_HOME".into(), rec.profile_dir.clone());
        }
        for (k, v) in safe_env {
            launch_env.insert(k, v);
        }

        let bin = if meta.binary.trim().is_empty() {
            meta.id.clone()
        } else {
            meta.binary.trim().to_string()
        };
        let mut parts = vec![bin];
        for arg in &safe_args {
            parts.push(quote_cli_arg_for_shell(arg));
        }
        let cmd_str = parts.join(" ");
        let term_res = open_terminal_with_env(
            conn,
            None,
            Some(&cmd_str),
            Some(&rec.profile_dir),
            &launch_env,
        )?;
        term_res.get("pid").and_then(Value::as_i64).unwrap_or(0)
    };

    let _ = update_app_instance_runtime_conn(conn, &rec.id, launched_pid, &started_at)?;
    let updated = get_app_instance_conn(conn, &rec.id)?.unwrap_or(rec);
    let running = is_pid_running(updated.last_pid);
    Ok(json!({
        "ok": true,
        "pid": launched_pid,
        "instance": build_instance_view(updated, running),
    }))
}

pub fn launch_instance(id: &str) -> Result<Value, String> {
    let conn = open_default_db()?;
    launch_instance_in(
        &conn,
        id,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
    )
}

pub fn stop_instance_in(conn: &Connection, id: &str) -> Result<Value, String> {
    let key = id.trim();
    let rec = get_app_instance_conn(conn, key)?.ok_or_else(|| format!("未找到多开实例: {key}"))?;
    let pid = rec.last_pid;
    if pid <= 1 {
        let _ = update_app_instance_runtime_conn(conn, key, 0, "");
        return Ok(json!({
            "ok": true,
            "id": key,
            "stopped": false,
            "pid": 0,
        }));
    }
    let stopped = if is_pid_running(pid) {
        terminate_pid(pid)?
    } else {
        false
    };
    let _ = update_app_instance_runtime_conn(conn, key, 0, "");
    Ok(json!({
        "ok": true,
        "id": key,
        "stopped": stopped,
        "pid": pid,
    }))
}

pub fn stop_instance(id: &str) -> Result<Value, String> {
    let conn = open_default_db()?;
    stop_instance_in(&conn, id)
}

pub fn instance_status_in(conn: &Connection, id: &str) -> Result<Value, String> {
    let key = id.trim();
    let mut rec =
        get_app_instance_conn(conn, key)?.ok_or_else(|| format!("未找到多开实例: {key}"))?;
    let running = is_pid_running(rec.last_pid);
    if rec.last_pid > 0 && !running {
        let _ = update_app_instance_runtime_conn(conn, key, 0, "");
        rec.last_pid = 0;
    }
    Ok(json!({
        "id": rec.id,
        "appId": rec.app_id,
        "running": running,
        "pid": rec.last_pid,
        "lastStartedAt": rec.last_started_at,
        "profileDir": rec.profile_dir,
    }))
}

pub fn instance_status(id: &str) -> Result<Value, String> {
    let conn = open_default_db()?;
    instance_status_in(&conn, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{open_db_at, upsert_provider_conn, ProviderRecord};

    fn temp_dirs(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-inst-{tag}-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let home = root.join("home");
        let openclaw = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw).unwrap();
        (root, home, openclaw)
    }

    #[test]
    fn saves_materializes_isolated_config_without_host_pollution_and_guards_security() {
        let (root, home, openclaw) = temp_dirs("core");
        let conn = open_db_at(&openclaw).unwrap();

        upsert_provider_conn(
            &conn,
            &ProviderRecord {
                id: "prov-work".into(),
                name: "Work Provider".into(),
                protocol: "anthropic-messages".into(),
                base_url: "https://api.example.com/v1".into(),
                api_key: "sk-ant-isolated-test-key".into(),
                default_model: "claude-sonnet-4".into(),
                models: vec![json!({ "id": "claude-sonnet-4" })],
                enabled: true,
                ..Default::default()
            },
        )
        .unwrap();

        // 1. 拒绝危险或非法环境变量
        let mut bad_env = BTreeMap::new();
        bad_env.insert("LD_PRELOAD".into(), "/tmp/evil.so".into());
        assert!(validate_instance_env(&bad_env).is_err());

        let mut invalid_key_env = BTreeMap::new();
        invalid_key_env.insert("123BAD".into(), "x".into());
        assert!(validate_instance_env(&invalid_key_env).is_err());

        // 2. 创建并物化 Claude Code 多开实例：不得污染宿主 ~/.claude/settings.json
        let saved = save_instance_in(
            &conn,
            &SaveInstanceInput {
                id: "work-1".into(),
                app_id: "claude-code".into(),
                name: "工作账号".into(),
                profile_dir: String::new(),
                provider_id: "prov-work".into(),
                model_id: "claude-sonnet-4".into(),
                route_mode: "direct".into(),
                extra_args: vec!["--verbose".into()],
                extra_env: BTreeMap::from([("CUSTOM_TAG".into(), "work".into())]),
                launch_mode: "terminal".into(),
                pinned: true,
            },
            &home,
            &openclaw,
        )
        .unwrap();
        assert_eq!(saved["ok"], true);
        let pdir = PathBuf::from(saved["instance"]["profileDir"].as_str().unwrap());
        assert!(pdir.join("settings.json").is_file());
        assert!(!home.join(".claude").join("settings.json").exists());

        // 3. stop_instance 对 pid <= 1 安全无副作用
        let st_res = stop_instance_in(&conn, "work-1").unwrap();
        assert_eq!(st_res["stopped"], false);
        assert!(!is_pid_running(0));
        assert!(!is_pid_running(1));
        assert!(!is_pid_running(-1));

        // 4. 越界目录拒绝删除
        let outside = root.join("outside-dir");
        std::fs::create_dir_all(&outside).unwrap();
        let ext_res = save_instance_in(
            &conn,
            &SaveInstanceInput {
                id: "ext-1".into(),
                app_id: "codex".into(),
                name: "外部目录".into(),
                profile_dir: outside.to_string_lossy().into_owned(),
                ..Default::default()
            },
            &home,
            &openclaw,
        )
        .unwrap();
        assert_eq!(ext_res["ok"], true);
        assert!(delete_instance_in(&conn, "ext-1", true, &openclaw).is_err());
        assert!(outside.exists());

        // 5. 沙盒内目录允许清理删除
        let del_ok = delete_instance_in(&conn, "work-1", true, &openclaw).unwrap();
        assert_eq!(del_ok["ok"], true);
        assert!(!pdir.exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
