//! 应用生命周期管理（Rust 桌面端）：安装 / 升级 / 重装 / 卸载
//!
//! 与 Node 端 `scripts/switch/lifecycle.js` 逐行对等：
//! 1. 包名只来自嵌入的静态 `app-catalog.json`（installPkg），绝不接受调用方传入的任意字符串；
//! 2. 先用纯函数 `build_lifecycle_plan` 生成「步骤清单」，再由执行器逐步运行（测试只验证清单，绝不真装）；
//! 3. 所有生命周期操作经同一把异步锁串行执行，杜绝双击或并发导致的全局目录竞争；
//! 4. 只动包管理器，永不删除用户配置目录（~/.claude、~/.codex、~/.openclaw 等）。

use super::adapters::{
    clear_version_cache, extract_semver, find_binary_in, probe_succeeds,
    read_version_fast_with_timeout,
};
pub use super::catalog::detect_install_source;
use super::catalog::{app_catalog, find_catalog_app, CatalogApp, InstallMethod};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const OUTPUT_LIMIT: usize = 64 * 1024;
const RUNNER_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const POST_LIFECYCLE_VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const STEP_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
const STEP_HARD_TIMEOUT: Duration = Duration::from_secs(600);
const PIP_RUNNERS: [&str; 4] = ["uv", "python3", "python", "py"];
const PROGRESS_TTL_MS: i64 = 60_000;
const PROGRESS_MAX_ENTRIES: usize = 16;
const PROGRESS_MAX_LOGS: usize = 30;
const PROGRESS_MAX_LINE_CHARS: usize = 500;

#[derive(Debug, Clone)]
pub struct LifecycleTaskProgress {
    pub id: String,
    pub app_id: String,
    pub app_name: String,
    pub action: String,
    pub status: String,
    pub phase: String,
    pub percent: u8,
    pub base_percent: u8,
    pub step_label: String,
    pub recent_logs: VecDeque<String>,
    pub started_at: String,
    pub updated_at: String,
    pub finished_at: String,
    pub started_at_ms: i64,
    pub phase_started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    pub error: String,
}

static PROGRESS_STORE: OnceLock<Mutex<VecDeque<LifecycleTaskProgress>>> = OnceLock::new();
static PROGRESS_SEQ: AtomicU64 = AtomicU64::new(0);

fn progress_store() -> &'static Mutex<VecDeque<LifecycleTaskProgress>> {
    PROGRESS_STORE.get_or_init(|| Mutex::new(VecDeque::with_capacity(PROGRESS_MAX_ENTRIES)))
}

fn now_epoch_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn epoch_ms_to_iso(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// 剥离 ANSI CSI/OSC 转义序列（与 Node 端 `stripAnsi` 对等）
pub fn strip_ansi(raw: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
            .expect("ANSI 清理正则无效")
    });
    re.replace_all(raw, "").into_owned()
}

fn prune_progress_locked(queue: &mut VecDeque<LifecycleTaskProgress>, now_ms: i64) {
    queue.retain(|t| match t.finished_at_ms {
        Some(fin) => now_ms.saturating_sub(fin) <= PROGRESS_TTL_MS,
        None => true,
    });
}

fn create_progress_task_at(
    app_id: &str,
    app_name: &str,
    action: LifecycleAction,
    now_ms: i64,
) -> String {
    let seq = PROGRESS_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let id = format!("lc-{now_ms}-{seq}");
    let iso = epoch_ms_to_iso(now_ms);
    let task = LifecycleTaskProgress {
        id: id.clone(),
        app_id: app_id.to_string(),
        app_name: if app_name.is_empty() {
            app_id.to_string()
        } else {
            app_name.to_string()
        },
        action: action.as_str().to_string(),
        status: "queued".to_string(),
        phase: "queued".to_string(),
        percent: 3,
        base_percent: 3,
        step_label: "正在排队等待前序操作完成…".to_string(),
        recent_logs: VecDeque::with_capacity(PROGRESS_MAX_LOGS),
        started_at: iso.clone(),
        updated_at: iso,
        finished_at: String::new(),
        started_at_ms: now_ms,
        phase_started_at_ms: now_ms,
        finished_at_ms: None,
        error: String::new(),
    };
    if let Ok(mut guard) = progress_store().lock() {
        prune_progress_locked(&mut guard, now_ms);
        while guard.len() >= PROGRESS_MAX_ENTRIES {
            if let Some(pos) = guard.iter().position(|t| t.finished_at_ms.is_some()) {
                guard.remove(pos);
            } else {
                guard.pop_front();
            }
        }
        guard.push_back(task);
    }
    id
}

fn set_progress_phase_at(
    task_id: &str,
    status: &str,
    phase: &str,
    percent: u8,
    base_percent: u8,
    step_label: &str,
    now_ms: i64,
) {
    if let Ok(mut guard) = progress_store().lock() {
        if let Some(task) = guard.iter_mut().find(|t| t.id == task_id) {
            if !status.is_empty() {
                task.status = status.to_string();
            }
            if !phase.is_empty() && task.phase != phase {
                task.phase = phase.to_string();
                task.phase_started_at_ms = now_ms;
            }
            task.base_percent = task.base_percent.max(base_percent);
            task.percent = task.percent.max(percent.min(100));
            if !step_label.is_empty() {
                task.step_label = step_label.to_string();
            }
            task.updated_at = epoch_ms_to_iso(now_ms);
        }
    }
}

fn apply_output_milestone(task: &mut LifecycleTaskProgress, clean_line: &str, now_ms: i64) {
    if task.status != "running" {
        return;
    }
    if !matches!(
        task.phase.as_str(),
        "downloading" | "installing" | "uninstalling"
    ) {
        return;
    }
    let lower = clean_line.to_ascii_lowercase();
    let mut next_phase: Option<&str> = None;
    let mut target_pct: Option<u8> = None;
    let mut label: Option<&str> = None;

    if task.phase == "uninstalling" {
        if lower.contains("removed ")
            || lower.contains("uninstalled ")
            || lower.contains("successfully uninstalled")
        {
            target_pct = Some(if task.action == "uninstall" { 78 } else { 28 });
            label = Some("正在清理旧版本文件…");
        }
    } else if lower.contains("idealtree") {
        next_phase = Some("downloading");
        target_pct = Some(36);
        label = Some("正在解析 npm 依赖树…");
    } else if lower.contains("reify") || lower.contains("http fetch") {
        next_phase = Some("downloading");
        target_pct = Some(52);
        label = Some("正在下载并解压 npm 依赖包…");
    } else if lower.contains("added ") || lower.contains("changed ") || lower.contains("up to date")
    {
        next_phase = Some("installing");
        target_pct = Some(82);
        label = Some("正在完成 npm 包安装与链接…");
    } else if lower.contains("resolved ") {
        next_phase = Some("downloading");
        target_pct = Some(38);
        label = Some("正在解析 Python 依赖…");
    } else if lower.contains("downloading ") {
        next_phase = Some("downloading");
        target_pct = Some(55);
        label = Some("正在下载依赖包…");
    } else if lower.contains("prepared ") {
        next_phase = Some("installing");
        target_pct = Some(68);
        label = Some("正在准备构建环境…");
    } else if lower.contains("installed ") {
        next_phase = Some("installing");
        target_pct = Some(84);
        label = Some("正在完成工具安装与环境配置…");
    } else if lower.contains("collecting ") {
        next_phase = Some("downloading");
        target_pct = Some(38);
        label = Some("正在收集依赖包…");
    } else if lower.contains("building wheel") || lower.contains("preparing metadata") {
        next_phase = Some("installing");
        target_pct = Some(66);
        label = Some("正在编译构建依赖包…");
    } else if lower.contains("installing collected") {
        next_phase = Some("installing");
        target_pct = Some(76);
        label = Some("正在安装已下载的依赖包…");
    } else if lower.contains("successfully installed") {
        next_phase = Some("installing");
        target_pct = Some(84);
        label = Some("正在完成工具安装…");
    }

    if let Some(p) = next_phase {
        if task.phase != p {
            task.phase = p.to_string();
        }
    }
    if let Some(pct) = target_pct {
        task.percent = task.percent.max(pct.min(84));
    }
    if let Some(lbl) = label {
        task.step_label = lbl.to_string();
    }
    task.updated_at = epoch_ms_to_iso(now_ms);
}

pub fn append_progress_log_lines(task_id: &str, raw: &str) {
    append_progress_log_lines_at(task_id, raw, now_epoch_ms());
}

fn append_progress_log_lines_at(task_id: &str, raw: &str, now_ms: i64) {
    if task_id.is_empty() || raw.is_empty() {
        return;
    }
    let cleaned = strip_ansi(raw);
    let mut lines: Vec<String> = Vec::new();
    for part in cleaned.split(['\n', '\r']) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clipped: String = trimmed.chars().take(PROGRESS_MAX_LINE_CHARS).collect();
        lines.push(clipped);
    }
    if lines.is_empty() {
        return;
    }
    if let Ok(mut guard) = progress_store().lock() {
        if let Some(task) = guard.iter_mut().find(|t| t.id == task_id) {
            for line in lines {
                if task.recent_logs.len() >= PROGRESS_MAX_LOGS {
                    task.recent_logs.pop_front();
                }
                apply_output_milestone(task, &line, now_ms);
                task.recent_logs.push_back(line);
            }
            task.updated_at = epoch_ms_to_iso(now_ms);
        }
    }
}

fn finish_progress_task_at(task_id: &str, ok: bool, version: &str, error: &str, now_ms: i64) {
    if let Ok(mut guard) = progress_store().lock() {
        if let Some(task) = guard.iter_mut().find(|t| t.id == task_id) {
            let iso = epoch_ms_to_iso(now_ms);
            let action_lbl = match task.action.as_str() {
                "install" => "安装",
                "upgrade" => "升级",
                "reinstall" => "重新安装",
                "uninstall" => "卸载",
                other => other,
            };
            task.finished_at = iso.clone();
            task.finished_at_ms = Some(now_ms);
            task.updated_at = iso;
            if ok {
                task.status = "done".to_string();
                task.phase = "done".to_string();
                task.percent = 100;
                let clean_ver = version.trim().trim_start_matches(['v', 'V']);
                task.step_label = if clean_ver.is_empty() {
                    format!("{action_lbl}完成")
                } else {
                    format!("{action_lbl}完成（v{clean_ver}）")
                };
                task.error.clear();
            } else {
                task.status = "error".to_string();
                task.phase = "error".to_string();
                task.percent = task.percent.clamp(5, 99);
                task.step_label = format!("{action_lbl}失败");
                task.error = if error.is_empty() {
                    "未知错误".to_string()
                } else {
                    error.to_string()
                };
            }
        }
    }
}

/// 获取当前进行中与最近 60s 内已结束的生命周期任务快照（含单调平滑时间推进保底）
pub fn get_lifecycle_progress() -> Value {
    get_lifecycle_progress_at(now_epoch_ms())
}

pub fn get_lifecycle_progress_at(now_ms: i64) -> Value {
    let mut tasks_json = Vec::new();
    let mut active_count: usize = 0;
    if let Ok(mut guard) = progress_store().lock() {
        prune_progress_locked(&mut guard, now_ms);
        for t in guard.iter_mut() {
            let is_active = t.status == "queued" || t.status == "running";
            if is_active {
                active_count += 1;
            }
            if t.status == "running"
                && (t.phase == "downloading"
                    || t.phase == "installing"
                    || (t.phase == "uninstalling" && t.action == "uninstall"))
            {
                let elapsed_sec = ((now_ms - t.phase_started_at_ms).max(0) as f64) / 1000.0;
                let floor_pct = (i64::from(t.base_percent) + (elapsed_sec * 1.8).floor() as i64)
                    .clamp(0, 82) as u8;
                if floor_pct > t.percent {
                    t.percent = floor_pct;
                }
            }
            let elapsed_ms = match t.finished_at_ms {
                Some(fin) => (fin - t.started_at_ms).max(0),
                None => (now_ms - t.started_at_ms).max(0),
            };
            let logs: Vec<&String> = t.recent_logs.iter().collect();
            tasks_json.push(json!({
                "id": t.id,
                "appId": t.app_id,
                "appName": t.app_name,
                "action": t.action,
                "status": t.status,
                "phase": t.phase,
                "percent": t.percent,
                "stepLabel": t.step_label,
                "recentLogs": logs,
                "startedAt": t.started_at,
                "updatedAt": t.updated_at,
                "finishedAt": t.finished_at,
                "elapsedMs": elapsed_ms,
                "error": t.error,
            }));
        }
    }
    json!({
        "tasks": tasks_json,
        "activeCount": active_count,
    })
}

/// 生命周期操作成功后同步更新 `app_preferences.installed_at`
pub fn record_lifecycle_installed_at(
    conn: &rusqlite::Connection,
    app_id: &str,
    action: LifecycleAction,
    binary_path: &str,
) -> Result<(), String> {
    let id = app_id.trim();
    if id.is_empty() {
        return Ok(());
    }
    let default_visible = find_catalog_app(id)
        .map(|m| m.default_visible)
        .unwrap_or(true);
    let default_sort = app_catalog()
        .iter()
        .position(|m| m.id == id)
        .map(|i| (i as i64 + 1) * 10)
        .unwrap_or(100);
    match action {
        LifecycleAction::Install | LifecycleAction::Upgrade | LifecycleAction::Reinstall => {
            let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            super::db::set_app_installed_at_conn(conn, id, &now, default_visible, default_sort)?;
        }
        LifecycleAction::Uninstall => {
            if binary_path.trim().is_empty() {
                super::db::set_app_installed_at_conn(conn, id, "", default_visible, default_sort)?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleAction {
    Install,
    Upgrade,
    Reinstall,
    Uninstall,
}

impl LifecycleAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Upgrade => "upgrade",
            Self::Reinstall => "reinstall",
            Self::Uninstall => "uninstall",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Install => "安装",
            Self::Upgrade => "升级",
            Self::Reinstall => "重新安装",
            Self::Uninstall => "卸载",
        }
    }
}

/// 单个待执行步骤
/// - `tolerate_failure`：本步失败不中断（如重装前的预卸载）
/// - `only_if_prev_failed`：仅当上一步失败时才执行（如 uv tool upgrade 失败后回退 install --upgrade）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LifecycleStep {
    pub program: String,
    pub args: Vec<String>,
    pub tolerate_failure: bool,
    pub only_if_prev_failed: bool,
}

#[derive(Debug, Clone)]
pub struct LifecyclePlan {
    pub method: InstallMethod,
    pub package: String,
    pub spec: String,
    pub runner: String,
    pub steps: Vec<LifecycleStep>,
}

/// 单步执行结果
#[derive(Debug, Clone, Default)]
pub struct StepOutcome {
    pub ok: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

fn step(program: &str, args: &[&str]) -> LifecycleStep {
    LifecycleStep {
        program: program.to_string(),
        args: args.iter().map(|s| s.to_string()).collect(),
        tolerate_failure: false,
        only_if_prev_failed: false,
    }
}

fn tolerated(mut s: LifecycleStep) -> LifecycleStep {
    s.tolerate_failure = true;
    s
}

fn fallback(mut s: LifecycleStep) -> LifecycleStep {
    s.only_if_prev_failed = true;
    s
}

/// 自定义 npm 镜像仅接受 http(s)://主机[:端口][/路径]，拒绝空白、查询串与一切 shell 元字符
pub fn sanitize_npm_registry(raw: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$")
            .expect("npm 镜像校验正则无效")
    });
    let value = raw.trim();
    if re.is_match(value) {
        value.to_string()
    } else {
        String::new()
    }
}

/// 不支持一键管理时的中文指引（与 Node 端文案一致）
pub fn lifecycle_unsupported_message(meta: &CatalogApp, action: LifecycleAction) -> String {
    let label = action.label();
    let url = meta.download_url.as_str();
    if action == LifecycleAction::Uninstall {
        return format!(
            "{} 不是通过 npm / pip 安装的命令行工具，无法一键卸载：请在系统「设置 → 应用」（Windows）或「应用程序」文件夹（macOS）中卸载",
            meta.name
        );
    }
    if meta.install_method() == InstallMethod::Wizard {
        let suffix = if url.is_empty() {
            String::new()
        } else {
            format!("（官方项目：{url}）")
        };
        return format!(
            "{} 不支持一键{label}，请进入其专属安装向导完成{label}{suffix}",
            meta.name
        );
    }
    format!(
        "{} 不支持一键{label}，请前往官方下载页{label}：{}",
        meta.name,
        if url.is_empty() {
            "暂无官方链接"
        } else {
            url
        }
    )
}

#[derive(Debug, Clone, Default)]
pub struct LifecyclePlanOpts<'a> {
    pub pip_runner: &'a str,
    pub pip_runners: &'a [String],
    pub target_pkg: &'a str,
    pub extra_npm_managers: &'a [String],
}

/// 检测当前机器已安装的 OpenClaw 是否为中文版（@qingchencloud/openclaw-zh）
pub fn is_openclaw_zh_installed(version: &str, binary_path: &str) -> bool {
    let raw_ver = version.trim();
    if raw_ver.to_ascii_lowercase().contains("-zh") {
        return true;
    }
    let raw_bin = binary_path.trim();
    let bin_norm = raw_bin.replace('\\', "/").to_ascii_lowercase();
    if bin_norm.contains("@qingchencloud/openclaw-zh") {
        return true;
    }
    // 若既无版本号也无有效可执行路径（例如 preinstall 失败留下的空目录/残留），绝不误判为已安装中文版
    if raw_bin.is_empty() && raw_ver.is_empty() {
        return false;
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    let push_prefix = |out: &mut Vec<PathBuf>, p: PathBuf| {
        out.push(
            p.join("node_modules")
                .join("@qingchencloud")
                .join("openclaw-zh"),
        );
        out.push(
            p.join("lib")
                .join("node_modules")
                .join("@qingchencloud")
                .join("openclaw-zh"),
        );
    };
    if let Some(prefix) =
        env_trimmed("NPM_CONFIG_PREFIX").or_else(|| env_trimmed("npm_config_prefix"))
    {
        push_prefix(&mut candidates, PathBuf::from(prefix));
    }
    if !raw_bin.is_empty() {
        if let Some(bin_dir) = Path::new(raw_bin).parent() {
            candidates.push(
                bin_dir
                    .join("node_modules")
                    .join("@qingchencloud")
                    .join("openclaw-zh"),
            );
            candidates.push(
                bin_dir
                    .join("..")
                    .join("lib")
                    .join("node_modules")
                    .join("@qingchencloud")
                    .join("openclaw-zh"),
            );
        }
    }
    if let Some(appdata) = env_trimmed("APPDATA") {
        push_prefix(&mut candidates, PathBuf::from(appdata).join("npm"));
    }
    if let Some(home) = env_trimmed("HOME")
        .or_else(|| env_trimmed("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
    {
        push_prefix(&mut candidates, home.join(".npm-global"));
    }
    #[cfg(not(windows))]
    {
        candidates.push(PathBuf::from(
            "/usr/local/lib/node_modules/@qingchencloud/openclaw-zh",
        ));
        candidates.push(PathBuf::from(
            "/opt/homebrew/lib/node_modules/@qingchencloud/openclaw-zh",
        ));
    }
    candidates.iter().any(|p| p.join("package.json").is_file())
}

/// 纯函数：把「应用 + 操作 + 环境事实」翻译为待执行的步骤清单（简写入口）
#[cfg(test)]
pub fn build_lifecycle_plan(
    meta: &CatalogApp,
    action: LifecycleAction,
    registry: &str,
    pip_runner: &str,
) -> Result<LifecyclePlan, String> {
    build_lifecycle_plan_with_opts(
        meta,
        action,
        registry,
        &LifecyclePlanOpts {
            pip_runner,
            ..Default::default()
        },
    )
}

/// 支持扩展选项（备选发行版包名、多管理器卸载）的纯函数步骤清单构建器
pub fn build_lifecycle_plan_with_opts(
    meta: &CatalogApp,
    action: LifecycleAction,
    registry: &str,
    opts: &LifecyclePlanOpts<'_>,
) -> Result<LifecyclePlan, String> {
    use LifecycleAction::*;
    if !meta.can_auto_manage() {
        return Err(lifecycle_unsupported_message(meta, action));
    }
    let method = meta.install_method();
    let all_pkgs = meta.all_install_pkgs();
    let clean_override = opts
        .target_pkg
        .trim()
        .strip_suffix("@latest")
        .unwrap_or(opts.target_pkg.trim());
    let pkg = if !clean_override.is_empty() && all_pkgs.iter().any(|p| p == clean_override) {
        clean_override.to_string()
    } else {
        meta.install_pkg
            .strip_suffix("@latest")
            .unwrap_or(&meta.install_pkg)
            .to_string()
    };
    let p = pkg.as_str();

    if method == InstallMethod::Npm {
        let spec = format!("{pkg}@latest");
        let reg = sanitize_npm_registry(registry);
        let install = |extra: &[&str]| {
            let mut args = vec!["install", "-g", spec.as_str()];
            args.extend_from_slice(extra);
            if !reg.is_empty() {
                args.extend_from_slice(&["--registry", reg.as_str()]);
            }
            step("npm", &args)
        };
        if action == Uninstall {
            let mut extra_mgrs: Vec<&str> = Vec::new();
            for m in opts.extra_npm_managers {
                let s = m.as_str();
                if (s == "pnpm" || s == "bun") && !extra_mgrs.contains(&s) {
                    extra_mgrs.push(s);
                }
            }
            let multi = all_pkgs.len() * (1 + extra_mgrs.len()) > 1;
            let mut steps = Vec::new();
            for candidate in &all_pkgs {
                let s = step("npm", &["uninstall", "-g", candidate.as_str()]);
                steps.push(if multi { tolerated(s) } else { s });
            }
            for mgr in extra_mgrs {
                for candidate in &all_pkgs {
                    steps.push(tolerated(step(mgr, &["remove", "-g", candidate.as_str()])));
                }
            }
            return Ok(LifecyclePlan {
                method,
                package: pkg,
                spec,
                runner: "npm".into(),
                steps,
            });
        }
        let steps = match action {
            Install | Upgrade => vec![install(&[])],
            Reinstall => vec![
                tolerated(step("npm", &["uninstall", "-g", p])),
                install(&["--force"]),
            ],
            Uninstall => unreachable!(),
        };
        return Ok(LifecyclePlan {
            method,
            package: pkg.clone(),
            spec,
            runner: "npm".into(),
            steps,
        });
    }

    if action == Uninstall {
        let mut runners: Vec<String> = Vec::new();
        if !opts.pip_runners.is_empty() {
            for r in opts.pip_runners {
                let clean = r.trim();
                if !clean.is_empty() && !runners.iter().any(|x| x == clean) {
                    runners.push(clean.to_string());
                }
            }
        } else if !opts.pip_runner.trim().is_empty() {
            runners.push(opts.pip_runner.trim().to_string());
        }
        if runners.is_empty() {
            return Err(format!(
                "未检测到 uv 或 Python 3（python3 / python / py），无法自动{} {pkg}：请先安装 uv 或 Python 3，或参考 {}",
                action.label(),
                if meta.download_url.is_empty() {
                    "https://docs.astral.sh/uv/"
                } else {
                    meta.download_url.as_str()
                }
            ));
        }
        let multi = runners.len() > 1;
        let steps = runners
            .iter()
            .map(|r| {
                let s = match r.as_str() {
                    "uv" => step("uv", &["tool", "uninstall", p]),
                    "pipx" => step("pipx", &["uninstall", p]),
                    other => step(other, &["-m", "pip", "uninstall", "-y", p]),
                };
                if multi {
                    tolerated(s)
                } else {
                    s
                }
            })
            .collect();
        return Ok(LifecyclePlan {
            method,
            package: pkg.clone(),
            spec: pkg,
            runner: runners[0].clone(),
            steps,
        });
    }

    let pip_runner = opts.pip_runner;
    if pip_runner.is_empty() {
        return Err(format!(
            "未检测到 uv 或 Python 3（python3 / python / py），无法自动{} {pkg}：请先安装 uv 或 Python 3，或参考 {}",
            action.label(),
            if meta.download_url.is_empty() {
                "https://docs.astral.sh/uv/"
            } else {
                meta.download_url.as_str()
            }
        ));
    }
    let steps = if pip_runner == "uv" {
        let py: Vec<&str> = if meta.python_version.is_empty() {
            vec![]
        } else {
            vec!["--python", meta.python_version.as_str()]
        };
        let with_py = |head: &[&str]| {
            let mut args = head.to_vec();
            args.extend_from_slice(&py);
            args.push(p);
            step("uv", &args)
        };
        match action {
            Install => vec![with_py(&["tool", "install", "--upgrade"])],
            Upgrade => vec![
                tolerated(step("uv", &["tool", "upgrade", p])),
                fallback(with_py(&["tool", "install", "--upgrade"])),
            ],
            Reinstall => vec![with_py(&["tool", "install", "--reinstall"])],
            Uninstall => unreachable!(),
        }
    } else {
        let pip = |args: &[&str]| {
            let mut full = vec!["-m", "pip"];
            full.extend_from_slice(args);
            step(pip_runner, &full)
        };
        match action {
            Install | Upgrade => vec![pip(&["install", "--upgrade", p])],
            Reinstall => vec![pip(&["install", "--force-reinstall", "--no-cache-dir", p])],
            Uninstall => unreachable!(),
        }
    };
    Ok(LifecyclePlan {
        method,
        package: pkg.clone(),
        spec: pkg,
        runner: pip_runner.to_string(),
        steps,
    })
}

/// 按 uv → python3 → python → py 顺序探测可用的 pip 执行器（Python 需确认 pip 模块可用）
pub fn detect_pip_runner() -> String {
    PIP_RUNNERS
        .iter()
        .find(|bin| {
            let args: &[&str] = if **bin == "uv" {
                &["--version"]
            } else {
                &["-m", "pip", "--version"]
            };
            probe_succeeds(bin, args, RUNNER_PROBE_TIMEOUT)
        })
        .map(|s| s.to_string())
        .unwrap_or_default()
}

/// 卸载 pip 应用时探测本机全部可用 Python 工具管理器（uv + pipx + 首个可用 python -m pip）
pub fn detect_all_pip_runners() -> Vec<String> {
    let mut runners = Vec::new();
    if probe_succeeds("uv", &["--version"], RUNNER_PROBE_TIMEOUT) {
        runners.push("uv".to_string());
    }
    if probe_succeeds("pipx", &["--version"], RUNNER_PROBE_TIMEOUT) {
        runners.push("pipx".to_string());
    }
    for py in ["python3", "python", "py"] {
        if probe_succeeds(py, &["-m", "pip", "--version"], RUNNER_PROBE_TIMEOUT) {
            runners.push(py.to_string());
            break;
        }
    }
    runners
}

fn probe_npm_tool_exists(tool: &str) -> bool {
    #[cfg(windows)]
    if tool == "pnpm" {
        return probe_succeeds(
            "cmd.exe",
            &["/d", "/c", "pnpm", "--version"],
            RUNNER_PROBE_TIMEOUT,
        );
    }
    probe_succeeds(tool, &["--version"], RUNNER_PROBE_TIMEOUT)
}

/// 根据当前 binaryPath 探测是否需要追加 pnpm / bun 全局卸载步骤
pub fn detect_extra_npm_managers(binary_path: &str, meta: &CatalogApp) -> Vec<String> {
    let (src, _) = detect_install_source(binary_path, Some(meta));
    if src == "pnpm" && probe_npm_tool_exists("pnpm") {
        return vec!["pnpm".to_string()];
    }
    if src == "bun" && probe_npm_tool_exists("bun") {
        return vec!["bun".to_string()];
    }
    Vec::new()
}

/// Windows 专属安全兜底：npm uninstall 后若 node_modules/<pkg> 已删除但 npm 前缀目录内仍残留孤立 shim，安全清理
#[cfg(windows)]
fn cleanup_orphaned_windows_npm_shims(meta: &CatalogApp, pre_binary_path: &str) -> Vec<PathBuf> {
    if meta.binary.is_empty() || pre_binary_path.trim().is_empty() {
        return Vec::new();
    }
    let Some(bin_dir) = Path::new(pre_binary_path).parent() else {
        return Vec::new();
    };
    let norm_dir = bin_dir
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();

    let mut known_prefixes: Vec<String> = Vec::new();
    for key in ["NPM_CONFIG_PREFIX", "npm_config_prefix"] {
        if let Some(v) = env_trimmed(key) {
            known_prefixes.push(
                v.replace('\\', "/")
                    .trim_end_matches('/')
                    .to_ascii_lowercase(),
            );
        }
    }
    if let Some(appdata) = env_trimmed("APPDATA") {
        known_prefixes.push(
            PathBuf::from(appdata)
                .join("npm")
                .to_string_lossy()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase(),
        );
    }

    let node_modules = bin_dir.join("node_modules");
    let (src, _) = detect_install_source(pre_binary_path, Some(meta));
    let is_npm_prefix =
        known_prefixes.iter().any(|p| p == &norm_dir) || (src == "npm" && node_modules.is_dir());
    if !is_npm_prefix {
        return Vec::new();
    }

    for pkg in meta.all_install_pkgs() {
        let mut pkg_dir = node_modules.clone();
        for seg in pkg.split('/') {
            pkg_dir = pkg_dir.join(seg);
        }
        if pkg_dir.exists() {
            return Vec::new();
        }
    }

    let mut removed = Vec::new();
    for ext in [".cmd", ".ps1"] {
        let candidate = bin_dir.join(format!("{}{ext}", meta.binary));
        if candidate.is_file() && std::fs::remove_file(&candidate).is_ok() {
            removed.push(candidate);
        }
    }
    let posix_shim = bin_dir.join(&meta.binary);
    if let Ok(md) = std::fs::metadata(&posix_shim) {
        if md.is_file() && md.len() <= 8192 {
            if let Ok(text) = std::fs::read_to_string(&posix_shim) {
                if text.contains("node_modules") && std::fs::remove_file(&posix_shim).is_ok() {
                    removed.push(posix_shim);
                }
            }
        }
    }
    removed
}

#[cfg(not(windows))]
fn cleanup_orphaned_windows_npm_shims(_meta: &CatalogApp, _pre_binary_path: &str) -> Vec<PathBuf> {
    Vec::new()
}

fn keep_tail(buf: &mut String, chunk: &str) {
    buf.push_str(chunk);
    if buf.len() > OUTPUT_LIMIT {
        let mut cut = buf.len() - OUTPUT_LIMIT;
        while !buf.is_char_boundary(cut) {
            cut += 1;
        }
        buf.drain(..cut);
    }
}

fn tail_chars(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

fn stream_pipe_lines_tracked<R: Read>(
    mut reader: R,
    task_id: Option<String>,
    last_activity_ms: Arc<AtomicU64>,
    epoch_base: Instant,
) -> String {
    let mut raw_tail = String::new();
    let mut pending: Vec<u8> = Vec::with_capacity(512);
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let elapsed = epoch_base.elapsed().as_millis() as u64;
                last_activity_ms.store(elapsed, Ordering::Relaxed);
                let slice = &buf[..n];
                let chunk_str = String::from_utf8_lossy(slice);
                keep_tail(&mut raw_tail, &chunk_str);
                for &b in slice {
                    if b == b'\n' || b == b'\r' {
                        if !pending.is_empty() {
                            if let Some(tid) = task_id.as_deref() {
                                let line = String::from_utf8_lossy(&pending);
                                append_progress_log_lines(tid, &line);
                            }
                            pending.clear();
                        }
                    } else if pending.len() < 4096 {
                        pending.push(b);
                    }
                }
            }
            Err(_) => break,
        }
    }
    if !pending.is_empty() {
        if let Some(tid) = task_id.as_deref() {
            let line = String::from_utf8_lossy(&pending);
            append_progress_log_lines(tid, &line);
        }
    }
    raw_tail
}

#[cfg(test)]
fn stream_pipe_lines<R: Read>(reader: R, task_id: Option<String>) -> String {
    stream_pipe_lines_tracked(reader, task_id, Arc::new(AtomicU64::new(0)), Instant::now())
}

fn read_panel_json_from_dir(openclaw_dir: &Path) -> Option<Value> {
    let cfg_path = openclaw_dir.join("clawpanel.json");
    if cfg_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
            let clean = raw.trim_start_matches('\u{feff}');
            if let Ok(v) = serde_json::from_str::<Value>(clean) {
                return Some(v);
            }
        }
    }
    crate::commands::read_panel_config_value()
}

/// 采集生命周期步骤需注入的代理与 PyPI 镜像环境变量（`switch.db` `outbound_proxy` 优先于 `clawpanel.json` `networkProxy`）
fn collect_lifecycle_env_pairs(openclaw_dir: &Path) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    let panel_cfg = read_panel_json_from_dir(openclaw_dir);

    let db_proxy = super::db::open_db_at(openclaw_dir)
        .ok()
        .and_then(|conn| super::db::get_outbound_proxy_conn(&conn).ok());
    let mut proxy_url = String::new();
    let mut no_proxy = String::new();
    if let Some(p) = db_proxy {
        if p.get("enabled").and_then(Value::as_bool) == Some(true) {
            if let Some(u) = p
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                proxy_url = u.to_string();
                no_proxy = p
                    .get("noProxy")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("localhost,127.0.0.1,::1")
                    .to_string();
            }
        }
    }
    if proxy_url.is_empty() {
        if let Some(cfg) = panel_cfg.as_ref() {
            if let Some(np) = cfg.get("networkProxy") {
                let raw = np
                    .as_str()
                    .or_else(|| {
                        np.as_object()
                            .and_then(|o| o.get("url"))
                            .and_then(Value::as_str)
                    })
                    .map(str::trim)
                    .unwrap_or("");
                if !raw.is_empty() {
                    proxy_url = raw.to_string();
                    no_proxy = np
                        .as_object()
                        .and_then(|o| o.get("noProxy"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("localhost,127.0.0.1,::1")
                        .to_string();
                }
            }
        }
    }
    if proxy_url.is_empty() {
        if let Some(u) = crate::commands::configured_proxy_url() {
            proxy_url = u;
            no_proxy = "localhost,127.0.0.1,::1".to_string();
        }
    }
    if !proxy_url.is_empty() {
        pairs.push(("HTTP_PROXY".into(), proxy_url.clone()));
        pairs.push(("HTTPS_PROXY".into(), proxy_url.clone()));
        pairs.push(("http_proxy".into(), proxy_url.clone()));
        pairs.push(("https_proxy".into(), proxy_url));
        if !no_proxy.is_empty() {
            pairs.push(("NO_PROXY".into(), no_proxy.clone()));
            pairs.push(("no_proxy".into(), no_proxy));
        }
    }

    if let Some(mirror) = panel_cfg
        .as_ref()
        .and_then(|c| c.get("pypiMirror"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        pairs.push(("UV_DEFAULT_INDEX".into(), mirror.to_string()));
        pairs.push(("PIP_INDEX_URL".into(), mirror.to_string()));
    }
    pairs
}

fn kill_process_tree(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(target_os = "windows")]
    {
        let _ = crate::utils::background_command("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .output();
    }
    let _ = child.kill();
}

/// 带空闲超时与硬超时的单步执行器（超时后销毁整棵进程树并绝不死锁读线程）
fn run_step_with_timeouts(
    s: &LifecycleStep,
    task_id: Option<&str>,
    openclaw_dir: &Path,
    idle_timeout: Duration,
    hard_timeout: Duration,
) -> StepOutcome {
    let mut cmd = if cfg!(windows) && (s.program == "npm" || s.program == "pnpm") {
        let mut c = crate::utils::background_command("cmd");
        c.args(["/d", "/c", s.program.as_str()]);
        c
    } else {
        crate::utils::background_command(&s.program)
    };
    cmd.args(&s.args)
        .env("PATH", crate::commands::enhanced_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::commands::apply_proxy_env(&mut cmd);
    for (k, v) in collect_lifecycle_env_pairs(openclaw_dir) {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return StepOutcome {
                stderr: format!("启动 {} 失败: {e}", s.program),
                ..Default::default()
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let tid_out = task_id.map(str::to_string);
    let tid_err = task_id.map(str::to_string);
    let epoch_base = Instant::now();
    let last_activity_ms = Arc::new(AtomicU64::new(0));
    let out_act = last_activity_ms.clone();
    let err_act = last_activity_ms.clone();

    let (out_tx, out_rx) = mpsc::sync_channel::<String>(1);
    let (err_tx, err_rx) = mpsc::sync_channel::<String>(1);

    std::thread::spawn(move || {
        let res = stdout_pipe
            .map(|r| stream_pipe_lines_tracked(r, tid_out, out_act, epoch_base))
            .unwrap_or_default();
        let _ = out_tx.send(res);
    });
    std::thread::spawn(move || {
        let res = stderr_pipe
            .map(|r| stream_pipe_lines_tracked(r, tid_err, err_act, epoch_base))
            .unwrap_or_default();
        let _ = err_tx.send(res);
    });

    let mut exit_status = None;
    let mut timeout_msg: Option<String> = None;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                exit_status = Some(Ok(st));
                break;
            }
            Ok(None) => {}
            Err(e) => {
                exit_status = Some(Err(e));
                break;
            }
        }
        let elapsed = epoch_base.elapsed();
        if !hard_timeout.is_zero() && elapsed >= hard_timeout {
            timeout_msg = Some(format!(
                "步骤执行硬超时：{} 总耗时超过 {}s",
                s.program,
                hard_timeout.as_secs().max(1)
            ));
            kill_process_tree(&mut child);
            let _ = child.try_wait();
            break;
        }
        let last_ms = last_activity_ms.load(Ordering::Relaxed);
        let idle_elapsed =
            Duration::from_millis((elapsed.as_millis() as u64).saturating_sub(last_ms));
        if !idle_timeout.is_zero() && idle_elapsed >= idle_timeout {
            timeout_msg = Some(format!(
                "步骤执行空闲超时：{} 已连续 {}s 无输出",
                s.program,
                idle_timeout.as_secs().max(1)
            ));
            kill_process_tree(&mut child);
            let _ = child.try_wait();
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    let collect_wait = if timeout_msg.is_some() {
        Duration::from_millis(300)
    } else {
        Duration::from_secs(2)
    };
    let stdout = out_rx.recv_timeout(collect_wait).unwrap_or_default();
    let mut stderr = err_rx.recv_timeout(collect_wait).unwrap_or_default();
    if let Some(msg) = timeout_msg {
        if !stderr.is_empty() && !stderr.ends_with('\n') {
            stderr.push('\n');
        }
        stderr.push_str(&msg);
        return StepOutcome {
            ok: false,
            code: None,
            stdout,
            stderr,
        };
    }

    match exit_status.unwrap_or_else(|| child.wait()) {
        Ok(st) => StepOutcome {
            ok: st.success(),
            code: st.code(),
            stdout,
            stderr,
        },
        Err(e) => StepOutcome {
            ok: false,
            code: None,
            stdout,
            stderr: if stderr.is_empty() {
                format!("等待 {} 退出失败: {e}", s.program)
            } else {
                stderr
            },
        },
    }
}

/// 真实执行单个步骤（并发流式读取 stdout/stderr，180s 空闲超时 + 600s 单步硬超时）
fn run_step_streaming(s: &LifecycleStep, task_id: Option<&str>) -> StepOutcome {
    run_step_with_timeouts(
        s,
        task_id,
        &crate::commands::openclaw_dir(),
        STEP_IDLE_TIMEOUT,
        STEP_HARD_TIMEOUT,
    )
}

fn env_trimmed(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 隔离环境下（NPM_CONFIG_PREFIX / UV_TOOL_BIN_DIR）优先探测的可执行目录
fn isolated_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(prefix) =
        env_trimmed("NPM_CONFIG_PREFIX").or_else(|| env_trimmed("npm_config_prefix"))
    {
        let prefix = PathBuf::from(prefix);
        dirs.push(if cfg!(windows) {
            prefix
        } else {
            prefix.join("bin")
        });
    }
    if let Some(uv_bin) = env_trimmed("UV_TOOL_BIN_DIR") {
        dirs.push(PathBuf::from(uv_bin));
    }
    dirs
}

/// 操作完成后重新定位可执行文件并读取版本（卸载后若仍能找到，说明系统中还有其它来源的副本）
fn probe_installed_version(meta: &CatalogApp) -> (String, String) {
    if meta.binary.is_empty() {
        return (String::new(), String::new());
    }
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    let isolated = isolated_bin_dirs().into_iter().find_map(|dir| {
        exts.iter()
            .map(|ext| dir.join(format!("{}{ext}", meta.binary)))
            .find(|p| p.is_file())
            .map(|p| p.to_string_lossy().into_owned())
    });
    let home = env_trimmed("HOME")
        .or_else(|| env_trimmed("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .unwrap_or_default();
    let binary_path = isolated
        .or_else(|| find_binary_in(&meta.binary, Path::new(&home)))
        .unwrap_or_default();
    // 刚完成安装/重装后（尤其是 uv/Python 虚拟环境首次冷启动）--version 耗时常超过 2.5s，此处放宽到 10s
    let raw = if binary_path.is_empty() {
        String::new()
    } else {
        read_version_fast_with_timeout(&binary_path, POST_LIFECYCLE_VERSION_PROBE_TIMEOUT)
    };
    let parsed = extract_semver(&raw, false);
    (binary_path, if parsed.is_empty() { raw } else { parsed })
}

fn describe_failure(action: LifecycleAction, plan: &LifecyclePlan, r: &StepOutcome) -> String {
    let src = if r.stderr.trim().is_empty() {
        r.stdout.trim()
    } else {
        r.stderr.trim()
    };
    // 去掉 npm 尾部冗余的日志文件提示行，避免关键报错（如 Node 版本要求）被 600 字符截断
    let cleaned_lines: Vec<&str> = src
        .lines()
        .filter(|line| {
            !line
                .to_ascii_lowercase()
                .contains("a complete log of this run can be found in:")
        })
        .collect();
    let cleaned = cleaned_lines.join("\n");
    let cleaned_trimmed = cleaned.trim();
    let detail = tail_chars(
        if cleaned_trimmed.is_empty() {
            src
        } else {
            cleaned_trimmed
        },
        600,
    );
    let code = r.code.map(|c| c.to_string()).unwrap_or_else(|| "?".into());
    let target = if action == LifecycleAction::Uninstall {
        &plan.package
    } else {
        &plan.spec
    };
    let mut msg = format!("{} {target} 失败 (exit {code}): {detail}", action.label());
    // 必须对截断前的完整 stderr/stdout 匹配 PEP 668（Ubuntu/Debian 的完整提示超过 1000 字符，头部标记会被末尾 600 字符切掉）
    let combined = format!("{}\n{}", r.stderr, r.stdout);
    let raw_lower = combined.to_ascii_lowercase();
    if raw_lower.contains("externally-managed-environment") || raw_lower.contains("pep 668") {
        msg.push_str("\n当前系统 Python 禁止全局 pip 安装，建议先安装 uv（https://docs.astral.sh/uv/）后重试");
    }
    if raw_lower.contains("requires node")
        || raw_lower.contains("ebadengine")
        || raw_lower.contains("unsupported engine")
    {
        static NODE_REQ_RE: OnceLock<Regex> = OnceLock::new();
        let req_re =
            NODE_REQ_RE.get_or_init(|| Regex::new(r"(?i)requires\s+node\s+([^\r\n.]+)").unwrap());
        let req_text = req_re
            .captures(&combined)
            .and_then(|c| c.get(1))
            .map(|m| format!("（要求 Node {}）", m.as_str().trim()))
            .unwrap_or_default();
        msg.push_str(&format!(
            "\n当前本机 Node.js 版本不满足该工具运行要求{req_text}，请升级 Node.js（https://nodejs.org/）后重试"
        ));
    }
    msg
}

fn is_uninstall_step(s: &LifecycleStep) -> bool {
    s.args.iter().any(|a| a == "uninstall" || a == "remove")
}

/// 可注入执行器的核心流程（测试用假执行器验证，绝不真装）
#[cfg(test)]
pub(crate) fn execute_lifecycle(
    app_id: &str,
    action: LifecycleAction,
    registry: &str,
    run: impl FnMut(&LifecycleStep) -> StepOutcome,
    detect_runner: impl FnOnce() -> String,
    probe: impl FnOnce(&CatalogApp) -> (String, String),
) -> Result<Value, String> {
    let single_runner = detect_runner;
    execute_lifecycle_with_hooks(
        app_id,
        action,
        registry,
        run,
        || {
            let r = single_runner();
            if r.is_empty() {
                Vec::new()
            } else {
                vec![r]
            }
        },
        |_| (String::new(), String::new()),
        |_, _| Vec::new(),
        probe,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_lifecycle_with_hooks(
    app_id: &str,
    action: LifecycleAction,
    registry: &str,
    mut run: impl FnMut(&LifecycleStep) -> StepOutcome,
    detect_pip_runners: impl FnOnce() -> Vec<String>,
    pre_probe: impl FnOnce(&CatalogApp) -> (String, String),
    detect_extra_npm: impl FnOnce(&str, &CatalogApp) -> Vec<String>,
    probe: impl FnOnce(&CatalogApp) -> (String, String),
) -> Result<Value, String> {
    execute_lifecycle_tracked(
        app_id,
        action,
        registry,
        None,
        |s, tid| {
            let r = run(s);
            if let Some(id) = tid {
                if !r.stdout.is_empty() {
                    append_progress_log_lines(id, &r.stdout);
                }
                if !r.stderr.is_empty() {
                    append_progress_log_lines(id, &r.stderr);
                }
            }
            r
        },
        detect_pip_runners,
        pre_probe,
        detect_extra_npm,
        probe,
    )
}

#[allow(clippy::too_many_arguments)]
fn execute_lifecycle_tracked(
    app_id: &str,
    action: LifecycleAction,
    registry: &str,
    existing_task_id: Option<String>,
    mut run: impl FnMut(&LifecycleStep, Option<&str>) -> StepOutcome,
    detect_pip_runners: impl FnOnce() -> Vec<String>,
    pre_probe: impl FnOnce(&CatalogApp) -> (String, String),
    detect_extra_npm: impl FnOnce(&str, &CatalogApp) -> Vec<String>,
    probe: impl FnOnce(&CatalogApp) -> (String, String),
) -> Result<Value, String> {
    let id = app_id.trim();
    let meta = find_catalog_app(id).ok_or_else(|| format!("未知工具: {id}"))?;
    if !meta.can_auto_manage() {
        return Err(lifecycle_unsupported_message(meta, action));
    }

    let task_id = existing_task_id
        .unwrap_or_else(|| create_progress_task_at(id, &meta.name, action, now_epoch_ms()));
    let method = meta.install_method();
    let needs_pip = method == InstallMethod::Pip;
    set_progress_phase_at(
        &task_id,
        "running",
        "preparing",
        8,
        8,
        if needs_pip {
            "正在准备 Python / uv 运行环境…"
        } else {
            "正在准备 npm 运行环境…"
        },
        now_epoch_ms(),
    );

    let (pre_binary_path, pre_version) = if action != LifecycleAction::Install {
        pre_probe(meta)
    } else {
        (String::new(), String::new())
    };
    let target_pkg = if method == InstallMethod::Npm
        && id == "openclaw"
        && matches!(
            action,
            LifecycleAction::Upgrade | LifecycleAction::Reinstall
        )
        && is_openclaw_zh_installed(&pre_version, &pre_binary_path)
    {
        "@qingchencloud/openclaw-zh"
    } else {
        ""
    };
    let extra_npm = if method == InstallMethod::Npm && action == LifecycleAction::Uninstall {
        detect_extra_npm(&pre_binary_path, meta)
    } else {
        Vec::new()
    };

    let pip_runners = if needs_pip {
        detect_pip_runners()
    } else {
        Vec::new()
    };
    let primary_pip = pip_runners.first().map(String::as_str).unwrap_or("");
    let plan = match build_lifecycle_plan_with_opts(
        meta,
        action,
        registry,
        &LifecyclePlanOpts {
            pip_runner: primary_pip,
            pip_runners: &pip_runners,
            target_pkg,
            extra_npm_managers: &extra_npm,
        },
    ) {
        Ok(p) => p,
        Err(err) => {
            finish_progress_task_at(&task_id, false, "", &err, now_epoch_ms());
            return Err(err);
        }
    };

    set_progress_phase_at(
        &task_id,
        "running",
        "preparing",
        12,
        12,
        &format!("正在准备 {} 运行环境…", plan.runner),
        now_epoch_ms(),
    );

    let mut output = String::new();
    let mut prev_ok = true;
    let mut any_step_ok = false;
    let mut failure = None;
    let mut first_tolerated_err: Option<String> = None;
    for s in &plan.steps {
        if s.only_if_prev_failed && prev_ok {
            continue;
        }
        if is_uninstall_step(s) {
            let base = if action == LifecycleAction::Reinstall {
                18
            } else {
                35
            };
            let lbl = if action == LifecycleAction::Reinstall {
                format!("正在卸载旧版本 {}…", plan.package)
            } else {
                format!("正在通过 {} 卸载 {}…", s.program, plan.package)
            };
            set_progress_phase_at(
                &task_id,
                "running",
                "uninstalling",
                base,
                base,
                &lbl,
                now_epoch_ms(),
            );
        } else {
            let base = if action == LifecycleAction::Reinstall {
                30
            } else {
                25
            };
            let lbl = format!("正在通过 {} {} {}…", plan.runner, action.label(), plan.spec);
            set_progress_phase_at(
                &task_id,
                "running",
                "installing",
                base,
                base,
                &lbl,
                now_epoch_ms(),
            );
        }

        let r = run(s, Some(task_id.as_str()));
        keep_tail(
            &mut output,
            &format!(
                "$ {} {}\n{}{}\n",
                s.program,
                s.args.join(" "),
                r.stdout,
                r.stderr
            ),
        );
        prev_ok = r.ok;
        if r.ok {
            any_step_ok = true;
        } else if !s.tolerate_failure {
            failure = Some(describe_failure(action, &plan, &r));
            break;
        } else if first_tolerated_err.is_none() {
            first_tolerated_err = Some(describe_failure(action, &plan, &r));
        }
    }
    // 无论成败都清空版本缓存：失败的安装也可能已改动全局目录
    clear_version_cache();
    if let Some(err) = failure {
        finish_progress_task_at(&task_id, false, "", &err, now_epoch_ms());
        return Err(err);
    }

    if action == LifecycleAction::Uninstall
        && method == InstallMethod::Npm
        && !pre_binary_path.is_empty()
    {
        let _ = cleanup_orphaned_windows_npm_shims(meta, &pre_binary_path);
    }

    set_progress_phase_at(
        &task_id,
        "running",
        "verifying",
        92,
        92,
        "正在校验可执行文件与版本号…",
        now_epoch_ms(),
    );
    let (binary_path, version) = probe(meta);
    if action == LifecycleAction::Uninstall && !any_step_ok && !binary_path.is_empty() {
        if let Some(err) = first_tolerated_err {
            finish_progress_task_at(&task_id, false, "", &err, now_epoch_ms());
            return Err(err);
        }
    }

    let remaining_binary_path = if action == LifecycleAction::Uninstall {
        binary_path.clone()
    } else {
        String::new()
    };
    let fully_removed = action == LifecycleAction::Uninstall && remaining_binary_path.is_empty();
    let (remaining_source, remaining_source_label, remaining_hint) = if !remaining_binary_path
        .is_empty()
    {
        let (src, label) = detect_install_source(&remaining_binary_path, Some(meta));
        let hint = format!(
                "已执行包管理器卸载，但本机仍检测到其他来源的程序副本：{remaining_binary_path}（{label}），因此该工具仍处于可用状态；请通过对应安装方式或系统应用管理彻底卸载。"
            );
        (src.to_string(), label.to_string(), hint)
    } else {
        (String::new(), String::new(), String::new())
    };

    let done_ver = if action == LifecycleAction::Uninstall {
        ""
    } else {
        version.as_str()
    };
    finish_progress_task_at(&task_id, true, done_ver, "", now_epoch_ms());

    Ok(json!({
        "ok": true,
        "appId": id,
        "action": action.as_str(),
        "method": plan.method.as_str(),
        "runner": plan.runner,
        "package": plan.package,
        "spec": plan.spec,
        "configPreserved": true,
        "version": version,
        "binaryPath": binary_path,
        "fullyRemoved": fully_removed,
        "remainingBinaryPath": remaining_binary_path,
        "remainingSource": remaining_source,
        "remainingSourceLabel": remaining_source_label,
        "remainingHint": remaining_hint,
        "output": tail_chars(&output, 2000),
    }))
}

fn lifecycle_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 对外入口：所有生命周期操作串行排队执行；镜像源每次实时读取 ~/.openclaw/npm-registry.txt
pub async fn run_app_lifecycle(app_id: String, action: LifecycleAction) -> Result<Value, String> {
    let clean_id = app_id.trim().to_string();
    let queued_task_id = find_catalog_app(&clean_id)
        .filter(|m| m.can_auto_manage())
        .map(|m| create_progress_task_at(&clean_id, &m.name, action, now_epoch_ms()));

    let _guard = lifecycle_lock().lock().await;
    let registry =
        std::fs::read_to_string(crate::commands::openclaw_dir().join("npm-registry.txt"))
            .unwrap_or_default();
    let task_id_for_err = queued_task_id.clone();
    let joined = tokio::task::spawn_blocking(move || {
        execute_lifecycle_tracked(
            &clean_id,
            action,
            &registry,
            queued_task_id,
            run_step_streaming,
            move || {
                if action == LifecycleAction::Uninstall {
                    detect_all_pip_runners()
                } else {
                    let r = detect_pip_runner();
                    if r.is_empty() {
                        Vec::new()
                    } else {
                        vec![r]
                    }
                }
            },
            probe_installed_version,
            detect_extra_npm_managers,
            probe_installed_version,
        )
    })
    .await;

    match joined {
        Ok(res) => res,
        Err(e) => {
            let err = format!("{}任务异常中断: {e}", action.label());
            if let Some(tid) = task_id_for_err.as_deref() {
                finish_progress_task_at(tid, false, "", &err, now_epoch_ms());
            }
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::catalog::app_catalog;
    use super::*;
    use LifecycleAction::*;

    fn app(id: &str) -> &'static CatalogApp {
        find_catalog_app(id).unwrap()
    }

    fn argv(plan: &LifecyclePlan) -> Vec<String> {
        plan.steps
            .iter()
            .map(|s| format!("{} {}", s.program, s.args.join(" ")))
            .collect()
    }

    fn ok_step() -> StepOutcome {
        StepOutcome {
            ok: true,
            code: Some(0),
            ..Default::default()
        }
    }

    fn fail_step(msg: &str) -> StepOutcome {
        StepOutcome {
            ok: false,
            code: Some(1),
            stderr: msg.into(),
            ..Default::default()
        }
    }

    #[test]
    fn catalog_has_no_dead_end_apps() {
        let npm = [
            ("claude-code", "@anthropic-ai/claude-code"),
            ("codex", "@openai/codex"),
            ("gemini-cli", "@google/gemini-cli"),
            ("qwen-code", "@qwen-code/qwen-code"),
            ("copilot-cli", "@github/copilot"),
            ("openclaw", "openclaw"),
            ("opencode", "opencode-ai"),
            ("pi", "@earendil-works/pi-coding-agent"),
        ];
        assert_eq!(app_catalog().len(), 28);
        for meta in app_catalog() {
            assert!(
                !meta.download_url.is_empty(),
                "{} 缺少 downloadUrl",
                meta.id
            );
            assert_ne!(meta.install_method(), InstallMethod::None, "{}", meta.id);
            let expected_npm = npm.iter().find(|(id, _)| *id == meta.id);
            if let Some((_, pkg)) = expected_npm {
                assert_eq!(meta.install_method(), InstallMethod::Npm);
                assert_eq!(meta.install_pkg, *pkg);
                assert!(meta.can_auto_manage());
            } else if meta.id == "aider" {
                assert_eq!(meta.install_method(), InstallMethod::Pip);
                assert_eq!(meta.install_pkg, "aider-chat");
                assert!(meta.can_auto_manage());
            } else {
                assert!(meta.install_pkg.is_empty(), "{} 不得虚构包名", meta.id);
                assert!(!meta.can_auto_manage());
            }
        }
        assert_eq!(app("hermes").install_method(), InstallMethod::Wizard);
        assert_eq!(
            app("deepseek-harness").install_method(),
            InstallMethod::Wizard
        );
        assert_eq!(app("grok-build").install_method(), InstallMethod::Download);
        assert_eq!(app("cursor").id, "grok-build");
        assert_eq!(
            app("devin-desktop").install_method(),
            InstallMethod::Download
        );
        assert_eq!(app("windsurf").id, "devin-desktop");
    }

    #[test]
    fn registry_sanitizer_rejects_metacharacters() {
        assert_eq!(
            sanitize_npm_registry(" https://registry.npmmirror.com/ "),
            "https://registry.npmmirror.com/"
        );
        assert_eq!(
            sanitize_npm_registry("http://127.0.0.1:4873"),
            "http://127.0.0.1:4873"
        );
        for bad in [
            "",
            "file:///etc/passwd",
            "https://a.com & calc",
            "https://a.com/|x",
            "https://a.com/?q=1",
            "https://user:pw@a.com",
            "https://a.com/%PATH%",
        ] {
            assert_eq!(sanitize_npm_registry(bad), "", "{bad}");
        }
    }

    #[test]
    fn npm_plans_are_exact() {
        let meta = app("claude-code");
        let reg = "https://registry.npmmirror.com";
        let plan = build_lifecycle_plan(meta, Install, reg, "").unwrap();
        assert_eq!(
            argv(&plan),
            ["npm install -g @anthropic-ai/claude-code@latest --registry https://registry.npmmirror.com"]
        );
        let up = build_lifecycle_plan(meta, Upgrade, "bad url", "").unwrap();
        assert_eq!(
            argv(&up),
            ["npm install -g @anthropic-ai/claude-code@latest"]
        );
        let re = build_lifecycle_plan(meta, Reinstall, "", "").unwrap();
        assert_eq!(
            argv(&re),
            [
                "npm uninstall -g @anthropic-ai/claude-code",
                "npm install -g @anthropic-ai/claude-code@latest --force"
            ]
        );
        assert!(re.steps[0].tolerate_failure);
        assert!(!re.steps[1].tolerate_failure);
        let un = build_lifecycle_plan(meta, Uninstall, reg, "").unwrap();
        assert_eq!(argv(&un), ["npm uninstall -g @anthropic-ai/claude-code"]);
    }

    #[test]
    fn pip_plans_prefer_uv_and_fall_back_to_python() {
        let meta = app("aider");
        let uv = |a| argv(&build_lifecycle_plan(meta, a, "", "uv").unwrap());
        assert_eq!(
            uv(Install),
            ["uv tool install --upgrade --python 3.12 aider-chat"]
        );
        assert_eq!(
            uv(Upgrade),
            [
                "uv tool upgrade aider-chat",
                "uv tool install --upgrade --python 3.12 aider-chat"
            ]
        );
        assert_eq!(
            uv(Reinstall),
            ["uv tool install --reinstall --python 3.12 aider-chat"]
        );
        assert_eq!(uv(Uninstall), ["uv tool uninstall aider-chat"]);
        let up = build_lifecycle_plan(meta, Upgrade, "", "uv").unwrap();
        assert!(up.steps[0].tolerate_failure && up.steps[1].only_if_prev_failed);

        let py = |a| argv(&build_lifecycle_plan(meta, a, "", "python3").unwrap());
        assert_eq!(py(Install), ["python3 -m pip install --upgrade aider-chat"]);
        assert_eq!(py(Upgrade), ["python3 -m pip install --upgrade aider-chat"]);
        assert_eq!(
            py(Reinstall),
            ["python3 -m pip install --force-reinstall --no-cache-dir aider-chat"]
        );
        assert_eq!(py(Uninstall), ["python3 -m pip uninstall -y aider-chat"]);

        let err = build_lifecycle_plan(meta, Install, "", "").unwrap_err();
        assert!(err.contains("未检测到 uv 或 Python 3"), "{err}");
    }

    #[test]
    fn unsupported_apps_get_clear_chinese_guidance() {
        let err = build_lifecycle_plan(app("grok-build"), Uninstall, "", "").unwrap_err();
        assert!(
            err.contains("无法一键卸载") && err.contains("设置 → 应用"),
            "{err}"
        );
        let err = build_lifecycle_plan(app("cursor"), Reinstall, "", "").unwrap_err();
        assert!(err.contains("https://x.ai"), "{err}");
        let err = build_lifecycle_plan(app("hermes"), Install, "", "").unwrap_err();
        assert!(err.contains("专属安装向导"), "{err}");
        let err = execute_lifecycle(
            "nope",
            Install,
            "",
            |_| ok_step(),
            String::new,
            |_| (String::new(), String::new()),
        )
        .unwrap_err();
        assert_eq!(err, "未知工具: nope");
    }

    #[test]
    fn executor_tolerates_preuninstall_and_reports_result() {
        let mut seen = Vec::new();
        let res = execute_lifecycle(
            "codex",
            Reinstall,
            "",
            |s| {
                seen.push(s.args.join(" "));
                if s.args[0] == "uninstall" {
                    fail_step("not installed")
                } else {
                    ok_step()
                }
            },
            || panic!("npm 应用不应探测 pip"),
            |_| ("/bin/codex".into(), "0.50.0".into()),
        )
        .unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(res["action"], "reinstall");
        assert_eq!(res["package"], "@openai/codex");
        assert_eq!(res["configPreserved"], true);
        assert_eq!(res["version"], "0.50.0");
        assert_eq!(res["binaryPath"], "/bin/codex");
    }

    #[test]
    fn executor_aborts_on_required_failure_and_uses_uv_fallback() {
        let err = execute_lifecycle(
            "codex",
            Uninstall,
            "",
            |_| fail_step("EACCES"),
            String::new,
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(
            err.starts_with("卸载 @openai/codex 失败 (exit 1): EACCES"),
            "{err}"
        );

        let mut calls = 0;
        execute_lifecycle(
            "aider",
            Upgrade,
            "",
            |_| {
                calls += 1;
                ok_step()
            },
            || "uv".into(),
            |_| (String::new(), String::new()),
        )
        .unwrap();
        assert_eq!(calls, 1, "uv tool upgrade 成功时不应执行回退步骤");

        let mut calls = Vec::new();
        execute_lifecycle(
            "aider",
            Upgrade,
            "",
            |s| {
                calls.push(s.args[1].clone());
                if s.args[1] == "upgrade" {
                    fail_step("not installed")
                } else {
                    ok_step()
                }
            },
            || "uv".into(),
            |_| (String::new(), String::new()),
        )
        .unwrap();
        assert_eq!(calls, ["upgrade", "install"]);

        let err = execute_lifecycle(
            "aider",
            Install,
            "",
            |_| fail_step("error: externally-managed-environment"),
            || "python3".into(),
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(err.contains("建议先安装 uv"), "{err}");

        // 真实 Ubuntu 24.04 PEP 668 完整 stderr（>1019 字符）：头部标记超出末尾 600 字符截断窗口时仍需触发 uv 提示
        let ubuntu_pep668 = concat!(
            "error: externally-managed-environment\n\n",
            "× This environment is externally managed\n",
            "╰─> To install Python packages system-wide, try apt install\n",
            "    python3-xyz, where xyz is the package you are trying to\n",
            "    install.\n    \n",
            "    If you wish to install a non-Debian-packaged Python package,\n",
            "    create a virtual environment using python3 -m venv path/to/venv.\n",
            "    Then use path/to/venv/bin/python and path/to/venv/bin/pip. Make\n",
            "    sure you have python3-full installed.\n    \n",
            "    If you wish to install a non-Debian packaged Python application,\n",
            "    it may be easiest to use pipx install xyz, which will manage a\n",
            "    virtual environment for you. Make sure you have pipx installed.\n    \n",
            "    See /usr/share/doc/python3.12/README.venv for more information.\n\n",
            "note: If you believe this is a mistake, please contact your Python installation or OS distribution provider. You can override this, at the risk of breaking your Python installation or OS distribution provider's OS packages.\n",
            "hint: See PEP 668 for the detailed specification.\n",
        );
        assert!(
            ubuntu_pep668.len() >= 1019,
            "Ubuntu 24.04 PEP 668 样例长度不足: {}",
            ubuntu_pep668.len()
        );
        assert!(
            !tail_chars(ubuntu_pep668.trim(), 600).contains("externally-managed-environment"),
            "末尾 600 字符应已截断头部标记"
        );
        let err = execute_lifecycle(
            "aider",
            Install,
            "",
            |_| fail_step(ubuntu_pep668),
            || "python3".into(),
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(err.contains("uv") && err.contains("建议先安装 uv"), "{err}");

        // 即使尾部不含 PEP 668 字样，也应基于未截断原文识别头部的 externally-managed-environment
        let head_only = format!("error: externally-managed-environment\n{}", "x".repeat(750));
        let err = execute_lifecycle(
            "aider",
            Install,
            "",
            |_| fail_step(&head_only),
            || "python3".into(),
            |_| unreachable!(),
        )
        .unwrap_err();
        assert!(err.contains("uv") && err.contains("建议先安装 uv"), "{err}");
    }

    #[tokio::test]
    async fn status_flags_and_pypi_update_check() {
        use super::super::adapters::{check_app_update_in, detect_all_apps_in};
        use super::super::db::open_db_at;
        use axum::{routing::get, Router};
        use std::net::Ipv4Addr;
        use tokio::net::TcpListener;

        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-lifecycle-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        drop(conn);
        let get_app = |id: &str| apps.iter().find(|a| a["id"] == id).unwrap().clone();
        for key in [
            "canAutoInstall",
            "canAutoUpgrade",
            "canAutoReinstall",
            "canAutoUninstall",
        ] {
            assert_eq!(get_app("claude-code")[key], true, "{key}");
            assert_eq!(get_app("aider")[key], true, "{key}");
            assert_eq!(get_app("grok-build")[key], false, "{key}");
            assert_eq!(get_app("devin-desktop")[key], false, "{key}");
            assert_eq!(get_app("hermes")[key], false, "{key}");
        }
        assert_eq!(get_app("aider")["installMethod"], "pip");
        assert_eq!(get_app("hermes")["installMethod"], "wizard");
        assert_eq!(get_app("grok-build")["downloadUrl"], "https://x.ai");
        assert_eq!(
            get_app("devin-desktop")["downloadUrl"],
            "https://cognition.ai"
        );
        assert!(apps.iter().all(|a| a["downloadUrl"] != ""));

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = Router::new().route(
            "/pypi/aider-chat/json",
            get(|| async { axum::Json(json!({ "info": { "version": "0.86.1" } })) }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let upd = check_app_update_in(
            Some(&openclaw_dir),
            &home,
            "aider".into(),
            Some("aider 0.80.0".into()),
            Some(format!("http://127.0.0.1:{port}/")),
        )
        .await
        .unwrap();
        assert_eq!(upd["latestVersion"], "0.86.1");
        assert_eq!(upd["currentVersion"], "0.80.0");
        assert_eq!(upd["hasUpdate"], true);
        assert_eq!(upd["installMethod"], "pip");
        assert_eq!(upd["canAutoUpgrade"], true);
        assert_eq!(upd["packageName"], "aider-chat");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn progress_ansi_stripping_log_cap_monotonic_floor_and_ttl() {
        // 1. ANSI CSI & OSC 剥离
        assert_eq!(
            strip_ansi("\x1b[32madded 142 packages\x1b[0m in 18s"),
            "added 142 packages in 18s"
        );
        assert_eq!(
            strip_ansi("\x1b]0;title\x07\x1b[1;34mreify:pkg\x1b[39m"),
            "reify:pkg"
        );

        // 2. 创建独立任务验证阶段流转、30 行日志上限、里程碑与单调时间保底（<= 82%）
        let t0 = now_epoch_ms();
        let tid = create_progress_task_at("gemini-cli", "Gemini CLI", Install, t0);
        let snap_q = get_lifecycle_progress_at(t0);
        let task_q = snap_q["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap();
        assert_eq!(task_q["status"], "queued");
        assert_eq!(task_q["phase"], "queued");
        assert_eq!(task_q["percent"], 3);

        set_progress_phase_at(
            &tid,
            "running",
            "installing",
            25,
            25,
            "正在通过 npm 安装 @google/gemini-cli@latest…",
            t0 + 1_000,
        );
        for i in 1..=45 {
            append_progress_log_lines_at(&tid, &format!("\x1b[36mline {i}\x1b[0m"), t0 + 1_500);
        }
        append_progress_log_lines_at(&tid, "\x1b[32mnpm http fetch GET 200\x1b[0m", t0 + 2_000);

        let snap_run = get_lifecycle_progress_at(t0 + 2_500);
        let task_run = snap_run["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap();
        let logs = task_run["recentLogs"].as_array().unwrap();
        assert_eq!(logs.len(), 30);
        assert_eq!(logs[0], "line 17");
        assert_eq!(logs[29], "npm http fetch GET 200");
        assert!(task_run["percent"].as_u64().unwrap() >= 52);

        // 时间保底推进但不超过 82%
        let snap_floor = get_lifecycle_progress_at(t0 + 120_000);
        let task_floor = snap_floor["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap();
        assert_eq!(task_floor["percent"], 82);

        // 完成后达到 100%，并在 60s 后自动清理
        finish_progress_task_at(&tid, true, "0.74.1", "", t0 + 3_000);
        let snap_done = get_lifecycle_progress_at(t0 + 4_000);
        let task_done = snap_done["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap();
        assert_eq!(task_done["status"], "done");
        assert_eq!(task_done["percent"], 100);
        assert!(task_done["stepLabel"].as_str().unwrap().contains("0.74.1"));

        let snap_expired = get_lifecycle_progress_at(t0 + 65_000);
        assert!(
            snap_expired["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| t["id"] != tid),
            "完成超过 60s 的任务应被清理"
        );
    }

    #[test]
    fn stream_pipe_lines_splits_cr_lf_and_preserves_utf8() {
        let t0 = now_epoch_ms();
        let tid = create_progress_task_at("codex", "Codex CLI", Install, t0);
        set_progress_phase_at(&tid, "running", "installing", 25, 25, "安装中", t0);
        let payload = b"\x1b[32midealTree:\xe4\xb8\xad\xe6\x96\x87\x1b[0m\radded 5 packages\n";
        let raw = stream_pipe_lines(&payload[..], Some(tid.clone()));
        assert!(raw.contains("added 5 packages"));
        let snap = get_lifecycle_progress_at(t0 + 100);
        let task = snap["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tid)
            .unwrap();
        let logs = task["recentLogs"].as_array().unwrap();
        assert_eq!(logs[0], "idealTree:中文");
        assert_eq!(logs[1], "added 5 packages");
        assert!(task["percent"].as_u64().unwrap() >= 82);
        finish_progress_task_at(&tid, true, "", "", t0 + 200);
    }

    #[test]
    fn record_lifecycle_installed_at_and_status_exposure() {
        use super::super::adapters::detect_all_apps_in;
        use super::super::db::{get_app_preference_conn, open_db_at};

        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-installed-at-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();

        // 安装成功记录 installed_at
        record_lifecycle_installed_at(&conn, "codex", Install, "/fake/codex").unwrap();
        let ts = get_app_preference_conn(&conn, "codex")
            .unwrap()
            .unwrap()
            .installed_at;
        assert!(!ts.is_empty());

        // detect_all_apps_in 暴露 installedAt
        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        let codex = apps.iter().find(|a| a["id"] == "codex").unwrap();
        assert_eq!(codex["installedAt"], ts);

        // 卸载后仍有残留 binaryPath 时不清空
        record_lifecycle_installed_at(&conn, "codex", Uninstall, "/still/here").unwrap();
        assert_eq!(
            get_app_preference_conn(&conn, "codex")
                .unwrap()
                .unwrap()
                .installed_at,
            ts
        );

        // 卸载且 binaryPath 为空时清空 installed_at
        record_lifecycle_installed_at(&conn, "codex", Uninstall, "").unwrap();
        assert_eq!(
            get_app_preference_conn(&conn, "codex")
                .unwrap()
                .unwrap()
                .installed_at,
            ""
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn openclaw_zh_edition_upgrade_reinstall_uninstall_and_config_only_guard() {
        use super::super::adapters::{check_app_update_in, detect_all_apps_in};
        use super::super::db::open_db_at;
        use axum::{routing::get, Router};
        use std::net::Ipv4Addr;
        use tokio::net::TcpListener;

        let oc_meta = app("openclaw");
        assert_eq!(
            oc_meta.alt_install_pkgs,
            vec!["@qingchencloud/openclaw-zh".to_string()]
        );

        // 1. OpenClaw 中文版升级 -> 目标为 @qingchencloud/openclaw-zh@latest
        let mut up_seen = Vec::new();
        let up_res = execute_lifecycle_with_hooks(
            "openclaw",
            Upgrade,
            "",
            |s| {
                up_seen.push(format!("{} {}", s.program, s.args.join(" ")));
                ok_step()
            },
            Vec::new,
            |_| {
                (
                    r"C:\Users\u\AppData\Roaming\npm\openclaw.cmd".into(),
                    "OpenClaw 2026.7.1-zh.2 (2d2ddc4)".into(),
                )
            },
            |_, _| Vec::new(),
            |_| {
                (
                    r"C:\Users\u\AppData\Roaming\npm\openclaw.cmd".into(),
                    "2026.7.2-zh.1".into(),
                )
            },
        )
        .unwrap();
        assert_eq!(
            up_seen,
            ["npm install -g @qingchencloud/openclaw-zh@latest"]
        );
        assert_eq!(up_res["package"], "@qingchencloud/openclaw-zh");

        // 2. OpenClaw 中文版重装 -> 卸载并强制重装 @qingchencloud/openclaw-zh@latest
        let mut re_seen = Vec::new();
        execute_lifecycle_with_hooks(
            "openclaw",
            Reinstall,
            "",
            |s| {
                re_seen.push(format!("{} {}", s.program, s.args.join(" ")));
                ok_step()
            },
            Vec::new,
            |_| ("/usr/local/bin/openclaw".into(), "2026.7.1-ZH.2".into()),
            |_, _| Vec::new(),
            |_| ("/usr/local/bin/openclaw".into(), "2026.7.2-zh.1".into()),
        )
        .unwrap();
        assert_eq!(
            re_seen,
            [
                "npm uninstall -g @qingchencloud/openclaw-zh",
                "npm install -g @qingchencloud/openclaw-zh@latest --force"
            ]
        );

        // 3. OpenClaw 卸载 -> 同时移除 openclaw 与 @qingchencloud/openclaw-zh（并支持 pnpm/bun 附加清理）
        let mut un_seen = Vec::new();
        let un_res = execute_lifecycle_with_hooks(
            "openclaw",
            Uninstall,
            "",
            |s| {
                un_seen.push(format!("{} {}", s.program, s.args.join(" ")));
                ok_step()
            },
            Vec::new,
            |_| {
                (
                    r"C:\Users\u\AppData\Local\pnpm\openclaw.cmd".into(),
                    "2026.7.1-zh.2".into(),
                )
            },
            |_, _| vec!["pnpm".into()],
            |_| (String::new(), String::new()),
        )
        .unwrap();
        assert_eq!(
            un_seen,
            [
                "npm uninstall -g openclaw",
                "npm uninstall -g @qingchencloud/openclaw-zh",
                "pnpm remove -g openclaw",
                "pnpm remove -g @qingchencloud/openclaw-zh",
            ]
        );
        assert_eq!(un_res["fullyRemoved"], true);
        assert_eq!(un_res["remainingBinaryPath"], "");
        assert_eq!(un_res["remainingHint"], "");

        // 4. 仅存在 openclaw.json / kimi config.toml 而无二进制时，installed 必须为 false，configExists 为 true
        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-oc-zh-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        std::fs::write(
            openclaw_dir.join("openclaw.json"),
            r#"{"agents":{"defaults":{"model":{"primary":"openai/gpt-5"}}}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(home.join(".kimi-code")).unwrap();
        std::fs::write(
            home.join(".kimi-code").join("config.toml"),
            "default_model = \"kimi-code/k3-256k\"\n",
        )
        .unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        drop(conn);
        let oc = apps.iter().find(|a| a["id"] == "openclaw").unwrap();
        assert_eq!(oc["installed"], false);
        assert_eq!(oc["configExists"], true);
        let kimi = apps.iter().find(|a| a["id"] == "kimi-code").unwrap();
        assert_eq!(kimi["installed"], false);
        assert_eq!(kimi["configExists"], true);

        // 5. check_app_update_in 对 -zh 版本查询 @qingchencloud/openclaw-zh/latest
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = Router::new().route(
            "/@qingchencloud/openclaw-zh/latest",
            get(|| async { axum::Json(json!({ "version": "2026.7.5-zh.1" })) }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let upd = check_app_update_in(
            Some(&openclaw_dir),
            &home,
            "openclaw".into(),
            Some("OpenClaw 2026.7.1-zh.2 (2d2ddc4)".into()),
            Some(format!("http://127.0.0.1:{port}")),
        )
        .await
        .unwrap();
        assert_eq!(upd["packageName"], "@qingchencloud/openclaw-zh");
        assert_eq!(upd["latestVersion"], "2026.7.5-zh.1");
        assert_eq!(upd["hasUpdate"], true);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn pip_multi_manager_uninstall_and_honest_remaining_binary_report() {
        // 1. aider 卸载同时尝试 uv + pipx + python3 -m pip，任一成功即完成
        let mut seen = Vec::new();
        let res = execute_lifecycle_with_hooks(
            "aider",
            Uninstall,
            "",
            |s| {
                seen.push(format!("{} {}", s.program, s.args.join(" ")));
                if s.program == "python3" {
                    ok_step()
                } else {
                    fail_step("not installed")
                }
            },
            || vec!["uv".into(), "pipx".into(), "python3".into()],
            |_| {
                (
                    r"C:\Users\u\AppData\Local\Programs\Python\Python312\Scripts\aider.exe".into(),
                    "0.86.0".into(),
                )
            },
            |_, _| Vec::new(),
            |_| (String::new(), String::new()),
        )
        .unwrap();
        assert_eq!(
            seen,
            [
                "uv tool uninstall aider-chat",
                "pipx uninstall aider-chat",
                "python3 -m pip uninstall -y aider-chat",
            ]
        );
        assert_eq!(res["fullyRemoved"], true);
        assert_eq!(res["remainingBinaryPath"], "");

        // 2. 外部影子副本残留时，诚实返回 fullyRemoved=false + remainingBinaryPath + remainingSource + remainingHint
        let shadow = r"C:\Users\u\AppData\Local\Microsoft\WinGet\Links\claude.exe";
        let partial = execute_lifecycle_with_hooks(
            "claude-code",
            Uninstall,
            "",
            |_| ok_step(),
            Vec::new,
            |_| {
                (
                    r"C:\Users\u\AppData\Roaming\npm\claude.cmd".into(),
                    "2.1.0".into(),
                )
            },
            |_, _| Vec::new(),
            |_| (shadow.into(), "2.1.0".into()),
        )
        .unwrap();
        assert_eq!(partial["fullyRemoved"], false);
        assert_eq!(partial["remainingBinaryPath"], shadow);
        assert_eq!(partial["remainingSource"], "winget");
        assert_eq!(partial["remainingSourceLabel"], "WinGet");
        let hint = partial["remainingHint"].as_str().unwrap();
        assert!(hint.contains("仍检测到其他来源的程序副本"), "{hint}");
        assert!(hint.contains(shadow), "{hint}");
    }

    #[test]
    fn detect_install_source_classifies_all_managers() {
        let cases = [
            (r"C:\Users\u\AppData\Roaming\npm\openclaw.cmd", "npm"),
            (r"D:\AIData\Dev\npm-global\codex.cmd", "npm"),
            (r"C:\Users\u\AppData\Local\pnpm\openclaw.cmd", "pnpm"),
            (r"C:\Users\u\.bun\bin\openclaw.exe", "bun"),
            (
                r"C:\Users\u\AppData\Roaming\uv\tools\aider-chat\Scripts\aider.exe",
                "uv",
            ),
            ("/Users/u/.local/pipx/venvs/aider-chat/bin/aider", "pipx"),
            (
                r"C:\Users\u\AppData\Local\Programs\Python\Python312\Scripts\aider.exe",
                "pip",
            ),
            ("/opt/homebrew/bin/claude", "homebrew"),
            (
                r"C:\Users\u\AppData\Local\Microsoft\WinGet\Links\claude.exe",
                "winget",
            ),
            (
                r"C:\Users\u\AppData\Local\Microsoft\WindowsApps\python3.exe",
                "windows-store",
            ),
            (r"C:\Users\u\.local\bin\claude.exe", "standalone"),
            (
                "/Applications/Claude.app/Contents/MacOS/Claude",
                "desktop-app",
            ),
            (
                r"C:\Users\u\.openclaw\clawpanel\opencode\runtime\bin\opencode",
                "managed-runtime",
            ),
        ];
        for (p, expected) in cases {
            let (src, label) = detect_install_source(p, None);
            assert_eq!(src, expected, "{p} -> got {src}, want {expected}");
            assert!(!label.is_empty(), "{p} 缺少中文来源标签");
        }
    }

    #[test]
    fn openclaw_zh_empty_bin_guard_node_engine_hint_and_npm_pkg_version_fallback() {
        use crate::commands::switch::adapters::read_npm_package_version_fallback;
        let tmp = std::env::temp_dir().join(format!(
            "clawpanel-rs-e2e-reg-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let zh_dir = tmp
            .join("node_modules")
            .join("@qingchencloud")
            .join("openclaw-zh");
        std::fs::create_dir_all(&zh_dir).unwrap();
        // 空 binary_path 时绝不误判
        assert!(!is_openclaw_zh_installed("", ""));
        let fake_bin = tmp.join("openclaw.cmd");
        std::fs::write(&fake_bin, "@echo off\r\n").unwrap();
        let fake_bin_str = fake_bin.to_string_lossy().into_owned();
        // 仅有空目录无 package.json 时仍返回 false
        assert!(!is_openclaw_zh_installed("", &fake_bin_str));
        std::fs::write(
            zh_dir.join("package.json"),
            r#"{"name":"@qingchencloud/openclaw-zh","version":"2026.7.5-zh.1"}"#,
        )
        .unwrap();
        assert!(is_openclaw_zh_installed("", &fake_bin_str));

        // npm package.json 兜底版本读取
        let gemini_dir = tmp.join("node_modules").join("@google").join("gemini-cli");
        std::fs::create_dir_all(&gemini_dir).unwrap();
        std::fs::write(
            gemini_dir.join("package.json"),
            r#"{"name":"@google/gemini-cli","version":"0.74.1"}"#,
        )
        .unwrap();
        let gemini_bin = tmp.join("gemini.cmd");
        std::fs::write(&gemini_bin, "@echo off\r\n").unwrap();
        let gemini_meta = find_catalog_app("gemini-cli").unwrap();
        assert_eq!(
            read_npm_package_version_fallback(&gemini_bin.to_string_lossy(), gemini_meta),
            "0.74.1"
        );

        // Node 版本门槛报错剥离尾部日志路径并给出中文升级提示
        let oc_meta = find_catalog_app("openclaw").unwrap();
        let plan = build_lifecycle_plan(oc_meta, Install, "", "").unwrap();
        let err = describe_failure(
            Install,
            &plan,
            &StepOutcome {
                ok: false,
                code: Some(1),
                stdout: String::new(),
                stderr: "npm error [openclaw] error: this OpenClaw release requires Node >=24.16.0 <25 || >=26.1.0.\nnpm error A complete log of this run can be found in: /tmp/debug.log".into(),
            },
        );
        assert!(err.contains("requires Node >=24.16.0"), "{err}");
        assert!(
            err.contains("当前本机 Node.js 版本不满足该工具运行要求"),
            "{err}"
        );
        assert!(!err.contains("A complete log of this run"), "{err}");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn lifecycle_timeouts_kill_tree_and_proxy_pypi_priority_work() {
        use crate::commands::switch::db::{open_db_at, set_meta_json_conn};

        let tmp = std::env::temp_dir().join(format!(
            "clawpanel-rs-life-timeout-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        // 1. switch.db outbound_proxy 优先于 clawpanel.json networkProxy，并透传 pypiMirror
        std::fs::write(
            tmp.join("clawpanel.json"),
            r#"{"networkProxy":"http://127.0.0.1:1080","pypiMirror":"https://pypi.tuna.tsinghua.edu.cn/simple"}"#,
        )
        .unwrap();
        let conn = open_db_at(&tmp).unwrap();
        set_meta_json_conn(
            &conn,
            "outbound_proxy",
            &json!({ "enabled": true, "url": "http://127.0.0.1:7899", "noProxy": "localhost,127.0.0.1" }),
        )
        .unwrap();
        drop(conn);

        let pairs = collect_lifecycle_env_pairs(&tmp);
        let find_val = |k: &str| {
            pairs
                .iter()
                .find(|(pk, _)| pk == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(find_val("HTTP_PROXY"), Some("http://127.0.0.1:7899"));
        assert_eq!(find_val("HTTPS_PROXY"), Some("http://127.0.0.1:7899"));
        assert_eq!(
            find_val("UV_DEFAULT_INDEX"),
            Some("https://pypi.tuna.tsinghua.edu.cn/simple")
        );
        assert_eq!(
            find_val("PIP_INDEX_URL"),
            Some("https://pypi.tuna.tsinghua.edu.cn/simple")
        );

        // 2. 空闲超时与硬超时验证（跨平台短等待命令）
        let idle_step = if cfg!(windows) {
            LifecycleStep {
                program: "powershell.exe".into(),
                args: vec![
                    "-NoProfile".into(),
                    "-Command".into(),
                    "Start-Sleep -Seconds 10".into(),
                ],
                tolerate_failure: false,
                only_if_prev_failed: false,
            }
        } else {
            LifecycleStep {
                program: "sh".into(),
                args: vec!["-c".into(), "sleep 10".into()],
                tolerate_failure: false,
                only_if_prev_failed: false,
            }
        };
        let r_idle = run_step_with_timeouts(
            &idle_step,
            None,
            &tmp,
            Duration::from_millis(250),
            Duration::from_secs(5),
        );
        assert!(!r_idle.ok);
        assert!(r_idle.stderr.contains("空闲超时"), "{}", r_idle.stderr);

        let hard_step = if cfg!(windows) {
            LifecycleStep {
                program: "powershell.exe".into(),
                args: vec![
                    "-NoProfile".into(),
                    "-Command".into(),
                    "while ($true) { Write-Output 'tick'; Start-Sleep -Milliseconds 60 }".into(),
                ],
                tolerate_failure: false,
                only_if_prev_failed: false,
            }
        } else {
            LifecycleStep {
                program: "sh".into(),
                args: vec![
                    "-c".into(),
                    "while true; do echo tick; sleep 0.05; done".into(),
                ],
                tolerate_failure: false,
                only_if_prev_failed: false,
            }
        };
        let r_hard = run_step_with_timeouts(
            &hard_step,
            None,
            &tmp,
            Duration::from_secs(5),
            Duration::from_millis(350),
        );
        assert!(!r_hard.ok);
        assert!(r_hard.stderr.contains("硬超时"), "{}", r_hard.stderr);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
