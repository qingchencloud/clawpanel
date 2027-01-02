//! 17 大 AI CLI / IDE / 受管引擎统一适配器（Rust 桌面端）
//!
//! 元数据与跨平台路径统一由 `catalog.rs`（嵌入 `scripts/switch/app-catalog.json`）驱动，
//! 严格遵循「Dry-run Diff 预览 -> 原子快照备份 -> 精准 Patch -> 回读校验 -> 失败自动回滚」。

use super::catalog::{
    app_catalog, canonical_app_id, detect_desktop_app_installed, detect_install_source,
    find_catalog_app, legacy_app_aliases, resolve_app_paths, CatalogApp, InstallMethod,
    ResolvedAppPaths,
};
use super::db::{
    get_app_binding_conn, get_app_preference_conn, get_meta_json_conn, get_provider_private_conn,
    get_router_settings_conn, list_app_bindings_conn, list_app_preferences_conn,
    list_mcp_servers_conn, list_prompt_presets_conn, list_providers_private_conn,
    list_skill_registry_conn, set_meta_json_conn, upsert_app_binding_conn, AppBindingRecord,
    AppPreferenceRecord, ProviderRecord,
};
use super::env_check::scan_env_conflicts_in;
use super::presets_net::{
    get_cached_http_client, resolve_official_provider, validate_outbound_url,
};
use super::router::probe::stream_check_provider_in;
use super::snapshot::{capture_snapshot, restore_snapshot, unified_diff, write_text_atomic};
use regex::Regex;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyIntent {
    pub app_id: String,
    #[serde(default = "default_direct")]
    pub route_mode: String,
    #[serde(default)]
    pub provider_id: String,
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub tier_models: Value,
    #[serde(default)]
    pub failover_chain: Option<Vec<String>>,
    #[serde(default)]
    pub failover_enabled: Option<bool>,
    #[serde(default)]
    pub official_fallback: Option<bool>,
}

fn default_direct() -> String {
    "direct".into()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedFile {
    pub path: String,
    pub exists: bool,
    pub changed: bool,
    #[serde(skip_serializing)]
    pub after: String,
    pub diff: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPlan {
    pub app_id: String,
    pub route_mode: String,
    pub provider_id: String,
    pub model_id: String,
    pub files: Vec<PlannedFile>,
    pub warnings: Vec<String>,
}

fn default_home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(up) = std::env::var("USERPROFILE") {
            let trimmed = up.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    dirs::home_dir().unwrap_or_default()
}

#[cfg(any(windows, test))]
const WIN_EXE_EXT_PRIORITY: &[&str] = &[".exe", ".com", ".cmd", ".bat"];
const VERSION_CACHE_TTL: Duration = Duration::from_secs(20);
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_millis(5000);

static VERSION_CACHE: OnceLock<Mutex<HashMap<String, (Instant, String)>>> = OnceLock::new();

/// 安装 / 升级 / 重装 / 卸载后清空版本与占位脚本探测缓存，保证下一次状态检测读到真实结果
pub(super) fn clear_version_cache() {
    if let Some(cache) = VERSION_CACHE.get() {
        if let Ok(mut guard) = cache.lock() {
            guard.clear();
        }
    }
}

/// Windows `where` 候选列表按 `.exe > .com > .cmd > .bat` 严格优先级筛选，彻底忽略无扩展名 POSIX sh 脚本
#[cfg(any(windows, test))]
pub(crate) fn select_windows_binary<S: AsRef<str>>(candidates: &[S]) -> Option<String> {
    let cleaned: Vec<&str> = candidates
        .iter()
        .map(|s| s.as_ref().trim())
        .filter(|s| !s.is_empty())
        .collect();
    for ext in WIN_EXE_EXT_PRIORITY {
        if let Some(found) = cleaned
            .iter()
            .find(|p| p.to_ascii_lowercase().ends_with(ext))
        {
            return Some((*found).to_string());
        }
    }
    None
}

#[cfg(windows)]
fn collect_windows_fallback_dirs(bin: &str, home_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_dir = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !dirs.contains(&p) {
            dirs.push(p);
        }
    };
    push_dir(home_dir.join(".local").join("bin"));
    if let Ok(appdata) = std::env::var("APPDATA") {
        let trimmed = appdata.trim();
        if !trimmed.is_empty() {
            push_dir(PathBuf::from(trimmed).join("npm"));
        }
    }
    if let Ok(prefix) = std::env::var("NPM_CONFIG_PREFIX") {
        let trimmed = prefix.trim();
        if !trimmed.is_empty() {
            push_dir(PathBuf::from(trimmed));
        }
    }
    push_dir(home_dir.join(".npm-global"));
    push_dir(home_dir.join(".npm-global").join("bin"));
    push_dir(home_dir.join(".volta").join("bin"));

    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let trimmed = local.trim();
        if !trimmed.is_empty() {
            let local_p = PathBuf::from(trimmed);
            push_dir(local_p.join("Microsoft").join("WinGet").join("Links"));
            let programs = local_p.join("Programs");
            // 仅探测 CLI bin 子目录，避免将 Electron 桌面端 GUI 主程序（如 Kimi.exe / ZCode.exe）误识别为 CLI
            push_dir(programs.join(bin).join("bin"));
            push_dir(programs.join(bin).join("resources").join("app").join("bin"));
            let subdirs: &[&str] = match bin.to_ascii_lowercase().as_str() {
                "qoder" => &[r"Qoder\bin", r"Qoder\resources\app\bin"],
                "kimi" => &[r"Kimi Code\bin", r"Kimi Code\resources\app\bin"],
                "zcode" => &[r"ZCode\bin", r"ZCode\resources\app\bin"],
                "opencode" => &[r"@opencode-aidesktop\resources\app\bin", r"OpenCode\bin"],
                "openclaw" => &["OpenClaw"],
                "devin" => &[r"Devin\bin", r"Devin Desktop\bin"],
                "grok" => &[r"Grok Desktop\bin", r"Grok Build\bin", r"Grok\bin"],
                "windsurf" => &[r"Windsurf\bin"],
                "cursor" => &[r"cursor\resources\app\bin"],
                "kiro" => &[r"Kiro\bin", r"Kiro\resources\app\bin"],
                "codebuddy" => &[r"CodeBuddy\bin", r"WorkBuddy\bin"],
                _ => &[],
            };
            for rel in subdirs {
                push_dir(programs.join(rel));
            }
            if bin.eq_ignore_ascii_case("xtcli") {
                push_dir(local_p.join("心甜Claw"));
            }
        }
    }
    if bin.eq_ignore_ascii_case("qoder") {
        for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(pf) = std::env::var(env_key) {
                let trimmed = pf.trim();
                if !trimmed.is_empty() {
                    push_dir(PathBuf::from(trimmed).join("Qoder IDE").join("bin"));
                }
            }
        }
    }
    dirs
}

#[cfg(windows)]
fn find_windows_fallback_binary(bin: &str, home_dir: &Path) -> Option<String> {
    let dirs = collect_windows_fallback_dirs(bin, home_dir);
    let lower = bin.to_ascii_lowercase();
    let has_explicit_ext = WIN_EXE_EXT_PRIORITY.iter().any(|ext| lower.ends_with(ext));
    if has_explicit_ext {
        for dir in &dirs {
            let candidate = dir.join(bin);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
        return None;
    }
    for ext in WIN_EXE_EXT_PRIORITY {
        for dir in &dirs {
            let candidate = dir.join(format!("{bin}{ext}"));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

pub(super) fn find_binary_in(bin: &str, home_dir: &Path) -> Option<String> {
    let clean = bin.trim();
    if clean.is_empty() {
        return None;
    }
    let path_env = crate::commands::enhanced_path();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("where");
        cmd.arg(clean)
            .env("PATH", path_env)
            .creation_flags(0x08000000);
        if let Ok(out) = cmd.output() {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let lines: Vec<&str> = stdout.lines().collect();
            if let Some(picked) = select_windows_binary(&lines) {
                return Some(picked);
            }
        }
        find_windows_fallback_binary(clean, home_dir)
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new("which");
        cmd.arg(clean).env("PATH", path_env);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                if let Some(first) = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .map(str::trim)
                    .find(|s| !s.is_empty())
                {
                    return Some(first.to_string());
                }
            }
        }
        let local_bin = home_dir.join(".local").join("bin").join(clean);
        if local_bin.is_file() {
            return Some(local_bin.to_string_lossy().into_owned());
        }
        None
    }
}

fn build_version_cache_key(bin_path: &str) -> String {
    match std::fs::metadata(bin_path) {
        Ok(meta) => {
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            format!("{bin_path}|{mtime_ns}|{}", meta.len())
        }
        Err(_) => bin_path.to_string(),
    }
}

struct CommandProbeOutput {
    ok: bool,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
}

/// 带超时地探测命令能否以退出码 0 结束（供生命周期模块探测 uv / Python 执行器）
pub(super) fn probe_succeeds(bin: &str, args: &[&str], timeout: Duration) -> bool {
    probe_command_output(bin, args, timeout, None).ok
}

fn probe_command_output(
    bin_path: &str,
    args: &[&str],
    timeout: Duration,
    extra_env: Option<(&str, &str)>,
) -> CommandProbeOutput {
    if bin_path.trim().is_empty() {
        return CommandProbeOutput {
            ok: false,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
        };
    }
    let mut cmd = {
        #[cfg(windows)]
        {
            let lower = bin_path.to_ascii_lowercase();
            if lower.ends_with(".cmd") || lower.ends_with(".bat") {
                let mut c = Command::new("cmd.exe");
                c.args(["/d", "/c", bin_path]);
                c.args(args);
                c
            } else {
                let mut c = Command::new(bin_path);
                c.args(args);
                c
            }
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new(bin_path);
            c.args(args);
            c
        }
    };
    cmd.env("PATH", crate::commands::enhanced_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some((k, v)) = extra_env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let Ok(mut child) = cmd.spawn() else {
        return CommandProbeOutput {
            ok: false,
            exit_code: None,
            stdout: String::new(),
            stderr: String::new(),
        };
    };
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();
    let (tx_out, rx_out) = mpsc::channel();
    let (tx_err, rx_err) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(out) = stdout_handle {
            let _ = out.take(16384).read_to_end(&mut buf);
        }
        let _ = tx_out.send(buf);
    });
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(err) = stderr_handle {
            let _ = err.take(8192).read_to_end(&mut buf);
        }
        let _ = tx_err.send(buf);
    });

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out_buf = rx_out
                    .recv_timeout(Duration::from_millis(200))
                    .unwrap_or_default();
                let err_buf = rx_err
                    .recv_timeout(Duration::from_millis(200))
                    .unwrap_or_default();
                return CommandProbeOutput {
                    ok: status.success(),
                    exit_code: status.code(),
                    stdout: String::from_utf8_lossy(&out_buf).into_owned(),
                    stderr: String::from_utf8_lossy(&err_buf).into_owned(),
                };
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return CommandProbeOutput {
                        ok: false,
                        exit_code: None,
                        stdout: String::new(),
                        stderr: String::new(),
                    };
                }
                std::thread::sleep(Duration::from_millis(12));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return CommandProbeOutput {
                    ok: false,
                    exit_code: None,
                    stdout: String::new(),
                    stderr: String::new(),
                };
            }
        }
    }
}

/// 拦截 Qoder IDE 附带的假 CLI 占位脚本（退出码 127 且输出包含 not installed）
fn is_broken_cli_stub(app_id: &str, bin_path: &str) -> bool {
    if app_id != "qoder-cli" || bin_path.trim().is_empty() {
        return false;
    }
    let cache_key = format!("stub|{}", build_version_cache_key(bin_path));
    let now = Instant::now();
    let cache_lock = VERSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache_lock.lock() {
        if let Some((expires_at, val)) = guard.get(&cache_key) {
            if now < *expires_at {
                return val == "1";
            }
        }
    }
    let res = probe_command_output(bin_path, &["--version"], VERSION_PROBE_TIMEOUT, None);
    let combined = format!("{}\n{}", res.stdout, res.stderr).to_ascii_lowercase();
    let is_stub = !res.ok && (res.exit_code == Some(127) || combined.contains("not installed"));
    if let Ok(mut guard) = cache_lock.lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(
            cache_key,
            (
                Instant::now() + VERSION_CACHE_TTL,
                if is_stub { "1" } else { "0" }.to_string(),
            ),
        );
    }
    is_stub
}

/// Windows PE ProductVersion/FileVersion 兜底读取（仅当 CLI 与缓存均不可用时触发，结果带缓存）
fn read_windows_exe_version_fast(exe_path: &Path) -> String {
    #[cfg(not(windows))]
    {
        let _ = exe_path;
        String::new()
    }
    #[cfg(windows)]
    {
        if !exe_path.is_file() {
            return String::new();
        }
        let exe_str = exe_path.to_string_lossy().into_owned();
        let cache_key = format!("pever|{}", build_version_cache_key(&exe_str));
        let now = Instant::now();
        let cache_lock = VERSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(guard) = cache_lock.lock() {
            if let Some((expires_at, cached_ver)) = guard.get(&cache_key) {
                if now < *expires_at {
                    return cached_ver.clone();
                }
            }
        }
        let ps_script = "$v=(Get-Item -LiteralPath $env:CLAWPANEL_PE_TARGET).VersionInfo; if($v.ProductVersion){$v.ProductVersion}elseif($v.FileVersion){$v.FileVersion}";
        let res = probe_command_output(
            "powershell.exe",
            &["-NoProfile", "-NonInteractive", "-Command", ps_script],
            Duration::from_millis(2000),
            Some(("CLAWPANEL_PE_TARGET", &exe_str)),
        );
        let version = if res.ok {
            extract_semver(res.stdout.trim(), false)
        } else {
            String::new()
        };
        if let Ok(mut guard) = cache_lock.lock() {
            if guard.len() > 256 {
                guard.clear();
            }
            guard.insert(
                cache_key,
                (Instant::now() + VERSION_CACHE_TTL, version.clone()),
            );
        }
        version
    }
}

/// 当慢启动 npm CLI（如低配 Linux 上的 gemini-cli）执行 `--version` 超时时，从邻近 package.json 毫秒级兜底读取版本号
pub(super) fn read_npm_package_version_fallback(bin_path: &str, meta: &CatalogApp) -> String {
    if bin_path.trim().is_empty() || meta.install_method() != InstallMethod::Npm {
        return String::new();
    }
    let pkgs = meta.all_install_pkgs();
    if pkgs.is_empty() {
        return String::new();
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(bin_dir) = Path::new(bin_path).parent() {
        for pkg in &pkgs {
            let mut p1 = bin_dir.join("node_modules");
            let mut p2 = bin_dir.join("..").join("lib").join("node_modules");
            for seg in pkg.split('/') {
                p1.push(seg);
                p2.push(seg);
            }
            candidates.push(p1.join("package.json"));
            candidates.push(p2.join("package.json"));
        }
    }
    if let Ok(real) = std::fs::canonicalize(bin_path) {
        let mut cur = real.parent().map(Path::to_path_buf);
        for _ in 0..4 {
            let Some(dir) = cur else { break };
            candidates.push(dir.join("package.json"));
            cur = dir.parent().map(Path::to_path_buf);
        }
    }
    for pkg_json in candidates {
        if !pkg_json.is_file() {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&pkg_json) {
            if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                let name = doc
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let ver = doc
                    .get("version")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if !ver.is_empty() && (name.is_empty() || pkgs.iter().any(|p| p == name)) {
                    return ver.to_string();
                }
            }
        }
    }
    String::new()
}

pub(super) fn read_version_fast(bin_path: &str) -> String {
    read_version_fast_with_timeout(bin_path, VERSION_PROBE_TIMEOUT)
}

pub(super) fn read_version_fast_with_timeout(bin_path: &str, timeout: Duration) -> String {
    if bin_path.trim().is_empty() {
        return String::new();
    }
    let cache_key = build_version_cache_key(bin_path);
    let now = Instant::now();
    let cache_lock = VERSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache_lock.lock() {
        if let Some((expires_at, cached_ver)) = guard.get(&cache_key) {
            if now < *expires_at {
                return cached_ver.clone();
            }
        }
    }

    let res = probe_command_output(bin_path, &["--version"], timeout, None);
    // 严格仅接受退出码为 0 的输出，拒绝诸如 qoder.cmd exit 127 或损坏 shim exit 103 的错误信息
    let version = if res.ok {
        let first = res
            .stdout
            .trim()
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("");
        first.chars().take(64).collect()
    } else {
        String::new()
    };

    if let Ok(mut guard) = cache_lock.lock() {
        if guard.len() > 256 {
            guard.clear();
        }
        guard.insert(
            cache_key,
            (Instant::now() + VERSION_CACHE_TTL, version.clone()),
        );
    }
    version
}

fn read_text_or_empty(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

/// 剥离 JSONC 注释（`//`、`/* */`）与尾随逗号（仅在字符串外部生效，无内存泄漏）
pub(crate) fn strip_jsonc(raw: &str) -> String {
    let input = raw.trim_start_matches('\u{feff}');
    let mut no_comments = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    let mut in_string = false;
    let mut escaped = false;

    while let Some(c) = chars.next() {
        if in_string {
            no_comments.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        if c == '"' {
            in_string = true;
            no_comments.push(c);
            continue;
        }
        if c == '/' {
            match chars.peek().copied() {
                Some('/') => {
                    chars.next();
                    while let Some(nc) = chars.next() {
                        if nc == '\n' {
                            no_comments.push('\n');
                            break;
                        }
                        if nc == '\r' {
                            no_comments.push('\r');
                            if chars.peek().copied() == Some('\n') {
                                no_comments.push(chars.next().unwrap());
                            }
                            break;
                        }
                    }
                    continue;
                }
                Some('*') => {
                    chars.next();
                    while let Some(nc) = chars.next() {
                        if nc == '\n' {
                            no_comments.push('\n');
                        } else if nc == '*' && chars.peek().copied() == Some('/') {
                            chars.next();
                            break;
                        }
                    }
                    continue;
                }
                _ => {}
            }
        }
        no_comments.push(c);
    }

    // 清除对象或数组闭合前的合法尾随逗号
    let mut out = String::with_capacity(no_comments.len());
    let vec_chars: Vec<char> = no_comments.chars().collect();
    in_string = false;
    escaped = false;
    for i in 0..vec_chars.len() {
        let c = vec_chars[i];
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        if c == '"' {
            in_string = true;
            out.push(c);
            continue;
        }
        if c == ',' {
            let mut j = i + 1;
            while j < vec_chars.len() && vec_chars[j].is_whitespace() {
                j += 1;
            }
            if j < vec_chars.len() && (vec_chars[j] == '}' || vec_chars[j] == ']') {
                continue;
            }
        }
        out.push(c);
    }
    out
}

/// 严格解析 JSON/JSONC 对象，拒绝静默回退为空对象以免覆盖既有配置
pub(crate) fn parse_jsonc_object(raw: &str, label: &str) -> Result<Value, String> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    let cleaned = strip_jsonc(raw);
    if cleaned.trim().is_empty() {
        return Ok(json!({}));
    }
    let val: Value = serde_json::from_str(&cleaned).map_err(|e| {
        format!("配置文件 {label} 不是合法的 JSON/JSONC（已中止写入以防覆盖原配置）: {e}")
    })?;
    if !val.is_object() {
        return Err(format!(
            "配置文件 {label} 根节点必须是 JSON 对象（已中止写入以防覆盖原配置）"
        ));
    }
    Ok(val)
}

/// 严格读取配置文件为 JSON 对象（仅文件不存在或空白时返回 `{}`）
pub(crate) fn read_json_object_strict(path: &Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => parse_jsonc_object(&raw, &path.to_string_lossy()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!("读取配置文件 {} 失败: {e}", path.display())),
    }
}

/// 仅用于只读扫描探针的宽松 JSONC 读取
fn read_json_object_best_effort(path: &Path) -> Value {
    read_json_object_strict(path).unwrap_or_else(|_| json!({}))
}

/// 严格校验非空 YAML 文档必须可解析且顶层为 Mapping 或空文档（注释）
fn validate_yaml_mapping_strict(raw: &str, label: &str) -> Result<(), String> {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let val: serde_yaml::Value = serde_yaml::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("YAML 配置 {label} 解析失败（已中止写入以防覆盖原配置）: {e}"))?;
    match val {
        serde_yaml::Value::Null | serde_yaml::Value::Mapping(_) => Ok(()),
        _ => Err(format!(
            "YAML 配置 {label} 根节点必须是键值映射（已中止写入以防覆盖原配置）"
        )),
    }
}

fn patch_aider_yaml_preserving_comments(
    source: &str,
    entries: &[(&str, Option<&str>)],
) -> Result<String, String> {
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut lines: Vec<Option<String>> = if source.is_empty() {
        Vec::new()
    } else {
        source
            .split('\n')
            .map(|l| Some(l.trim_end_matches('\r').to_string()))
            .collect()
    };
    if lines.last().is_some_and(|l| l.as_deref() == Some("")) {
        lines.pop();
    }
    let mut remaining: Vec<(&str, Option<&str>)> = entries.to_vec();
    for slot in &mut lines {
        let Some(line) = slot.as_ref() else {
            continue;
        };
        if line.starts_with(' ') || line.starts_with('\t') || line.trim_start().starts_with('#') {
            continue;
        }
        let Some((k_part, _)) = line.split_once(':') else {
            continue;
        };
        let key = k_part.trim();
        if let Some(pos) = remaining.iter().position(|(k, _)| *k == key) {
            let (_, val_opt) = remaining.remove(pos);
            match val_opt.filter(|v| !v.is_empty()) {
                None => *slot = None,
                Some(val) => {
                    let encoded = serde_json::to_string(val).map_err(|e| e.to_string())?;
                    *slot = Some(format!("{key}: {encoded}"));
                }
            }
        }
    }
    let mut out: Vec<String> = lines.into_iter().flatten().collect();
    for (k, val_opt) in remaining {
        if let Some(val) = val_opt.filter(|v| !v.is_empty()) {
            let encoded = serde_json::to_string(val).map_err(|e| e.to_string())?;
            out.push(format!("{k}: {encoded}"));
        }
    }
    let joined = out.join(eol);
    if joined.is_empty() {
        Ok(String::new())
    } else {
        Ok(format!("{joined}{eol}"))
    }
}

const COMMON_CONFIG_META_KEY: &str = "common_config_snippets";

fn default_common_config_doc() -> Value {
    json!({
        "global": {},
        "apps": {},
    })
}

fn validate_common_snippet_value(app_id: Option<&str>, val: &Value) -> Result<Value, String> {
    if val.is_null() {
        return Ok(Value::Null);
    }
    if val.is_object() {
        return Ok(val.clone());
    }
    if let Some(raw) = val.as_str() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(Value::Null);
        }
        let is_toml_app = matches!(app_id, Some("codex" | "chatgpt" | "kimi-code" | "grok-cli"));
        if is_toml_app && !trimmed.starts_with('{') {
            trimmed
                .parse::<toml_edit::DocumentMut>()
                .map_err(|e| format!("通用配置 TOML 片段语法无效: {e}"))?;
            return Ok(Value::String(raw.to_string()));
        }
        let parsed = parse_jsonc_object(raw, "通用配置片段")?;
        return Ok(parsed);
    }
    Err("通用配置片段必须是 JSON 对象或合法的 JSONC/TOML 文本".into())
}

pub fn get_common_config_in(conn: &Connection, app_id: Option<&str>) -> Result<Value, String> {
    let mut doc = get_meta_json_conn(conn, COMMON_CONFIG_META_KEY)?
        .filter(Value::is_object)
        .unwrap_or_else(default_common_config_doc);
    if !doc.get("global").is_some_and(Value::is_object) {
        doc["global"] = json!({});
    }
    if !doc.get("apps").is_some_and(Value::is_object) {
        doc["apps"] = json!({});
    }
    let clean_app = app_id.map(str::trim).unwrap_or("");
    let snippet = if clean_app.is_empty() {
        doc.get("global").cloned().unwrap_or_else(|| json!({}))
    } else {
        doc.get("apps")
            .and_then(|a| a.get(clean_app))
            .cloned()
            .unwrap_or_else(|| json!({}))
    };
    Ok(json!({
        "global": doc["global"],
        "apps": doc["apps"],
        "appId": clean_app,
        "snippet": snippet,
    }))
}

pub fn save_common_config_in(
    conn: &Connection,
    app_id: Option<&str>,
    snippet: Option<Value>,
    global: Option<Value>,
    apps: Option<Value>,
) -> Result<Value, String> {
    let mut doc = get_meta_json_conn(conn, COMMON_CONFIG_META_KEY)?
        .filter(Value::is_object)
        .unwrap_or_else(default_common_config_doc);
    if !doc.get("global").is_some_and(Value::is_object) {
        doc["global"] = json!({});
    }
    if !doc.get("apps").is_some_and(Value::is_object) {
        doc["apps"] = json!({});
    }
    if let Some(g) = global {
        let validated = validate_common_snippet_value(None, &g)?;
        doc["global"] = if validated.is_null() {
            json!({})
        } else {
            validated
        };
    }
    if let Some(a) = apps {
        let Some(map) = a.as_object() else {
            return Err("apps 通用配置必须为对象".into());
        };
        let mut next_apps = serde_json::Map::new();
        for (k, v) in map {
            let clean_k = k.trim();
            if clean_k.is_empty() {
                continue;
            }
            let validated = validate_common_snippet_value(Some(clean_k), v)?;
            if !validated.is_null() {
                next_apps.insert(clean_k.to_string(), validated);
            }
        }
        doc["apps"] = Value::Object(next_apps);
    }
    let clean_app = app_id.map(str::trim).unwrap_or("");
    if let Some(s) = snippet {
        if clean_app.is_empty() {
            let validated = validate_common_snippet_value(None, &s)?;
            doc["global"] = if validated.is_null() {
                json!({})
            } else {
                validated
            };
        } else {
            let validated = validate_common_snippet_value(Some(clean_app), &s)?;
            if let Some(apps_obj) = doc.get_mut("apps").and_then(Value::as_object_mut) {
                if validated.is_null() {
                    apps_obj.remove(clean_app);
                } else {
                    apps_obj.insert(clean_app.to_string(), validated);
                }
            }
        }
    }
    set_meta_json_conn(conn, COMMON_CONFIG_META_KEY, &doc)?;
    get_common_config_in(
        conn,
        if clean_app.is_empty() {
            None
        } else {
            Some(clean_app)
        },
    )
}

fn deep_merge_json_values(target: &mut Value, overlay: &Value) {
    let (Some(t_map), Some(o_map)) = (target.as_object_mut(), overlay.as_object()) else {
        return;
    };
    for (k, v) in o_map {
        if let (Some(existing), true) = (t_map.get_mut(k), v.is_object()) {
            if existing.is_object() {
                deep_merge_json_values(existing, v);
                continue;
            }
        }
        t_map.insert(k.clone(), v.clone());
    }
}

/// 检测文本中是否在 JSON 字符串外部包含 `//` 或 `/* */` 注释
pub(crate) fn has_jsonc_comments(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && (bytes[i + 1] == b'/' || bytes[i + 1] == b'*') {
            return true;
        }
        i += 1;
    }
    false
}

#[derive(Debug, Clone)]
struct JsoncPropSpan {
    key: String,
    key_start: usize,
    val_start: usize,
    val_end: usize,
    comma_idx: Option<usize>,
}

#[derive(Debug, Clone)]
struct JsoncObjLayout {
    close_brace: usize,
    props: Vec<JsoncPropSpan>,
}

fn jsonc_skip_trivia(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'/' {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b'*' {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(bytes.len());
                continue;
            }
        }
        break;
    }
    i
}

fn jsonc_scan_string_end(bytes: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'"' {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn jsonc_scan_compound_end(bytes: &[u8], start: usize, open: u8, close: u8) -> usize {
    let mut i = start;
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'/' {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b'*' {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(bytes.len());
                continue;
            }
        }
        if b == open {
            depth += 1;
        } else if b == close {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return i + 1;
            }
        }
        i += 1;
    }
    bytes.len()
}

fn jsonc_scan_value_end(bytes: &[u8], start: usize) -> usize {
    if start >= bytes.len() {
        return start;
    }
    match bytes[start] {
        b'"' => jsonc_scan_string_end(bytes, start),
        b'{' => jsonc_scan_compound_end(bytes, start, b'{', b'}'),
        b'[' => jsonc_scan_compound_end(bytes, start, b'[', b']'),
        _ => {
            let mut i = start;
            while i < bytes.len() {
                let b = bytes[i];
                if b.is_ascii_whitespace()
                    || matches!(b, b',' | b'}' | b']')
                    || (b == b'/'
                        && i + 1 < bytes.len()
                        && (bytes[i + 1] == b'/' || bytes[i + 1] == b'*'))
                {
                    break;
                }
                i += 1;
            }
            i
        }
    }
}

fn jsonc_scan_object_layout(raw: &str, open_brace: usize) -> Option<JsoncObjLayout> {
    let bytes = raw.as_bytes();
    if bytes.get(open_brace).copied() != Some(b'{') {
        return None;
    }
    let mut i = jsonc_skip_trivia(bytes, open_brace + 1);
    let mut props = Vec::new();
    while i < bytes.len() {
        if bytes[i] == b'}' {
            return Some(JsoncObjLayout {
                close_brace: i,
                props,
            });
        }
        if bytes[i] != b'"' {
            return None;
        }
        let key_start = i;
        let key_end = jsonc_scan_string_end(bytes, key_start);
        let key: String = serde_json::from_str(&raw[key_start..key_end]).ok()?;
        let after_key = jsonc_skip_trivia(bytes, key_end);
        if bytes.get(after_key).copied() != Some(b':') {
            return None;
        }
        let val_start = jsonc_skip_trivia(bytes, after_key + 1);
        let val_end = jsonc_scan_value_end(bytes, val_start);
        let after_val = jsonc_skip_trivia(bytes, val_end);
        let (comma_idx, next_pos) = if bytes.get(after_val).copied() == Some(b',') {
            (Some(after_val), jsonc_skip_trivia(bytes, after_val + 1))
        } else {
            (None, after_val)
        };
        props.push(JsoncPropSpan {
            key,
            key_start,
            val_start,
            val_end,
            comma_idx,
        });
        i = next_pos;
    }
    None
}

fn jsonc_line_indent_at(raw: &str, pos: usize) -> String {
    let before = &raw[..pos.min(raw.len())];
    let line_start = before.rfind('\n').map(|idx| idx + 1).unwrap_or(0);
    raw[line_start..pos.min(raw.len())]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect()
}

fn format_json_indented(val: &Value, prop_indent: &str, eol: &str) -> Result<String, String> {
    let pretty = serde_json::to_string_pretty(val).map_err(|e| e.to_string())?;
    let mut lines = pretty.split('\n');
    let Some(first) = lines.next() else {
        return Ok(String::new());
    };
    let mut out = String::from(first);
    for line in lines {
        out.push_str(eol);
        out.push_str(prop_indent);
        out.push_str(line);
    }
    Ok(out)
}

#[derive(Debug, Clone)]
struct JsoncEdit {
    start: usize,
    end: usize,
    text: String,
    order: usize,
}

#[allow(clippy::too_many_arguments)]
fn collect_jsonc_diff_edits(
    raw: &str,
    obj_open: usize,
    before_obj: &serde_json::Map<String, Value>,
    after_obj: &serde_json::Map<String, Value>,
    parent_indent: &str,
    eol: &str,
    edits: &mut Vec<JsoncEdit>,
    seq: &mut usize,
) -> Result<(), String> {
    let layout = jsonc_scan_object_layout(raw, obj_open)
        .ok_or_else(|| "JSONC 对象布局扫描失败".to_string())?;
    let prop_indent = layout
        .props
        .first()
        .map(|p| jsonc_line_indent_at(raw, p.key_start))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{parent_indent}  "));

    let mut existing_keys = HashSet::new();
    let mut kept_props: Vec<&JsoncPropSpan> = Vec::new();
    for p in &layout.props {
        existing_keys.insert(p.key.as_str());
        if after_obj.contains_key(&p.key) {
            kept_props.push(p);
        }
    }

    // 处理已删除的键
    for prop in &layout.props {
        if after_obj.contains_key(&prop.key) {
            continue;
        }
        let line_start = raw[..prop.key_start]
            .rfind('\n')
            .map(|idx| idx + 1)
            .unwrap_or(0);
        let prefix_ws = raw[line_start..prop.key_start]
            .chars()
            .all(|c| c == ' ' || c == '\t');
        let start = if prefix_ws {
            line_start
        } else {
            prop.key_start
        };
        let mut end = prop.comma_idx.map(|c| c + 1).unwrap_or(prop.val_end);
        // 若删到行尾只剩空白，一并吸收该换行避免留下孤立空行
        let tail = &raw[end..];
        if let Some(nl_pos) = tail.find('\n') {
            if tail[..nl_pos].trim().is_empty() {
                end += nl_pos + 1;
            }
        }
        *seq += 1;
        edits.push(JsoncEdit {
            start,
            end,
            text: String::new(),
            order: *seq,
        });
    }

    // 若最后一个被保留属性原本没有尾随属性而被删掉了后面带逗号的最后一个属性，或反之不需要额外修逗号；
    // 若原先保留的最后一个属性后面紧跟的都被删光且它自身原本带逗号，留着逗号在 JSONC 下也合法，而若新增属性时需补逗号
    for prop in &layout.props {
        let Some(new_val) = after_obj.get(&prop.key) else {
            continue;
        };
        let Some(old_val) = before_obj.get(&prop.key) else {
            continue;
        };
        if old_val == new_val {
            continue;
        }
        if let (Some(old_map), Some(new_map)) = (old_val.as_object(), new_val.as_object()) {
            if raw.as_bytes().get(prop.val_start).copied() == Some(b'{') {
                collect_jsonc_diff_edits(
                    raw,
                    prop.val_start,
                    old_map,
                    new_map,
                    &prop_indent,
                    eol,
                    edits,
                    seq,
                )?;
                continue;
            }
        }
        let indented = jsonc_line_indent_at(raw, prop.key_start);
        let use_indent = if indented.is_empty() {
            &prop_indent
        } else {
            &indented
        };
        let formatted = format_json_indented(new_val, use_indent, eol)?;
        *seq += 1;
        edits.push(JsoncEdit {
            start: prop.val_start,
            end: prop.val_end,
            text: formatted,
            order: *seq,
        });
    }

    let added_keys: Vec<&String> = after_obj
        .keys()
        .filter(|k| !existing_keys.contains(k.as_str()))
        .collect();
    if !added_keys.is_empty() {
        let mut rendered_items = Vec::with_capacity(added_keys.len());
        for k in added_keys {
            let key_json = serde_json::to_string(k).map_err(|e| e.to_string())?;
            let val_json = format_json_indented(&after_obj[k], &prop_indent, eol)?;
            rendered_items.push(format!("{prop_indent}{key_json}: {val_json}"));
        }
        let block = rendered_items.join(&format!(",{eol}"));

        if let Some(last_kept) = kept_props.last() {
            // 若原最后一项后尚无逗号，先在其值末尾补 `,`，保住该行原有的行尾注释位置
            if last_kept.comma_idx.is_none() {
                *seq += 1;
                edits.push(JsoncEdit {
                    start: last_kept.val_end,
                    end: last_kept.val_end,
                    text: ",".into(),
                    order: *seq,
                });
            }
            let close_line_start = raw[..layout.close_brace]
                .rfind('\n')
                .map(|idx| idx + 1)
                .unwrap_or(layout.close_brace);
            let insert_at = if raw[close_line_start..layout.close_brace]
                .chars()
                .all(|c| c == ' ' || c == '\t')
            {
                close_line_start
            } else {
                layout.close_brace
            };
            let prefix = if insert_at > 0 && !raw[..insert_at].ends_with('\n') {
                eol
            } else {
                ""
            };
            *seq += 1;
            edits.push(JsoncEdit {
                start: insert_at,
                end: insert_at,
                text: format!("{prefix}{block}{eol}"),
                order: *seq,
            });
        } else {
            *seq += 1;
            edits.push(JsoncEdit {
                start: obj_open + 1,
                end: layout.close_brace,
                text: format!("{eol}{block}{eol}{parent_indent}"),
                order: *seq,
            });
        }
    }

    Ok(())
}

/// 当原始文件含 JSONC 注释时，按键值 Diff 精准修补文本以保留全部 `//` 与 `/* */` 注释
pub(crate) fn serialize_json_preserving_comments(
    before_raw: &str,
    before_doc: &Value,
    after_doc: &Value,
) -> Result<String, String> {
    let eol = if before_raw.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    if !has_jsonc_comments(before_raw) {
        let mut pretty = serde_json::to_string_pretty(after_doc).map_err(|e| e.to_string())?;
        if eol == "\r\n" {
            pretty = pretty.replace('\n', "\r\n");
        }
        return Ok(format!("{pretty}{eol}"));
    }
    if before_doc == after_doc {
        return Ok(before_raw.to_string());
    }
    let (Some(before_map), Some(after_map)) = (before_doc.as_object(), after_doc.as_object())
    else {
        return Ok(format!(
            "{}\n",
            serde_json::to_string_pretty(after_doc).map_err(|e| e.to_string())?
        ));
    };
    let clean = before_raw.strip_prefix('\u{feff}').unwrap_or(before_raw);
    let bom = if before_raw.starts_with('\u{feff}') {
        "\u{feff}"
    } else {
        ""
    };
    let root_open = jsonc_skip_trivia(clean.as_bytes(), 0);
    let mut edits = Vec::new();
    let mut seq = 0usize;
    if collect_jsonc_diff_edits(
        clean, root_open, before_map, after_map, "", eol, &mut edits, &mut seq,
    )
    .is_err()
    {
        return Ok(format!(
            "{}\n",
            serde_json::to_string_pretty(after_doc).map_err(|e| e.to_string())?
        ));
    }
    edits.sort_by(|a, b| {
        b.start
            .cmp(&a.start)
            .then_with(|| b.end.cmp(&a.end))
            .then_with(|| b.order.cmp(&a.order))
    });
    let mut out = clean.to_string();
    for e in edits {
        if e.start <= e.end && e.end <= out.len() {
            out.replace_range(e.start..e.end, &e.text);
        }
    }
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(eol);
    }
    Ok(format!("{bom}{out}"))
}

/// 局部修补 JSONC 配置（支持嵌套对象合并与 `null` 删键，保留原文件中的 `//` 与 `/* */` 注释）
#[allow(dead_code)]
pub(crate) fn patch_jsonc_text(source: &str, patch: &Value, label: &str) -> Result<String, String> {
    let before_doc = parse_jsonc_object(source, label)?;
    let mut after_doc = before_doc.clone();
    fn apply_patch_with_null_delete(target: &mut Value, overlay: &Value) {
        let (Some(t_map), Some(o_map)) = (target.as_object_mut(), overlay.as_object()) else {
            return;
        };
        for (k, v) in o_map {
            if v.is_null() {
                t_map.remove(k);
            } else if v.is_object() {
                if !t_map.get(k).is_some_and(Value::is_object) {
                    t_map.insert(k.clone(), json!({}));
                }
                if let Some(sub) = t_map.get_mut(k) {
                    apply_patch_with_null_delete(sub, v);
                }
            } else {
                t_map.insert(k.clone(), v.clone());
            }
        }
    }
    apply_patch_with_null_delete(&mut after_doc, patch);
    serialize_json_preserving_comments(source, &before_doc, &after_doc)
}

fn apply_common_json_snippets(doc: &mut Value, common_doc: &Value, app_id: &str) {
    if let Some(g) = common_doc.get("global").filter(|v| v.is_object()) {
        deep_merge_json_values(doc, g);
    }
    if let Some(a) = common_doc
        .get("apps")
        .and_then(|m| m.get(app_id))
        .filter(|v| v.is_object())
    {
        deep_merge_json_values(doc, a);
    }
}

fn collect_common_env_pairs(common_doc: &Value, app_id: &str) -> Vec<(String, String)> {
    let mut merged = serde_json::Map::new();
    for src in [
        common_doc.get("global"),
        common_doc.get("apps").and_then(|m| m.get(app_id)),
    ] {
        let Some(obj) = src.and_then(Value::as_object) else {
            continue;
        };
        if let Some(env_obj) = obj.get("env").and_then(Value::as_object) {
            for (k, v) in env_obj {
                if let Some(s) = v.as_str() {
                    merged.insert(k.clone(), Value::String(s.to_string()));
                }
            }
        }
    }
    merged
        .into_iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
        .collect()
}

/// 若目标键当前为 InlineTable，平滑升级为标准 `[...]` Table；若不存在则按需新建标准表
fn ensure_std_toml_table_mut<'a>(
    parent: &'a mut toml_edit::Table,
    key: &str,
    implicit_if_new: bool,
    err_ctx: &str,
) -> Result<&'a mut toml_edit::Table, String> {
    if !parent.contains_key(key) {
        let mut tbl = toml_edit::Table::new();
        tbl.set_implicit(implicit_if_new);
        parent.insert(key, toml_edit::Item::Table(tbl));
    } else if let Some(slot) = parent.get_mut(key) {
        if let Some(inline) = slot.as_inline_table() {
            // 将内联表 `{ ... }` 平滑升级为标准表，保留已有子键并避免写子表时冲突
            let converted = inline.clone().into_table();
            *slot = toml_edit::Item::Table(converted);
        }
    }
    parent
        .get_mut(key)
        .and_then(|it| it.as_table_mut())
        .ok_or_else(|| err_ctx.to_string())
}

/// 保持原 TOML 文档的换行符风格（CRLF / LF）
fn preserve_toml_eol(source: &str, mut rendered: String) -> String {
    if source.contains("\r\n") && !rendered.is_empty() {
        rendered = rendered.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    rendered
}

fn json_to_toml_value(val: &Value) -> Option<toml_edit::Value> {
    match val {
        Value::String(s) => Some(toml_edit::Value::from(s.as_str())),
        Value::Bool(b) => Some(toml_edit::Value::from(*b)),
        Value::Number(n) => n
            .as_i64()
            .map(toml_edit::Value::from)
            .or_else(|| n.as_f64().map(toml_edit::Value::from)),
        Value::Array(arr) => {
            let mut toml_arr = toml_edit::Array::new();
            for item in arr {
                if let Some(tv) = json_to_toml_value(item) {
                    toml_arr.push(tv);
                }
            }
            Some(toml_edit::Value::Array(toml_arr))
        }
        _ => None,
    }
}

fn merge_toml_item_from_json(tbl: &mut toml_edit::Table, val: &Value) {
    let Some(obj) = val.as_object() else {
        return;
    };
    for (k, v) in obj {
        match v {
            Value::String(s) => set_toml_str_preserving_decor(tbl, k, s),
            Value::Bool(b) => set_toml_bool_preserving_decor(tbl, k, *b),
            Value::Number(_) | Value::Array(_) => {
                if let Some(tv) = json_to_toml_value(v) {
                    tbl.insert(k, toml_edit::Item::Value(tv));
                }
            }
            Value::Object(_) => {
                if let Ok(sub) = ensure_std_toml_table_mut(tbl, k, false, "") {
                    merge_toml_item_from_json(sub, v);
                }
            }
            _ => {}
        }
    }
}

fn merge_toml_tables(dst: &mut toml_edit::Table, src: &toml_edit::Table) {
    for (k, item) in src.iter() {
        match item {
            toml_edit::Item::Table(sub) => {
                if let Ok(dst_sub) = ensure_std_toml_table_mut(dst, k, false, "") {
                    merge_toml_tables(dst_sub, sub);
                }
            }
            toml_edit::Item::Value(toml_edit::Value::InlineTable(inline))
                if dst.get(k).is_some_and(|it| it.is_table()) =>
            {
                let sub = inline.clone().into_table();
                if let Some(dst_sub) = dst.get_mut(k).and_then(|it| it.as_table_mut()) {
                    merge_toml_tables(dst_sub, &sub);
                }
            }
            _ => {
                dst.insert(k, item.clone());
            }
        }
    }
}

fn apply_common_toml_snippets(
    source: &str,
    common_doc: &Value,
    app_id: &str,
) -> Result<String, String> {
    let mut snippets: Vec<&Value> = Vec::new();
    for src in [
        common_doc.get("global"),
        common_doc.get("apps").and_then(|m| m.get(app_id)),
    ] {
        let Some(snip) = src else { continue };
        if snip.is_null()
            || snip.as_object().is_some_and(|o| o.is_empty())
            || snip.as_str().is_some_and(|s| s.trim().is_empty())
        {
            continue;
        }
        snippets.push(snip);
    }
    if snippets.is_empty() {
        return Ok(source.to_string());
    }
    let mut doc: toml_edit::DocumentMut = if source.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        source
            .parse()
            .map_err(|e| format!("解析 TOML 失败（已中止写入）: {e}"))?
    };
    for snip in snippets {
        if let Some(raw) = snip.as_str() {
            let overlay: toml_edit::DocumentMut = raw
                .parse()
                .map_err(|e| format!("通用 TOML 片段解析失败: {e}"))?;
            merge_toml_tables(doc.as_table_mut(), overlay.as_table());
        } else if snip.is_object() {
            merge_toml_item_from_json(doc.as_table_mut(), snip);
        }
    }
    Ok(preserve_toml_eol(source, doc.to_string()))
}

fn is_wsl_unc_path(path_str: &str) -> bool {
    let lower = path_str.trim().to_ascii_lowercase();
    lower.starts_with(r"\\wsl.localhost\")
        || lower.starts_with(r"\\wsl$\")
        || lower.starts_with("//wsl.localhost/")
        || lower.starts_with("//wsl$/")
}

fn slugify_provider(provider: &ProviderRecord) -> String {
    let preset = provider.preset_key.trim();
    if !preset.is_empty() {
        return preset.to_string();
    }
    let slug: String = provider
        .name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        provider.id.clone()
    } else {
        trimmed.to_string()
    }
}

/// 保留注释与无关行的 .env 精准补丁
pub fn patch_env_file(source: &str, updates: &[(&str, Option<&str>)]) -> String {
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut lines: Vec<Option<String>> = if source.is_empty() {
        Vec::new()
    } else {
        source
            .split('\n')
            .map(|l| Some(l.trim_end_matches('\r').to_string()))
            .collect()
    };
    let mut remaining: Vec<(&str, Option<&str>)> = updates.to_vec();

    for slot in &mut lines {
        let Some(line) = slot.as_ref() else {
            continue;
        };
        let trimmed = line.trim_start();
        let (prefix_len, rest) = if let Some(after_exp) = trimmed.strip_prefix("export ") {
            (line.len() - after_exp.len(), after_exp)
        } else {
            (line.len() - trimmed.len(), trimmed)
        };
        let Some((k_part, _)) = rest.split_once('=') else {
            continue;
        };
        let key = k_part.trim();
        if let Some(pos) = remaining.iter().position(|(k, _)| *k == key) {
            let (_, val_opt) = remaining.remove(pos);
            match val_opt.filter(|v| !v.is_empty()) {
                None => *slot = None,
                Some(v) => {
                    let formatted = format_env_val(v);
                    let prefix = &line[..prefix_len];
                    *slot = Some(format!("{prefix}{key}={formatted}"));
                }
            }
        }
    }

    let mut out: Vec<String> = lines.into_iter().flatten().collect();
    for (key, val_opt) in remaining {
        if let Some(v) = val_opt.filter(|v| !v.is_empty()) {
            out.push(format!("{key}={}", format_env_val(v)));
        }
    }
    let joined = out.join(eol);
    if !joined.is_empty() && !joined.ends_with(eol) {
        format!("{joined}{eol}")
    } else {
        joined
    }
}

fn format_env_val(v: &str) -> String {
    if v.chars()
        .any(|c| c.is_whitespace() || matches!(c, '#' | '"' | '\'' | '`'))
    {
        serde_json::to_string(v).unwrap_or_else(|_| v.to_string())
    } else {
        v.to_string()
    }
}

fn read_simple_env(source: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        let Some((k, v)) = body.split_once('=') else {
            continue;
        };
        let mut val = v.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        map.insert(k.trim().to_string(), val.to_string());
    }
    map
}

fn set_toml_str_preserving_decor(table: &mut toml_edit::Table, key: &str, val: &str) {
    let mut new_val = toml_edit::Value::from(val);
    if let Some(slot) = table.get_mut(key) {
        if let Some(existing) = slot.as_value() {
            *new_val.decor_mut() = existing.decor().clone();
        }
        *slot = toml_edit::Item::Value(new_val);
    } else {
        table.insert(key, toml_edit::Item::Value(new_val));
    }
}

fn set_toml_bool_preserving_decor(table: &mut toml_edit::Table, key: &str, val: bool) {
    let mut new_val = toml_edit::Value::from(val);
    if let Some(slot) = table.get_mut(key) {
        if let Some(existing) = slot.as_value() {
            *new_val.decor_mut() = existing.decor().clone();
        }
        *slot = toml_edit::Item::Value(new_val);
    } else {
        table.insert(key, toml_edit::Item::Value(new_val));
    }
}

/// 使用 `toml_edit` 无损更新 Codex config.toml（100% 保留原有注释、行尾注释、空行与键顺序）
pub fn patch_codex_toml(
    source: &str,
    provider_key: &str,
    provider_name: &str,
    base_url: &str,
    wire_api: &str,
    model_id: &str,
) -> Result<String, String> {
    let mut doc = if source.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        source
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("解析 Codex config.toml 失败: {e}"))?
    };

    set_toml_str_preserving_decor(doc.as_table_mut(), "model_provider", provider_key);
    if !model_id.is_empty() {
        set_toml_str_preserving_decor(doc.as_table_mut(), "model", model_id);
    } else {
        doc.as_table_mut().remove("model");
    }

    let providers_table = ensure_std_toml_table_mut(
        doc.as_table_mut(),
        "model_providers",
        true,
        "Codex config.toml 中 model_providers 不是有效表",
    )?;
    let section = ensure_std_toml_table_mut(
        providers_table,
        provider_key,
        false,
        &format!("Codex config.toml 中 model_providers.{provider_key} 不是有效表"),
    )?;
    set_toml_str_preserving_decor(section, "name", provider_name);
    set_toml_str_preserving_decor(section, "base_url", base_url);
    set_toml_str_preserving_decor(section, "wire_api", wire_api);
    set_toml_bool_preserving_decor(section, "requires_openai_auth", true);

    let mut out = preserve_toml_eol(source, doc.to_string());
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(eol);
    }
    Ok(out)
}

/// 使用 `toml_edit` 无损更新 Kimi Code config.toml
pub fn patch_kimi_toml(
    source: &str,
    provider_key: &str,
    base_url: &str,
    api_key: &str,
    model_id: &str,
) -> Result<String, String> {
    let mut doc = if source.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        source
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("解析 Kimi Code config.toml 失败: {e}"))?
    };
    let effective_model = model_id.trim();
    if effective_model.is_empty() {
        // 切换目标线路未提供模型时显式清除遗留的 default_model，杜绝串模
        doc.as_table_mut().remove("default_model");
    } else {
        set_toml_str_preserving_decor(doc.as_table_mut(), "default_model", effective_model);
    }

    let providers_tbl = ensure_std_toml_table_mut(
        doc.as_table_mut(),
        "providers",
        true,
        "Kimi config.toml 中 providers 不是有效表",
    )?;
    let prov = ensure_std_toml_table_mut(
        providers_tbl,
        provider_key,
        false,
        &format!("Kimi config.toml 中 providers.{provider_key} 不是有效表"),
    )?;
    set_toml_str_preserving_decor(prov, "type", "openai_legacy");
    set_toml_str_preserving_decor(prov, "base_url", base_url);
    set_toml_str_preserving_decor(prov, "api_key", api_key);

    if !effective_model.is_empty() {
        let models_tbl = ensure_std_toml_table_mut(
            doc.as_table_mut(),
            "models",
            true,
            "Kimi config.toml 中 models 不是有效表",
        )?;
        let model_sec = ensure_std_toml_table_mut(
            models_tbl,
            effective_model,
            false,
            &format!("Kimi config.toml 中 models.{effective_model} 不是有效表"),
        )?;
        set_toml_str_preserving_decor(model_sec, "provider", provider_key);
        set_toml_str_preserving_decor(model_sec, "model", effective_model);
    }

    let mut out = preserve_toml_eol(source, doc.to_string());
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(eol);
    }
    Ok(out)
}

/// 使用 `toml_edit` 无损更新 Grok CLI config.toml
pub fn patch_grok_cli_toml(source: &str, base_url: &str, model_id: &str) -> Result<String, String> {
    let mut doc = if source.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        source
            .parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("解析 Grok CLI config.toml 失败: {e}"))?
    };
    set_toml_str_preserving_decor(doc.as_table_mut(), "base_url", base_url);
    if model_id.trim().is_empty() {
        doc.as_table_mut().remove("model");
    } else {
        set_toml_str_preserving_decor(doc.as_table_mut(), "model", model_id.trim());
    }
    let mut out = preserve_toml_eol(source, doc.to_string());
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(eol);
    }
    Ok(out)
}

/// 轻量 YAML 顶级区块精准补丁（复用于 Hermes `model:` 与 MiniMax `custom_provider:`）
fn patch_yaml_section(
    source: &str,
    section_name: &str,
    entries: &[(&str, Option<&str>)],
) -> String {
    let eol = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut lines: Vec<Option<String>> = if source.is_empty() {
        Vec::new()
    } else {
        source
            .split('\n')
            .map(|l| Some(l.trim_end_matches('\r').to_string()))
            .collect()
    };
    if lines.last().is_some_and(|l| l.as_deref() == Some("")) {
        lines.pop();
    }
    let header_prefix = format!("{section_name}:");
    let mut header_idx = None;
    let mut scalar_header_idx = None;
    let mut end_idx = lines.len();
    for (i, slot) in lines.iter().enumerate() {
        let Some(line) = slot.as_ref() else { continue };
        if line.starts_with(' ') || line.starts_with('\t') {
            continue;
        }
        let trimmed = line.trim();
        if let Some(after_colon) = trimmed.strip_prefix(&header_prefix) {
            let after_trim = after_colon.trim();
            if after_trim.is_empty() || after_trim.starts_with('#') {
                header_idx = Some(i);
                for (j, next_slot) in lines.iter().enumerate().skip(i + 1) {
                    let Some(next) = next_slot.as_ref() else {
                        continue;
                    };
                    let nt = next.trim();
                    if !nt.is_empty()
                        && !nt.starts_with('#')
                        && !next.starts_with(' ')
                        && !next.starts_with('\t')
                    {
                        end_idx = j;
                        break;
                    }
                }
                break;
            } else if after_colon.is_empty()
                || after_colon.starts_with(' ')
                || after_colon.starts_with('\t')
            {
                // 处理标量简写（如 `model: "gpt-4o"`），将其原地展开为标准映射块而不生成重复顶层键
                scalar_header_idx = Some(i);
                break;
            }
        }
    }
    let mut updates: Vec<(&str, Option<&str>)> = entries.to_vec();
    if let Some(si) = scalar_header_idx {
        let mut replacement = vec![Some(header_prefix)];
        for (k, val_opt) in updates {
            if let Some(v) = val_opt.filter(|s| !s.is_empty()) {
                replacement.push(Some(format!(
                    "  {k}: {}",
                    serde_json::to_string(v).unwrap_or_else(|_| v.into())
                )));
            }
        }
        lines.splice(si..=si, replacement);
    } else {
        match header_idx {
            None => {
                let non_empty: Vec<(&str, &str)> = updates
                    .iter()
                    .filter_map(|(k, v)| v.filter(|s| !s.is_empty()).map(|sv| (*k, sv)))
                    .collect();
                if !non_empty.is_empty() {
                    if lines
                        .last()
                        .is_some_and(|l| l.as_deref().is_some_and(|s| !s.trim().is_empty()))
                    {
                        lines.push(Some(String::new()));
                    }
                    lines.push(Some(header_prefix));
                    for (k, v) in non_empty {
                        lines.push(Some(format!(
                            "  {k}: {}",
                            serde_json::to_string(v).unwrap_or_else(|_| v.into())
                        )));
                    }
                }
            }
            Some(h) => {
                // 仅匹配当前区块的直接子缩进层级，绝不误改嵌套子孙键
                let direct_indent = lines
                    .iter()
                    .take(end_idx)
                    .skip(h + 1)
                    .filter_map(|s| s.as_deref())
                    .find(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
                    .map(|l| l.len() - l.trim_start().len())
                    .unwrap_or(2);
                for slot in lines.iter_mut().take(end_idx).skip(h + 1) {
                    let Some(line) = slot.as_ref() else { continue };
                    let indent_len = line.len() - line.trim_start().len();
                    if indent_len != direct_indent || line.trim_start().starts_with('#') {
                        continue;
                    }
                    let trimmed = line.trim_start();
                    if let Some((k, _)) = trimmed.split_once(':') {
                        let key = k.trim();
                        if let Some(pos) = updates.iter().position(|(uk, _)| *uk == key) {
                            let (_, val_opt) = updates.remove(pos);
                            match val_opt.filter(|s| !s.is_empty()) {
                                None => *slot = None,
                                Some(val) => {
                                    let indent = &line[..indent_len];
                                    *slot = Some(format!(
                                        "{indent}{key}: {}",
                                        serde_json::to_string(val).unwrap_or_else(|_| val.into())
                                    ));
                                }
                            }
                        }
                    }
                }
                let mut insert_at = end_idx;
                while insert_at > h + 1
                    && lines[insert_at - 1]
                        .as_deref()
                        .is_none_or(|s| s.trim().is_empty())
                {
                    insert_at -= 1;
                }
                let indent_pad = " ".repeat(direct_indent);
                for (k, val_opt) in updates {
                    if let Some(v) = val_opt.filter(|s| !s.is_empty()) {
                        lines.insert(
                            insert_at,
                            Some(format!(
                                "{indent_pad}{k}: {}",
                                serde_json::to_string(v).unwrap_or_else(|_| v.into())
                            )),
                        );
                        insert_at += 1;
                    }
                }
            }
        }
    }
    let out: Vec<String> = lines.into_iter().flatten().collect();
    let joined = out.join(eol);
    if !joined.is_empty() && !joined.ends_with(eol) {
        format!("{joined}{eol}")
    } else {
        joined
    }
}

fn patch_hermes_model_yaml(source: &str, provider: &str, model: &str) -> String {
    patch_yaml_section(
        source,
        "model",
        &[
            ("provider", (!provider.is_empty()).then_some(provider)),
            ("default", (!model.is_empty()).then_some(model)),
        ],
    )
}

fn normalize_asset_id(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

fn sanitize_slug_id(raw: &str) -> String {
    let mut out = String::new();
    let mut in_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
            in_dash = false;
        } else if !out.is_empty() && !in_dash {
            out.push('-');
            in_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        normalize_asset_id(raw)
    } else {
        trimmed
    }
}

fn is_link_or_reparse(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn has_non_empty_file(path: Option<&PathBuf>) -> bool {
    path.is_some_and(|p| {
        std::fs::metadata(p)
            .map(|m| m.is_file() && m.len() > 0)
            .unwrap_or(false)
    })
}

/// 只读扫描应用磁盘原生 MCP 服务器 ID 集合（小写去重）
pub(crate) fn collect_native_mcp_ids(
    meta: &CatalogApp,
    paths: &ResolvedAppPaths,
    home_dir: &Path,
) -> HashSet<String> {
    let mut ids = HashSet::new();
    if !meta.capabilities.mcp || meta.mcp_format == "none" {
        return ids;
    }
    let mcp_file = paths.mcp_file.as_deref();

    match meta.mcp_format.as_str() {
        "json-mcp-servers" | "gemini-json" => {
            if let Some(p) = mcp_file.filter(|f| f.is_file()) {
                let doc = read_json_object_best_effort(p);
                if let Some(map) = doc.get("mcpServers").and_then(Value::as_object) {
                    for (k, v) in map {
                        if v.is_object() {
                            let norm = normalize_asset_id(k);
                            if !norm.is_empty() {
                                ids.insert(norm);
                            }
                        }
                    }
                }
                if meta.mcp_format == "json-mcp-servers" {
                    if let Some(map) = doc.pointer("/mcp/servers").and_then(Value::as_object) {
                        for (k, v) in map {
                            if v.is_object() {
                                let norm = normalize_asset_id(k);
                                if !norm.is_empty() {
                                    ids.insert(norm);
                                }
                            }
                        }
                    }
                }
            }
            if meta.id == "antigravity" {
                let plugin_dir = home_dir.join(".gemini").join("antigravity").join("mcp");
                if let Ok(rd) = std::fs::read_dir(&plugin_dir) {
                    for entry in rd.flatten() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name.starts_with('.') {
                            continue;
                        }
                        if entry.path().is_dir() {
                            let norm = normalize_asset_id(&name);
                            if !norm.is_empty() {
                                ids.insert(norm);
                            }
                        }
                    }
                }
            }
        }
        "codex-toml" => {
            if let Some(p) = mcp_file.filter(|f| f.is_file()) {
                if let Ok(doc) = read_text_or_empty(p).parse::<toml_edit::DocumentMut>() {
                    if let Some(mcp_tbl) = doc.get("mcp_servers").and_then(|v| v.as_table_like()) {
                        for (k, v) in mcp_tbl.iter() {
                            if v.as_table_like().is_some() {
                                let norm = normalize_asset_id(k);
                                if !norm.is_empty() {
                                    ids.insert(norm);
                                }
                            }
                        }
                    }
                }
            }
        }
        "opencode-json" => {
            if let Some(p) = mcp_file.filter(|f| f.is_file()) {
                let doc = read_json_object_best_effort(p);
                if let Some(map) = doc.get("mcp").and_then(Value::as_object) {
                    for (k, v) in map {
                        if v.is_object() {
                            let norm = normalize_asset_id(k);
                            if !norm.is_empty() {
                                ids.insert(norm);
                            }
                        }
                    }
                }
            }
        }
        "zed-json" => {
            if let Some(p) = mcp_file.filter(|f| f.is_file()) {
                let doc = read_json_object_best_effort(p);
                if let Some(map) = doc.get("context_servers").and_then(Value::as_object) {
                    for (k, v) in map {
                        if v.is_object() {
                            let norm = normalize_asset_id(k);
                            if !norm.is_empty() {
                                ids.insert(norm);
                            }
                        }
                    }
                }
            }
        }
        "hermes-yaml" => {
            if let Some(p) = mcp_file.filter(|f| f.is_file()) {
                let raw = read_text_or_empty(p);
                if !raw.trim().is_empty() {
                    if let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(&raw) {
                        if let Some(map) = doc
                            .get(serde_yaml::Value::String("mcp_servers".into()))
                            .and_then(serde_yaml::Value::as_mapping)
                        {
                            for (k, v) in map {
                                if v.is_mapping() {
                                    if let Some(ks) = k.as_str() {
                                        let norm = normalize_asset_id(ks);
                                        if !norm.is_empty() {
                                            ids.insert(norm);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
    ids
}

fn scan_native_skills_dir(
    dir: &Path,
    app_id: &str,
    allow_category_nesting: bool,
    slugs: &mut HashSet<String>,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        if p.join("SKILL.md").is_file() {
            let slug = sanitize_slug_id(&name);
            if !slug.is_empty() {
                slugs.insert(slug);
            }
        } else if allow_category_nesting && app_id == "hermes" && !is_link_or_reparse(&p) {
            scan_native_skills_dir(&p, app_id, false, slugs);
        }
    }
}

/// 只读扫描应用磁盘原生 Skills（含 Hermes 一级分类子目录）
pub(crate) fn collect_native_skill_slugs(
    meta: &CatalogApp,
    paths: &ResolvedAppPaths,
) -> HashSet<String> {
    let mut slugs = HashSet::new();
    if !meta.capabilities.skills {
        return slugs;
    }
    if let Some(dir) = paths.skills_dir.as_deref() {
        scan_native_skills_dir(dir, &meta.id, true, &mut slugs);
    }
    for extra in &paths.extra_skills_dirs {
        scan_native_skills_dir(extra, &meta.id, true, &mut slugs);
    }
    slugs
}

fn file_mtime_iso(path: &str) -> String {
    if path.trim().is_empty() {
        return String::new();
    }
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .map(|t| {
            let dt: chrono::DateTime<chrono::Utc> = t.into();
            dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .unwrap_or_default()
}

pub fn detect_all_apps_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    detect_binaries: bool,
) -> Result<Vec<Value>, String> {
    let router = get_router_settings_conn(conn)?;
    let bindings: HashMap<String, AppBindingRecord> = list_app_bindings_conn(conn)?
        .into_iter()
        .map(|b| (b.app_id.clone(), b))
        .collect();
    let prefs: HashMap<String, AppPreferenceRecord> = list_app_preferences_conn(conn)?
        .into_iter()
        .map(|p| (p.app_id.clone(), p))
        .collect();
    let providers: HashMap<String, ProviderRecord> = list_providers_private_conn(conn)?
        .into_iter()
        .map(|p| (p.id.clone(), p))
        .collect();
    let mcp_list = list_mcp_servers_conn(conn).unwrap_or_default();
    let skill_list = list_skill_registry_conn(conn).unwrap_or_default();
    let prompt_presets = list_prompt_presets_conn(conn).unwrap_or_default();

    let catalog = app_catalog();
    let mut out = Vec::with_capacity(catalog.len());
    for (idx, meta) in catalog.iter().enumerate() {
        let legacy_aliases = legacy_app_aliases(&meta.id);
        let pref = prefs
            .get(&meta.id)
            .or_else(|| legacy_aliases.iter().find_map(|a| prefs.get(*a)))
            .cloned()
            .unwrap_or_else(|| AppPreferenceRecord {
                app_id: meta.id.clone(),
                visible: meta.default_visible,
                pinned: false,
                custom_config_dir: String::new(),
                edition: String::new(),
                sort_order: (idx as i64 + 1) * 10,
                installed_at: String::new(),
                updated_at: String::new(),
            });
        let paths = resolve_app_paths(&meta.id, home_dir, openclaw_dir, Some(&pref))?;
        let mut bin_path = if detect_binaries && !meta.binary.is_empty() {
            find_binary_in(&meta.binary, home_dir)
        } else {
            None
        };
        if detect_binaries && bin_path.is_none() {
            let legacy_bin = match meta.id.as_str() {
                "grok-build" => Some("cursor"),
                "devin-desktop" => Some("windsurf"),
                _ => None,
            };
            if let Some(lb) = legacy_bin {
                bin_path = find_binary_in(lb, home_dir);
            }
        }
        if detect_binaries && bin_path.is_none() {
            if let Some(cli_p) = paths.cli_path.as_ref().filter(|p| p.is_file()) {
                bin_path = Some(cli_p.to_string_lossy().into_owned());
            }
        }
        if detect_binaries {
            if let Some(bp) = bin_path.as_deref() {
                if is_broken_cli_stub(&meta.id, bp) {
                    bin_path = None;
                }
            }
        }
        // CLI 工具默认要求真实可执行命令，仅对存在对应桌面端形态的入口（kimi-code / codebuddy）与非 CLI 工具开放桌面目录回退
        let allow_desktop_fallback =
            meta.kind != "cli" || meta.id == "kimi-code" || meta.id == "codebuddy";
        let mut installed = bin_path.is_some();
        if !installed
            && detect_binaries
            && allow_desktop_fallback
            && detect_desktop_app_installed(&meta.id, home_dir)
        {
            installed = true;
        }
        let mut config_exists = false;
        let mut detected_base_url = String::new();
        let mut detected_model = String::new();
        let mut running = false;
        let mut launch_path = String::new();
        let mut resolved_version = String::new();

        match meta.id.as_str() {
            "claude-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.mcp_file.as_ref().is_some_and(|m| m.is_file());
                let cfg = read_json_object_best_effort(p);
                detected_base_url = cfg
                    .pointer("/env/ANTHROPIC_BASE_URL")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                detected_model = cfg
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        cfg.pointer("/env/ANTHROPIC_MODEL")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .or_else(|| {
                        cfg.pointer("/env/ANTHROPIC_DEFAULT_SONNET_MODEL")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .or_else(|| {
                        cfg.pointer("/env/ANTHROPIC_SMALL_FAST_MODEL")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("")
                    .into();
            }
            "codex" | "chatgpt" => {
                let p = paths.primary_config.as_ref().unwrap();
                let toml_exists = p.is_file();
                let parsed_toml = read_text_or_empty(p).parse::<toml_edit::DocumentMut>().ok();
                if meta.id == "chatgpt" {
                    // ChatGPT Desktop 仅当检测到桌面端本体或 config.toml 实际含有 [desktop] 节时才判为已安装
                    let has_desktop_section = parsed_toml.as_ref().is_some_and(|doc| {
                        doc.get("desktop").and_then(|v| v.as_table_like()).is_some()
                    });
                    if has_desktop_section {
                        installed = true;
                    }
                    config_exists = installed && toml_exists;
                } else {
                    config_exists = toml_exists;
                }
                if let Some(doc) = parsed_toml {
                    let mp = doc
                        .get("model_provider")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    detected_model = doc
                        .get("model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .into();
                    if !mp.is_empty() {
                        detected_base_url = doc
                            .get("model_providers")
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get(mp))
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get("base_url"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .into();
                    }
                }
            }
            "gemini-cli" => {
                let env_p = paths.primary_config.as_ref().unwrap();
                let set_p = paths.secondary_file.as_ref().unwrap();
                config_exists = env_p.is_file() || set_p.is_file();
                let env = read_simple_env(&read_text_or_empty(env_p));
                detected_base_url = env
                    .get("GOOGLE_GEMINI_BASE_URL")
                    .cloned()
                    .unwrap_or_default();
                detected_model = env.get("GEMINI_MODEL").cloned().unwrap_or_default();
            }
            "qwen-code" => {
                let env_p = paths.primary_config.as_ref().unwrap();
                let set_p = paths.secondary_file.as_ref().unwrap();
                config_exists = env_p.is_file() || set_p.is_file();
                let env = read_simple_env(&read_text_or_empty(env_p));
                detected_base_url = env.get("OPENAI_BASE_URL").cloned().unwrap_or_default();
                detected_model = env.get("OPENAI_MODEL").cloned().unwrap_or_default();
            }
            "kimi-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.mcp_file.as_ref().is_some_and(|m| m.is_file());
                if let Ok(doc) = read_text_or_empty(p).parse::<toml_edit::DocumentMut>() {
                    detected_model = doc
                        .get("default_model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .into();
                    if let Some(prov_key) = doc
                        .get("models")
                        .and_then(|v| v.as_table())
                        .and_then(|t| t.get(&detected_model))
                        .and_then(|v| v.as_table())
                        .and_then(|t| t.get("provider"))
                        .and_then(|v| v.as_str())
                    {
                        detected_base_url = doc
                            .get("providers")
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get(prov_key))
                            .and_then(|v| v.as_table())
                            .and_then(|t| t.get("base_url"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .into();
                    }
                }
                // 严禁仅凭 config.toml 内容将 CLI 工具判为已安装，必须检测到真实二进制或桌面客户端本体
            }
            "minimax-code" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file() || paths.mcp_file.as_ref().is_some_and(|m| m.is_file());
                if let Ok(doc) = serde_yaml::from_str::<Value>(&read_text_or_empty(p)) {
                    detected_base_url = doc
                        .pointer("/custom_provider/base_url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                    detected_model = doc
                        .pointer("/custom_provider/model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "qoder-cli" | "zcode" | "step-code" => {
                // 严禁仅因 ~/.qoder 或 ~/.zcode 残留目录就把 CLI 工具标为已安装，必须有真实可用可执行文件
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file();
                let cfg = read_json_object_best_effort(p);
                detected_base_url = cfg
                    .get("baseUrl")
                    .or_else(|| cfg.pointer("/provider/baseUrl"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                detected_model = cfg
                    .get("model")
                    .or_else(|| cfg.pointer("/provider/model"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
            }
            "antigravity" => {
                config_exists = paths.mcp_file.as_ref().is_some_and(|m| m.is_file())
                    || paths.config_dir.join("antigravity").exists();
                if config_exists {
                    installed = true;
                }
            }
            "grok-cli" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists =
                    p.is_file() || paths.secondary_file.as_ref().is_some_and(|s| s.is_file());
                if let Ok(doc) = read_text_or_empty(p).parse::<toml_edit::DocumentMut>() {
                    detected_base_url = doc
                        .get("base_url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .into();
                    detected_model = doc
                        .get("model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .into();
                }
            }
            "grok-build" => {
                config_exists = paths.mcp_file.as_ref().is_some_and(|m| m.is_file())
                    || paths.prompt_file.as_ref().is_some_and(|f| f.is_file())
                    || paths
                        .config_dir
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.eq_ignore_ascii_case(".cursor"))
                        && paths.config_dir.exists();
                if config_exists {
                    installed = true;
                }
            }
            "claude-desktop" | "devin-desktop" | "cline" | "roo-code" | "kiro" | "trae" | "zed"
            | "workbuddy-ai" => {
                config_exists = paths.mcp_file.as_ref().is_some_and(|m| m.is_file())
                    || paths.prompt_file.as_ref().is_some_and(|f| f.is_file())
                    || ((meta.id == "devin-desktop"
                        || meta.id == "claude-desktop"
                        || meta.id == "trae"
                        || meta.id == "workbuddy-ai")
                        && paths.config_dir.exists());
                if config_exists {
                    installed = true;
                }
            }
            "copilot-cli" | "codebuddy" | "factory-droid" => {
                // 纯 CLI 工具严禁因 ~/.copilot、~/.factory 等目录存在而误判为已安装
                config_exists = paths.mcp_file.as_ref().is_some_and(|m| m.is_file())
                    || paths.prompt_file.as_ref().is_some_and(|f| f.is_file());
            }
            "aider" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file();
                if let Ok(doc) = serde_yaml::from_str::<Value>(&read_text_or_empty(p)) {
                    detected_base_url = doc
                        .get("openai-api-base")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                    detected_model = doc
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "openclaw" => {
                let p = paths.primary_config.as_ref().unwrap();
                config_exists = p.is_file();
                // OpenClaw 是 npm CLI 工具：卸载后保留 ~/.openclaw/openclaw.json 时不得误判为已安装
                let cfg = read_json_object_best_effort(p);
                let primary = cfg
                    .pointer("/agents/defaults/model/primary")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                detected_model = primary.to_string();
                if let Some((prov_key, _)) = primary.split_once('/') {
                    detected_base_url = cfg
                        .pointer(&format!("/models/providers/{prov_key}/baseUrl"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "hermes" => {
                let yaml_p = paths.primary_config.as_ref().unwrap();
                let env_p = paths.secondary_file.as_ref().unwrap();
                config_exists = yaml_p.is_file() || env_p.is_file();
                if config_exists {
                    installed = true;
                }
                let yaml_raw = read_text_or_empty(yaml_p);
                let yaml_prov = serde_yaml::from_str::<Value>(&yaml_raw)
                    .ok()
                    .map(|v| {
                        let p = v
                            .pointer("/model/provider")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let m = v
                            .pointer("/model/default")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        (p, m)
                    })
                    .unwrap_or_default();
                detected_model = yaml_prov.1;
                let env = read_simple_env(&read_text_or_empty(env_p));
                detected_base_url =
                    if let Some(u) = env.get("OPENAI_BASE_URL").filter(|s| !s.is_empty()) {
                        u.clone()
                    } else if yaml_prov.0 == "anthropic"
                        && env.get("ANTHROPIC_API_KEY").is_some_and(|s| !s.is_empty())
                    {
                        "https://api.anthropic.com".into()
                    } else if yaml_prov.0 == "gemini"
                        && env.get("GOOGLE_API_KEY").is_some_and(|s| !s.is_empty())
                    {
                        "https://generativelanguage.googleapis.com".into()
                    } else {
                        String::new()
                    };
            }
            "opencode" => {
                let p = paths.primary_config.as_ref().unwrap();
                let runtime_exists = paths
                    .managed_root
                    .as_ref()
                    .is_some_and(|r| r.join("runtime").exists());
                config_exists = p.is_file();
                if runtime_exists {
                    installed = true;
                }
                let cfg = read_json_object_best_effort(p);
                detected_model = cfg
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                let model_prov = detected_model
                    .split_once('/')
                    .map(|(k, _)| k.to_string())
                    .unwrap_or_default();
                let prov_obj = cfg.get("provider").and_then(Value::as_object);
                let active_prov_key = if !model_prov.is_empty()
                    && prov_obj.is_some_and(|m| m.contains_key(&model_prov))
                {
                    model_prov
                } else if prov_obj.is_some_and(|m| m.contains_key("clawpanel-router")) {
                    "clawpanel-router".into()
                } else {
                    prov_obj
                        .and_then(|m| m.keys().next().cloned())
                        .unwrap_or_default()
                };
                if !active_prov_key.is_empty() {
                    detected_base_url = cfg
                        .pointer(&format!("/provider/{active_prov_key}/options/baseURL"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "deepseek-harness" => {
                let p = paths.primary_config.as_ref().unwrap();
                // 要求真实 dsh 命令或包含可执行 @deepseek-ai/dsh/lib/bin.js 的受管目录，拒绝因残留 package.json 或桌面空壳误报
                let runtime_dsh_exists = paths.managed_root.as_ref().is_some_and(|r| {
                    r.join("node_modules")
                        .join("@deepseek-ai")
                        .join("dsh")
                        .join("lib")
                        .join("bin.js")
                        .is_file()
                        || r.join("runtime")
                            .join("node_modules")
                            .join("@deepseek-ai")
                            .join("dsh")
                            .join("lib")
                            .join("bin.js")
                            .is_file()
                });
                config_exists = p.is_file() || runtime_dsh_exists;
                installed = bin_path.is_some() || runtime_dsh_exists;
                let cfg = read_json_object_best_effort(p);
                detected_base_url = cfg
                    .get("baseURL")
                    .or_else(|| cfg.get("baseUrl"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                detected_model = cfg
                    .get("defaultModel")
                    .or_else(|| cfg.get("model"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
            }
            "pi" => {
                let models_p = paths.primary_config.as_ref().unwrap();
                let settings_p = paths.config_dir.join("settings.json");
                // Pi 仅在存在 PATH 可执行命令，或 ClawPanel Pi 运行时已完整初始化（含 pi-coding-agent 包与 config.json）时判为已安装
                let pi_runtime_exists = paths.managed_root.as_ref().is_some_and(|r| {
                    r.join("runtime")
                        .join("node_modules")
                        .join("@earendil-works")
                        .join("pi-coding-agent")
                        .exists()
                        && r.join("config.json").is_file()
                });
                config_exists = models_p.is_file() || settings_p.is_file();
                installed = bin_path.is_some() || pi_runtime_exists;
                let models_doc = read_json_object_best_effort(models_p);
                let settings_doc = read_json_object_best_effort(&settings_p);
                let def_prov = settings_doc
                    .get("defaultProvider")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                detected_model = settings_doc
                    .get("defaultModel")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                let provs = models_doc.get("providers").and_then(Value::as_object);
                let target_prov =
                    if !def_prov.is_empty() && provs.is_some_and(|m| m.contains_key(def_prov)) {
                        def_prov
                    } else if provs.is_some_and(|m| m.contains_key("clawpanel-router")) {
                        "clawpanel-router"
                    } else {
                        provs
                            .and_then(|m| m.keys().next().map(String::as_str))
                            .unwrap_or("")
                    };
                if !target_prov.is_empty() {
                    detected_base_url = models_doc
                        .pointer(&format!("/providers/{target_prov}/baseUrl"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "oh-my-pi" => {
                let models_p = paths.primary_config.as_ref().unwrap();
                let settings_p = paths.config_dir.join("settings.json");
                config_exists = models_p.is_file() || settings_p.is_file();
                let models_doc = read_json_object_best_effort(models_p);
                let settings_doc = read_json_object_best_effort(&settings_p);
                let def_prov = settings_doc
                    .get("defaultProvider")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                detected_model = settings_doc
                    .get("defaultModel")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into();
                let provs = models_doc.get("providers").and_then(Value::as_object);
                let target_prov =
                    if !def_prov.is_empty() && provs.is_some_and(|m| m.contains_key(def_prov)) {
                        def_prov
                    } else if provs.is_some_and(|m| m.contains_key("clawpanel-router")) {
                        "clawpanel-router"
                    } else {
                        provs
                            .and_then(|m| m.keys().next().map(String::as_str))
                            .unwrap_or("")
                    };
                if !target_prov.is_empty() {
                    detected_base_url = models_doc
                        .pointer(&format!("/providers/{target_prov}/baseUrl"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into();
                }
            }
            "xintian-claw" => {
                let debug_file = paths.config_dir.join("runtime").join("debug-server.json");
                let prompts_cache_file = paths.config_dir.join("remote_prompts_cache.json");
                config_exists = paths.primary_config.as_ref().is_some_and(|p| p.is_file())
                    || debug_file.is_file()
                    || prompts_cache_file.is_file();
                if let Some(lp) = paths.launch_path.as_ref().filter(|p| p.exists()) {
                    launch_path = lp.to_string_lossy().into_owned();
                }
                if config_exists || !launch_path.is_empty() {
                    installed = true;
                }
                let (xt_running, xt_ver) =
                    resolve_xintian_client_state(&paths, bin_path.as_deref(), detect_binaries);
                running = xt_running;
                resolved_version = xt_ver;
            }
            _ => {}
        }

        let is_codex_sibling_router = (meta.id == "codex" || meta.id == "chatgpt")
            && (detected_base_url.contains(&format!("127.0.0.1:{}/app/codex", router.port))
                || detected_base_url.contains(&format!("127.0.0.1:{}/app/chatgpt", router.port)));
        let live_mode = if detected_base_url
            .contains(&format!("127.0.0.1:{}/app/{}", router.port, meta.id))
            || is_codex_sibling_router
        {
            "router"
        } else if !detected_base_url.is_empty() {
            "direct"
        } else {
            "unmanaged"
        };

        let version = if meta.id == "xintian-claw" {
            resolved_version
        } else {
            bin_path
                .as_deref()
                .map(|bp| {
                    let v = read_version_fast(bp);
                    if v.is_empty() {
                        read_npm_package_version_fallback(bp, meta)
                    } else {
                        v
                    }
                })
                .unwrap_or_default()
        };
        let binding = bindings
            .get(&meta.id)
            .or_else(|| legacy_aliases.iter().find_map(|a| bindings.get(*a)))
            .cloned()
            .unwrap_or_else(|| AppBindingRecord {
                app_id: meta.id.clone(),
                route_mode: if live_mode == "router" {
                    "router".into()
                } else {
                    "direct".into()
                },
                active_model_id: detected_model.clone(),
                ..Default::default()
            });
        let active_provider_name = providers
            .get(&binding.active_provider_id)
            .map(|p| p.name.clone())
            .unwrap_or_default();
        let managed_mcp_ids: Vec<String> = mcp_list
            .iter()
            .filter(|m| {
                m.enabled_apps
                    .iter()
                    .any(|a| canonical_app_id(a) == meta.id)
            })
            .map(|m| normalize_asset_id(&m.id))
            .filter(|s| !s.is_empty())
            .collect();
        let mcp_enabled_count = managed_mcp_ids.len();
        let native_mcp_set = collect_native_mcp_ids(meta, &paths, home_dir);
        let native_mcp_count = native_mcp_set.len();
        let mut mcp_union: HashSet<String> = managed_mcp_ids.into_iter().collect();
        for native_id in native_mcp_set {
            let sanitized = sanitize_slug_id(&native_id);
            if !mcp_union.contains(&sanitized) {
                mcp_union.insert(native_id);
            }
        }
        let mcp_total_count = mcp_union.len();

        let managed_skill_slugs: Vec<String> = skill_list
            .iter()
            .filter(|s| {
                s.enabled_apps
                    .iter()
                    .any(|a| canonical_app_id(a) == meta.id)
            })
            .map(|s| sanitize_slug_id(&s.slug))
            .filter(|s| !s.is_empty())
            .collect();
        let skills_enabled_count = managed_skill_slugs.len();
        let native_skill_set = collect_native_skill_slugs(meta, &paths);
        let native_skills_count = native_skill_set.len();
        let mut skills_union: HashSet<String> = managed_skill_slugs.into_iter().collect();
        for slug in native_skill_set {
            skills_union.insert(slug);
        }
        let skills_total_count = skills_union.len();

        let active_prompt_name = if meta.capabilities.prompt {
            prompt_presets
                .iter()
                .find(|p| p.active_apps.iter().any(|a| canonical_app_id(a) == meta.id))
                .map(|p| p.name.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let prompt_exists = meta.capabilities.prompt
            && (has_non_empty_file(paths.prompt_file.as_ref())
                || (meta.id == "antigravity"
                    && has_non_empty_file(Some(
                        &paths.config_dir.join("config").join("AGENTS.md"),
                    ))));

        let binary_path_str = bin_path.unwrap_or_default();
        let (install_source, install_source_label) = if installed {
            detect_install_source(&binary_path_str, Some(meta))
        } else {
            ("", "")
        };
        let installed_at = if !pref.installed_at.trim().is_empty() {
            pref.installed_at.trim().to_string()
        } else if installed {
            let from_bin = file_mtime_iso(&binary_path_str);
            if !from_bin.is_empty() {
                from_bin
            } else {
                file_mtime_iso(&launch_path)
            }
        } else {
            String::new()
        };

        let mut item = json!({
            "id": meta.id,
            "name": meta.name,
            "glyph": meta.glyph,
            "kind": meta.kind,
            "tier": meta.tier,
            "nativeProtocol": meta.native_protocol,
            "description": meta.description,
            "installPkg": meta.install_pkg,
            "binary": meta.binary,
            "deepRoute": meta.deep_route,
            "setupRoute": meta.setup_route,
            "downloadUrl": meta.download_url,
            "capabilities": meta.capabilities,
            "mcpFormat": meta.mcp_format,
            "editions": meta.editions,
            "installed": installed,
            "installedAt": installed_at,
            "binaryPath": binary_path_str,
            "version": version,
            "running": running,
            "launchPath": launch_path,
            "configExists": config_exists,
            "configDir": paths.config_dir.to_string_lossy(),
            "primaryConfig": paths.primary_config.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "mcpFile": paths.mcp_file.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "promptFile": paths.prompt_file.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "skillsDir": paths.skills_dir.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            "liveMode": live_mode,
            "detectedBaseUrl": detected_base_url,
            "detectedModel": detected_model,
            "binding": binding,
            "preference": pref,
            "activeProviderName": active_provider_name,
            "mcpEnabledCount": mcp_enabled_count,
            "nativeMcpCount": native_mcp_count,
            "mcpTotalCount": mcp_total_count,
            "skillsEnabledCount": skills_enabled_count,
            "nativeSkillsCount": native_skills_count,
            "skillsTotalCount": skills_total_count,
            "promptExists": prompt_exists,
            "activePromptName": active_prompt_name,
        });
        // 生命周期能力位与安装来源（与 Node 端同名同值）
        if let Some(obj) = item.as_object_mut() {
            obj.insert(
                "instanceSpec".to_string(),
                serde_json::to_value(&meta.instance_spec).unwrap_or(Value::Null),
            );
            obj.insert(
                "installSource".to_string(),
                Value::String(install_source.to_string()),
            );
            obj.insert(
                "installSourceLabel".to_string(),
                Value::String(install_source_label.to_string()),
            );
            if let Value::Object(flags) = meta.lifecycle_flags() {
                obj.extend(flags);
            }
        }
        out.push(item);
    }
    Ok(out)
}

pub fn detect_all_apps(conn: &Connection) -> Result<Vec<Value>, String> {
    detect_all_apps_in(
        conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        true,
    )
}

pub fn plan_app_apply_in(
    conn: &Connection,
    intent: &ApplyIntent,
    home_dir: &Path,
    openclaw_dir: &Path,
    active_router_port: Option<u16>,
) -> Result<ApplyPlan, String> {
    plan_app_apply_with_custom_dir_in(
        conn,
        intent,
        home_dir,
        openclaw_dir,
        active_router_port,
        None,
    )
}

pub fn plan_app_apply_with_custom_dir_in(
    conn: &Connection,
    intent: &ApplyIntent,
    home_dir: &Path,
    openclaw_dir: &Path,
    active_router_port: Option<u16>,
    custom_dir_override: Option<&str>,
) -> Result<ApplyPlan, String> {
    let app_id = canonical_app_id(&intent.app_id);
    let raw_provider_id = intent.provider_id.trim();
    let mut warnings = Vec::new();
    let route_mode = match intent.route_mode.as_str() {
        "router" => "router",
        "aggregate" => "aggregate",
        _ => {
            if raw_provider_id == "clawpanel-official" {
                warnings.push("官方通道凭据受本机保险库保护，已自动切换为本地路由模式接入".into());
                "router"
            } else {
                "direct"
            }
        }
    };
    let uses_router = route_mode == "router" || route_mode == "aggregate";
    let provider = if raw_provider_id.is_empty() || raw_provider_id == "clawpanel-official" {
        None
    } else {
        get_provider_private_conn(conn, raw_provider_id)?
    };
    if route_mode == "direct" && provider.is_none() {
        return Err("直连模式必须选择一个有效的模型渠道".into());
    }
    let router = get_router_settings_conn(conn)?;
    let port = active_router_port.unwrap_or(router.port);
    let first_model_id = provider
        .as_ref()
        .and_then(|p| {
            p.models
                .iter()
                .find_map(|m| m.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");
    let model_id = if !intent.model_id.trim().is_empty() {
        intent.model_id.trim().to_string()
    } else if let Some(p) = provider
        .as_ref()
        .filter(|p| !p.default_model.trim().is_empty())
    {
        p.default_model.trim().to_string()
    } else {
        first_model_id.to_string()
    };

    let pref = if let Some(dir) = custom_dir_override.map(str::trim).filter(|s| !s.is_empty()) {
        let mut p = get_app_preference_conn(conn, app_id)?.unwrap_or_else(|| AppPreferenceRecord {
            app_id: app_id.to_string(),
            visible: true,
            pinned: false,
            custom_config_dir: String::new(),
            edition: String::new(),
            sort_order: 100,
            installed_at: String::new(),
            updated_at: String::new(),
        });
        p.custom_config_dir = dir.to_string();
        Some(p)
    } else {
        get_app_preference_conn(conn, app_id)?
    };
    let common_doc = get_common_config_in(conn, Some(app_id))?;
    let common_env_pairs = collect_common_env_pairs(&common_doc, app_id);
    let resolved_paths = resolve_app_paths(app_id, home_dir, openclaw_dir, pref.as_ref())?;
    let mut files = Vec::new();

    let mut push_file = |path: PathBuf, before: String, after: String, summary: String| {
        let label = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config");
        let diff = unified_diff(label, &before, &after);
        files.push(PlannedFile {
            path: path.to_string_lossy().into_owned(),
            exists: path.is_file(),
            changed: before != after,
            after,
            diff,
            summary,
        });
    };

    match app_id {
        "claude-code" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_object_strict(&p)?;
            apply_common_json_snippets(&mut doc, &common_doc, app_id);
            let obj = doc.as_object_mut().expect("object");
            let env_val = obj.entry("env").or_insert_with(|| json!({}));
            if !env_val.is_object() {
                *env_val = json!({});
            }
            let env = env_val.as_object_mut().expect("env object");
            if uses_router {
                env.insert(
                    "ANTHROPIC_BASE_URL".into(),
                    json!(format!("http://127.0.0.1:{port}/app/claude-code")),
                );
                env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(router.token));
                env.remove("ANTHROPIC_API_KEY");
                env.insert(
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
                    json!("1"),
                );
            } else if let Some(prov) = provider.as_ref() {
                env.insert("ANTHROPIC_BASE_URL".into(), json!(prov.base_url));
                let key_field = prov
                    .provider_config
                    .get("apiKeyField")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| *s == "ANTHROPIC_API_KEY" || *s == "ANTHROPIC_AUTH_TOKEN")
                    .unwrap_or("ANTHROPIC_AUTH_TOKEN");
                let other_field = if key_field == "ANTHROPIC_API_KEY" {
                    "ANTHROPIC_AUTH_TOKEN"
                } else {
                    "ANTHROPIC_API_KEY"
                };
                env.insert(key_field.into(), json!(prov.api_key));
                env.remove(other_field);
                let disable_nonessential = prov
                    .provider_config
                    .get("disableNonessentialTraffic")
                    .and_then(Value::as_bool);
                if disable_nonessential == Some(false) {
                    env.remove("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
                } else {
                    env.insert(
                        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
                        json!("1"),
                    );
                }
                if prov.protocol != "anthropic-messages" {
                    warnings.push(
                        "所选渠道协议非 Anthropic Messages，建议切换为「代理模式」启用自动协议互转"
                            .into(),
                    );
                }
            }
            if !model_id.is_empty() {
                env.insert("ANTHROPIC_MODEL".into(), json!(model_id));
            } else {
                env.remove("ANTHROPIC_MODEL");
            }
            let tiers_obj = intent.tier_models.as_object();
            for (k, env_k) in [
                ("haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"),
                ("sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"),
                ("opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"),
            ] {
                if let Some(v) = tiers_obj
                    .and_then(|t| t.get(k))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    env.insert(env_k.into(), json!(v));
                } else if !common_env_pairs.iter().any(|(ck, _)| ck == env_k) {
                    env.remove(env_k);
                }
            }
            if !model_id.is_empty() {
                obj.insert("model".into(), json!(model_id));
            } else {
                obj.remove("model");
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!(
                    "更新 Claude Code {}配置",
                    if uses_router {
                        "本地路由"
                    } else {
                        "直连"
                    }
                ),
            );

            if let Some(mcp_p) = resolved_paths.mcp_file.clone() {
                let before_mcp = read_text_or_empty(&mcp_p);
                let mut mcp_doc = read_json_object_strict(&mcp_p)?;
                if mcp_doc.get("hasCompletedOnboarding") != Some(&json!(true)) {
                    mcp_doc["hasCompletedOnboarding"] = json!(true);
                    let after_mcp = format!(
                        "{}\n",
                        serde_json::to_string_pretty(&mcp_doc).map_err(|e| e.to_string())?
                    );
                    push_file(
                        mcp_p,
                        before_mcp,
                        after_mcp,
                        "写入 Claude Code hasCompletedOnboarding 跳过首次引导".into(),
                    );
                }
            }
        }
        "codex" | "chatgpt" => {
            let toml_p = resolved_paths.primary_config.clone().unwrap();
            let before_toml = read_text_or_empty(&toml_p);
            let pre_toml = apply_common_toml_snippets(&before_toml, &common_doc, app_id)?;
            let (prov_key, prov_name, base_url, wire_api, key_val) = if uses_router {
                (
                    "clawpanel".to_string(),
                    "ClawPanel Smart Router".to_string(),
                    format!("http://127.0.0.1:{port}/app/{app_id}/v1"),
                    "responses",
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                let w = if prov.protocol == "openai-responses" {
                    "responses"
                } else {
                    "chat"
                };
                (
                    slugify_provider(prov),
                    prov.name.clone(),
                    prov.base_url.clone(),
                    w,
                    prov.api_key.clone(),
                )
            };
            let after_toml = patch_codex_toml(
                &pre_toml, &prov_key, &prov_name, &base_url, wire_api, &model_id,
            )?;
            push_file(
                toml_p,
                before_toml,
                after_toml,
                if app_id == "chatgpt" {
                    "无损更新 ChatGPT / Codex 桌面端 config.toml（保留全部注释与自定义配置）".into()
                } else {
                    "无损更新 Codex config.toml（保留全部注释与自定义配置）".into()
                },
            );

            let auth_p = resolved_paths.secondary_file.clone().unwrap();
            let before_auth = read_text_or_empty(&auth_p);
            let mut auth_doc = read_json_object_strict(&auth_p)?;
            if let Some(obj) = auth_doc.as_object_mut() {
                obj.insert("OPENAI_API_KEY".into(), json!(key_val));
                // 清理 Codex ChatGPT OAuth 残留字段，避免优先使用过期 OAuth 令牌
                obj.remove("tokens");
                obj.remove("last_refresh");
                if obj.get("auth_mode").and_then(Value::as_str) == Some("chatgpt") {
                    obj.remove("auth_mode");
                }
            }
            let after_auth = format!(
                "{}\n",
                serde_json::to_string_pretty(&auth_doc).map_err(|e| e.to_string())?
            );
            push_file(
                auth_p,
                before_auth,
                after_auth,
                "更新 Codex auth.json 鉴权密钥（清理过期 OAuth 残留）".into(),
            );
        }
        "gemini-cli" => {
            let env_p = resolved_paths.primary_config.clone().unwrap();
            let before_env = read_text_or_empty(&env_p);
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/gemini-cli"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (prov.base_url.clone(), prov.api_key.clone())
            };
            let mut updates: Vec<(&str, Option<&str>)> = common_env_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), Some(v.as_str())))
                .collect();
            updates.push(("GOOGLE_GEMINI_BASE_URL", Some(base_url.as_str())));
            updates.push(("GEMINI_API_KEY", Some(api_key.as_str())));
            updates.push((
                "GEMINI_MODEL",
                (!model_id.is_empty()).then_some(model_id.as_str()),
            ));
            let after_env = patch_env_file(&before_env, &updates);
            push_file(
                env_p,
                before_env,
                after_env,
                "精准更新 Gemini CLI .env".into(),
            );

            let set_p = resolved_paths.secondary_file.clone().unwrap();
            let before_set = read_text_or_empty(&set_p);
            let before_set_doc = read_json_object_strict(&set_p)?;
            let mut set_doc = before_set_doc.clone();
            apply_common_json_snippets(&mut set_doc, &common_doc, app_id);
            if !set_doc.get("security").is_some_and(Value::is_object) {
                set_doc["security"] = json!({});
            }
            if !set_doc["security"]
                .get("auth")
                .is_some_and(Value::is_object)
            {
                set_doc["security"]["auth"] = json!({});
            }
            set_doc["security"]["auth"]["selectedType"] = json!("gemini-api-key");
            let after_set =
                serialize_json_preserving_comments(&before_set, &before_set_doc, &set_doc)?;
            push_file(
                set_p,
                before_set,
                after_set,
                "确保 Gemini CLI 使用 API Key 认证模式".into(),
            );
        }
        "qwen-code" => {
            let env_p = resolved_paths.primary_config.clone().unwrap();
            let before_env = read_text_or_empty(&env_p);
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/qwen-code/v1"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (prov.base_url.clone(), prov.api_key.clone())
            };
            let mut updates: Vec<(&str, Option<&str>)> = common_env_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), Some(v.as_str())))
                .collect();
            updates.push(("OPENAI_BASE_URL", Some(base_url.as_str())));
            updates.push(("OPENAI_API_KEY", Some(api_key.as_str())));
            updates.push((
                "OPENAI_MODEL",
                (!model_id.is_empty()).then_some(model_id.as_str()),
            ));
            let after_env = patch_env_file(&before_env, &updates);
            push_file(
                env_p,
                before_env,
                after_env,
                "精准更新 Qwen Code .env".into(),
            );

            let set_p = resolved_paths.secondary_file.clone().unwrap();
            let before_set = read_text_or_empty(&set_p);
            let mut set_doc = read_json_object_strict(&set_p)?;
            apply_common_json_snippets(&mut set_doc, &common_doc, app_id);
            if !set_doc.get("security").is_some_and(Value::is_object) {
                set_doc["security"] = json!({});
            }
            if !set_doc["security"]
                .get("auth")
                .is_some_and(Value::is_object)
            {
                set_doc["security"]["auth"] = json!({});
            }
            set_doc["security"]["auth"]["selectedType"] = json!("openai");
            if !model_id.is_empty() {
                if !set_doc.get("model").is_some_and(Value::is_object) {
                    set_doc["model"] = json!({});
                }
                set_doc["model"]["name"] = json!(model_id);
            } else if let Some(model_obj) = set_doc.get_mut("model").and_then(Value::as_object_mut)
            {
                model_obj.remove("name");
                if model_obj.is_empty() {
                    if let Some(root_map) = set_doc.as_object_mut() {
                        root_map.remove("model");
                    }
                }
            }
            let after_set = format!(
                "{}\n",
                serde_json::to_string_pretty(&set_doc).map_err(|e| e.to_string())?
            );
            push_file(
                set_p,
                before_set,
                after_set,
                "更新 Qwen Code settings.json 认证与默认模型".into(),
            );
        }
        "kimi-code" => {
            let toml_p = resolved_paths.primary_config.clone().unwrap();
            let before_toml = read_text_or_empty(&toml_p);
            let pre_toml = apply_common_toml_snippets(&before_toml, &common_doc, app_id)?;
            let (prov_key, base_url, api_key) = if uses_router {
                (
                    "clawpanel".to_string(),
                    format!("http://127.0.0.1:{port}/app/kimi-code/v1"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (
                    slugify_provider(prov),
                    prov.base_url.clone(),
                    prov.api_key.clone(),
                )
            };
            let after_toml = patch_kimi_toml(&pre_toml, &prov_key, &base_url, &api_key, &model_id)?;
            push_file(
                toml_p,
                before_toml,
                after_toml,
                "无损更新 Kimi Code config.toml（保留原有注释与模型表）".into(),
            );
        }
        "minimax-code" => {
            let yaml_p = resolved_paths.primary_config.clone().unwrap();
            let before_yaml = read_text_or_empty(&yaml_p);
            validate_yaml_mapping_strict(&before_yaml, &yaml_p.to_string_lossy())?;
            let (base_url, api_key, proto) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/minimax-code"),
                    router.token.clone(),
                    "anthropic".to_string(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                let proto = if prov.protocol == "anthropic-messages" {
                    "anthropic"
                } else {
                    "openai"
                };
                (
                    prov.base_url.clone(),
                    prov.api_key.clone(),
                    proto.to_string(),
                )
            };
            let after_yaml = patch_yaml_section(
                &before_yaml,
                "custom_provider",
                &[
                    ("base_url", Some(base_url.as_str())),
                    ("api_key", Some(api_key.as_str())),
                    ("model", (!model_id.is_empty()).then_some(model_id.as_str())),
                    ("protocol", Some(proto.as_str())),
                ],
            );
            push_file(
                yaml_p,
                before_yaml,
                after_yaml,
                "更新 MiniMax Code config.yaml 自定义渠道".into(),
            );
        }
        "qoder-cli" | "zcode" | "step-code" => {
            let set_p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&set_p);
            let mut doc = read_json_object_strict(&set_p)?;
            apply_common_json_snippets(&mut doc, &common_doc, app_id);
            let (base_url, api_key, prov_name) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/{app_id}/v1"),
                    router.token.clone(),
                    "ClawPanel Smart Router".to_string(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (
                    prov.base_url.clone(),
                    prov.api_key.clone(),
                    prov.name.clone(),
                )
            };
            doc["baseUrl"] = json!(base_url);
            doc["apiKey"] = json!(api_key);
            if !model_id.is_empty() {
                doc["model"] = json!(model_id);
            } else if let Some(root_map) = doc.as_object_mut() {
                root_map.remove("model");
            }
            if !doc.get("provider").is_some_and(Value::is_object) {
                doc["provider"] = json!({});
            }
            doc["provider"]["name"] = json!(prov_name);
            doc["provider"]["baseUrl"] = json!(base_url);
            doc["provider"]["apiKey"] = json!(api_key);
            if !model_id.is_empty() {
                doc["provider"]["model"] = json!(model_id);
            } else if let Some(pm) = doc.get_mut("provider").and_then(Value::as_object_mut) {
                pm.remove("model");
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            let app_label = match app_id {
                "zcode" => "ZCode",
                "step-code" => "Step Code",
                _ => "Qoder CLI",
            };
            push_file(
                set_p,
                before,
                after,
                format!("更新 {app_label} settings.json 模型配置"),
            );
        }
        "aider" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            validate_yaml_mapping_strict(&before, &p.to_string_lossy())?;
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/aider/v1"),
                    router.token.clone(),
                )
            } else {
                let pr = provider.as_ref().unwrap();
                (pr.base_url.clone(), pr.api_key.clone())
            };
            let formatted_model = if model_id.is_empty() {
                String::new()
            } else if model_id.starts_with("openai/") {
                model_id.clone()
            } else {
                format!("openai/{model_id}")
            };
            let after = patch_aider_yaml_preserving_comments(
                &before,
                &[
                    ("openai-api-base", Some(base_url.as_str())),
                    ("openai-api-key", Some(api_key.as_str())),
                    (
                        "model",
                        (!formatted_model.is_empty()).then_some(formatted_model.as_str()),
                    ),
                ],
            )?;
            push_file(p, before, after, "更新 Aider .aider.conf.yml 配置".into());
        }
        "grok-cli" => {
            let toml_p = resolved_paths.primary_config.clone().unwrap();
            let before_toml = read_text_or_empty(&toml_p);
            let pre_toml = apply_common_toml_snippets(&before_toml, &common_doc, app_id)?;
            let (base_url, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/grok-cli/v1"),
                    router.token.clone(),
                )
            } else {
                let prov = provider.as_ref().unwrap();
                (prov.base_url.clone(), prov.api_key.clone())
            };
            let after_toml = patch_grok_cli_toml(&pre_toml, &base_url, &model_id)?;
            push_file(
                toml_p,
                before_toml,
                after_toml,
                "无损更新 Grok CLI config.toml（保留原有注释与配置）".into(),
            );

            if let Some(auth_p) = resolved_paths.secondary_file.clone() {
                let before_auth = read_text_or_empty(&auth_p);
                let mut auth_doc = read_json_object_strict(&auth_p)?;
                if let Some(obj) = auth_doc.as_object_mut() {
                    obj.insert("apiKey".into(), json!(api_key));
                }
                let after_auth = format!(
                    "{}\n",
                    serde_json::to_string_pretty(&auth_doc).map_err(|e| e.to_string())?
                );
                push_file(
                    auth_p,
                    before_auth,
                    after_auth,
                    "更新 Grok CLI auth.json API Key".into(),
                );
            }
        }
        "antigravity" | "grok-build" | "claude-desktop" | "copilot-cli" | "devin-desktop"
        | "cline" | "roo-code" | "kiro" | "codebuddy" | "factory-droid" | "trae" | "zed"
        | "workbuddy-ai" | "xintian-claw" => {
            warnings.push(
                "该应用的模型账号由客户端自身安全管理，ClawPanel 不篡改其登录态；请前往「共享资产」统一管理其 MCP、规则与 Skills"
                    .into(),
            );
        }
        "openclaw" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_object_strict(&p)?;
            apply_common_json_snippets(&mut doc, &common_doc, app_id);
            // 官方通道（或 official/ 前缀模型）经本地路由接入时，必须为模型补齐严格的上下文与兼容声明。
            let is_official_target = uses_router
                && (raw_provider_id == "clawpanel-official" || model_id.starts_with("official/"));
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            let mut models: Vec<Value> = provider
                .as_ref()
                .filter(|pr| !pr.models.is_empty())
                .map(|pr| {
                    pr.models
                        .iter()
                        .map(|m| {
                            let mut obj = m.as_object().cloned().unwrap_or_default();
                            let id = obj
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            obj.entry("name").or_insert_with(|| json!(id));
                            Value::Object(obj)
                        })
                        .collect()
                })
                .unwrap_or_else(|| {
                    if model_id.is_empty() {
                        Vec::new()
                    } else {
                        vec![json!({"id": model_id, "name": model_id})]
                    }
                });
            if is_official_target {
                // 复用 clawpanel-official 既有模型元数据；缺失时使用安全默认值并强制封顶 8192。
                let official_models = doc
                    .pointer("/models/providers/clawpanel-official/models")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for entry in models.iter_mut() {
                    let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
                    if !id.starts_with("official/") && provider.is_some() {
                        continue;
                    }
                    let official = official_models
                        .iter()
                        .find(|model| model.get("id").and_then(Value::as_str) == Some(id));
                    let context_window = official
                        .and_then(|model| model.get("contextWindow").and_then(Value::as_u64))
                        .filter(|value| *value >= 1)
                        .unwrap_or(200_000);
                    let max_tokens = official
                        .and_then(|model| model.get("maxTokens").and_then(Value::as_u64))
                        .filter(|value| *value >= 1)
                        .unwrap_or(2048)
                        .min(8192);
                    if let Some(obj) = entry.as_object_mut() {
                        obj.insert("contextWindow".into(), json!(context_window));
                        obj.insert("maxTokens".into(), json!(max_tokens));
                        obj.insert("reasoning".into(), json!(false));
                        obj.insert("input".into(), json!(["text"]));
                        obj.insert(
                            "compat".into(),
                            json!({
                                "supportsStore": false,
                                "supportsDeveloperRole": false,
                                "supportsReasoningEffort": false,
                                "supportsPromptCacheKey": false,
                                "maxTokensField": "max_tokens",
                            }),
                        );
                    }
                }
            }
            if !doc.get("models").is_some_and(Value::is_object) {
                doc["models"] = json!({});
            }
            if !doc["models"].get("providers").is_some_and(Value::is_object) {
                doc["models"]["providers"] = json!({});
            }
            let entry = if uses_router {
                json!({
                    "baseUrl": format!("http://127.0.0.1:{port}/app/openclaw/v1"),
                    "api": "openai-completions",
                    "apiKey": router.token,
                    "models": models,
                })
            } else {
                let pr = provider.as_ref().unwrap();
                let mut map = doc["models"]["providers"]
                    .get(&prov_key)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                if let Some(extra) = pr.provider_config.as_object() {
                    for (k, v) in extra {
                        map.insert(k.clone(), v.clone());
                    }
                }
                map.insert("baseUrl".into(), json!(pr.base_url));
                map.insert("api".into(), json!(pr.protocol));
                map.insert(
                    "apiKey".into(),
                    pr.api_key_ref.clone().unwrap_or_else(|| json!(pr.api_key)),
                );
                map.insert("models".into(), Value::Array(models));
                Value::Object(map)
            };
            doc["models"]["providers"][&prov_key] = entry;
            if !model_id.is_empty() {
                let primary = format!("{prov_key}/{model_id}");
                if !doc.get("agents").is_some_and(Value::is_object) {
                    doc["agents"] = json!({});
                }
                if !doc["agents"].get("defaults").is_some_and(Value::is_object) {
                    doc["agents"]["defaults"] = json!({});
                }
                if !doc["agents"]["defaults"]
                    .get("model")
                    .is_some_and(Value::is_object)
                {
                    doc["agents"]["defaults"]["model"] = json!({});
                }
                doc["agents"]["defaults"]["model"]["primary"] = json!(primary.clone());
                // 仅在已有非空模型白名单时登记主模型，绝不凭空创建 agents.defaults.models，
                // 以保留 OpenClaw 2026.8.1 未配置白名单时允许任意模型的默认行为。
                if doc
                    .pointer("/agents/defaults/models")
                    .and_then(Value::as_object)
                    .is_some_and(|models| !models.is_empty())
                {
                    if let Some(entries) = doc
                        .pointer_mut("/agents/defaults/models")
                        .and_then(Value::as_object_mut)
                    {
                        entries.entry(primary.clone()).or_insert_with(|| json!({}));
                    }
                }
                // 已有 modelPolicy.allow 时同步追加主模型，避免被策略拦截；字段不存在则不创建。
                if let Some(allow) = doc
                    .pointer_mut("/agents/defaults/modelPolicy/allow")
                    .and_then(Value::as_array_mut)
                {
                    if !allow
                        .iter()
                        .any(|value| value.as_str() == Some(primary.as_str()))
                    {
                        allow.push(json!(primary));
                    }
                }
            } else {
                if let Some(m) = doc
                    .pointer_mut("/agents/defaults/model")
                    .and_then(Value::as_object_mut)
                {
                    m.remove("primary");
                }
                warnings.push(
                    "目标线路未指定默认模型，已清除旧模型指针「agents.defaults.model.primary」，请为 OpenClaw 选择具体模型"
                        .into(),
                );
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!("更新 OpenClaw provider「{prov_key}」"),
            );
        }
        "hermes" => {
            let yaml_p = resolved_paths.primary_config.clone().unwrap();
            let before_yaml = read_text_or_empty(&yaml_p);
            validate_yaml_mapping_strict(&before_yaml, &yaml_p.to_string_lossy())?;

            let env_p = resolved_paths.secondary_file.clone().unwrap();
            let before_env = read_text_or_empty(&env_p);
            let router_url = format!("http://127.0.0.1:{port}/app/hermes/v1");
            let mut base_env_updates: Vec<(&str, Option<&str>)> = common_env_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), Some(v.as_str())))
                .collect();
            let (after_env, target_prov) = if uses_router {
                base_env_updates.push(("OPENAI_BASE_URL", Some(router_url.as_str())));
                base_env_updates.push(("OPENAI_API_KEY", Some(router.token.as_str())));
                (patch_env_file(&before_env, &base_env_updates), "custom")
            } else {
                let pr = provider.as_ref().unwrap();
                match pr.protocol.as_str() {
                    "anthropic-messages" => {
                        base_env_updates.push(("OPENAI_BASE_URL", None));
                        base_env_updates.push(("OPENAI_API_KEY", None));
                        base_env_updates.push(("ANTHROPIC_API_KEY", Some(&pr.api_key)));
                        (patch_env_file(&before_env, &base_env_updates), "anthropic")
                    }
                    "google-generative-ai" => {
                        base_env_updates.push(("OPENAI_BASE_URL", None));
                        base_env_updates.push(("OPENAI_API_KEY", None));
                        base_env_updates.push(("GOOGLE_API_KEY", Some(&pr.api_key)));
                        (patch_env_file(&before_env, &base_env_updates), "gemini")
                    }
                    _ => {
                        base_env_updates.push(("OPENAI_BASE_URL", Some(&pr.base_url)));
                        base_env_updates.push(("OPENAI_API_KEY", Some(&pr.api_key)));
                        (patch_env_file(&before_env, &base_env_updates), "custom")
                    }
                }
            };
            push_file(
                env_p,
                before_env,
                after_env,
                "更新 Hermes .env 凭据与地址".into(),
            );

            let after_yaml = patch_hermes_model_yaml(&before_yaml, target_prov, &model_id);
            push_file(
                yaml_p,
                before_yaml,
                after_yaml,
                "更新 Hermes config.yaml 默认模型".into(),
            );
        }
        "opencode" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let before_doc = read_json_object_strict(&p)?;
            let mut doc = before_doc.clone();
            apply_common_json_snippets(&mut doc, &common_doc, app_id);
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            let mut model_map = serde_json::Map::new();
            if let Some(pr) = provider.as_ref() {
                for m in &pr.models {
                    if let Some(id) = m.get("id").and_then(Value::as_str) {
                        let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
                        model_map.insert(id.into(), json!({"name": name}));
                    }
                }
            }
            if !model_id.is_empty() && !model_map.contains_key(&model_id) {
                model_map.insert(model_id.clone(), json!({"name": model_id}));
            }
            if !doc.get("provider").is_some_and(Value::is_object) {
                doc["provider"] = json!({});
            }
            let (name, base_url, api_key, npm_pkg) = if uses_router {
                (
                    "ClawPanel Router".to_string(),
                    format!("http://127.0.0.1:{port}/app/opencode/v1"),
                    router.token.clone(),
                    "@ai-sdk/openai-compatible",
                )
            } else {
                let pr = provider.as_ref().unwrap();
                let npm = match pr.protocol.as_str() {
                    "anthropic-messages" => "@ai-sdk/anthropic",
                    "openai-completions" | "openai-responses" => "@ai-sdk/openai",
                    "google-generative-ai" => "@ai-sdk/google",
                    _ => "@ai-sdk/openai-compatible",
                };
                (
                    pr.name.clone(),
                    pr.base_url.clone(),
                    pr.api_key.clone(),
                    npm,
                )
            };
            doc["provider"][&prov_key] = json!({
                "npm": npm_pkg,
                "name": name,
                "options": { "baseURL": base_url, "apiKey": api_key },
                "models": Value::Object(model_map),
            });
            if !model_id.is_empty() {
                doc["model"] = json!(format!("{prov_key}/{model_id}"));
            } else {
                if let Some(root_map) = doc.as_object_mut() {
                    root_map.remove("model");
                }
                warnings.push(
                    "目标线路未指定默认模型，已清除旧模型指针「model」，请为 OpenCode 选择具体模型"
                        .into(),
                );
            }
            let after = serialize_json_preserving_comments(&before, &before_doc, &doc)?;
            push_file(
                p,
                before,
                after,
                format!("更新 OpenCode 配置「{prov_key}」"),
            );
        }
        "pi" | "oh-my-pi" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_object_strict(&p)?;
            apply_common_json_snippets(&mut doc, &common_doc, app_id);
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            if !doc.get("providers").is_some_and(Value::is_object) {
                doc["providers"] = json!({});
            }
            let (base_url, api, api_key) = if uses_router {
                (
                    format!("http://127.0.0.1:{port}/app/{app_id}/v1"),
                    "openai-completions".to_string(),
                    router.token.clone(),
                )
            } else {
                let pr = provider.as_ref().unwrap();
                (pr.base_url.clone(), pr.protocol.clone(), pr.api_key.clone())
            };
            let mut models: Vec<Value> = provider
                .as_ref()
                .map(|pr| {
                    pr.models
                        .iter()
                        .filter_map(|m| {
                            let id = m.get("id").and_then(Value::as_str)?;
                            let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
                            Some(json!({"id": id, "name": name}))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if models.is_empty() && !model_id.is_empty() {
                models.push(json!({"id": model_id, "name": model_id}));
            }
            doc["providers"][&prov_key] = json!({
                "baseUrl": base_url,
                "api": api,
                "apiKey": api_key,
                "models": models,
            });
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            let app_label = if app_id == "oh-my-pi" {
                "Oh My Pi"
            } else {
                "Pi"
            };
            push_file(
                p,
                before,
                after,
                format!("更新 {app_label} models.json「{prov_key}」"),
            );

            let settings_p = resolved_paths.config_dir.join("settings.json");
            let before_set = read_text_or_empty(&settings_p);
            let mut set_doc = read_json_object_strict(&settings_p)?;
            set_doc["defaultProvider"] = json!(prov_key);
            if !model_id.is_empty() {
                set_doc["defaultModel"] = json!(model_id);
            } else if let Some(root_map) = set_doc.as_object_mut() {
                root_map.remove("defaultModel");
            }
            let after_set = format!(
                "{}\n",
                serde_json::to_string_pretty(&set_doc).map_err(|e| e.to_string())?
            );
            push_file(
                settings_p,
                before_set,
                after_set,
                format!("更新 {app_label} settings.json 默认模型"),
            );
        }
        "deepseek-harness" => {
            let p = resolved_paths.primary_config.clone().unwrap();
            let before = read_text_or_empty(&p);
            let mut doc = read_json_object_strict(&p)?;
            apply_common_json_snippets(&mut doc, &common_doc, app_id);
            let prov_key = if uses_router {
                "clawpanel-router".to_string()
            } else {
                slugify_provider(provider.as_ref().unwrap())
            };
            let (prov_name, api_proto, base_url, api_key) = if uses_router {
                (
                    "ClawPanel Smart Router".to_string(),
                    "openai-completions".to_string(),
                    format!("http://127.0.0.1:{port}/app/deepseek-harness/v1"),
                    router.token.clone(),
                )
            } else {
                let pr = provider.as_ref().unwrap();
                (
                    pr.name.clone(),
                    pr.protocol.clone(),
                    pr.base_url.clone(),
                    pr.api_key.clone(),
                )
            };
            let mut models: Vec<Value> = provider
                .as_ref()
                .map(|pr| {
                    pr.models
                        .iter()
                        .filter_map(|m| {
                            let id = m.get("id").and_then(Value::as_str)?;
                            let name = m.get("name").and_then(Value::as_str).unwrap_or(id);
                            Some(json!({"id": id, "name": name}))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if models.is_empty() && !model_id.is_empty() {
                models.push(json!({"id": model_id, "name": model_id}));
            }
            doc["providerId"] = json!(prov_key);
            doc["name"] = json!(prov_name);
            doc["api"] = json!(api_proto);
            doc["baseURL"] = json!(base_url);
            doc["apiKey"] = json!(api_key);
            doc["models"] = Value::Array(models);
            if !model_id.is_empty() {
                doc["defaultModel"] = json!(model_id);
                if let Some(root_map) = doc.as_object_mut() {
                    root_map.remove("model");
                }
            } else if let Some(root_map) = doc.as_object_mut() {
                root_map.remove("defaultModel");
                root_map.remove("model");
            }
            let after = format!(
                "{}\n",
                serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?
            );
            push_file(
                p,
                before,
                after,
                format!("更新 DeepSeek Harness switch-provider.json「{prov_key}」"),
            );
        }
        _ => return Err(format!("未知工具: {app_id}")),
    }

    if uses_router && files.iter().any(|f| is_wsl_unc_path(&f.path)) {
        warnings.push(
            "检测到目标配置位于 WSL 路径（\\\\wsl.localhost 或 \\\\wsl$），WSL2 默认网络下 127.0.0.1 指向子系统内部；如需代理请开启 WSL mirrored 网络模式或 localhostForwarding"
                .into(),
        );
    }

    Ok(ApplyPlan {
        app_id: app_id.to_string(),
        route_mode: route_mode.to_string(),
        provider_id: intent.provider_id.clone(),
        model_id,
        files,
        warnings,
    })
}

pub fn apply_app_plan_in(
    conn: &Connection,
    intent: &ApplyIntent,
    home_dir: &Path,
    openclaw_dir: &Path,
    active_router_port: Option<u16>,
) -> Result<Value, String> {
    let plan = plan_app_apply_in(conn, intent, home_dir, openclaw_dir, active_router_port)?;
    let mut created_snapshots = Vec::new();
    let mut files_written = Vec::new();

    let write_res: Result<(), String> = (|| {
        for file in &plan.files {
            if !file.changed {
                continue;
            }
            let target = PathBuf::from(&file.path);
            let snap = capture_snapshot(
                conn,
                openclaw_dir,
                &plan.app_id,
                &target,
                &format!(
                    "apply:{}:{}",
                    plan.route_mode,
                    if plan.provider_id.is_empty() {
                        "router"
                    } else {
                        &plan.provider_id
                    }
                ),
            )?;
            created_snapshots.push(snap);
            write_text_atomic(&target, &file.after, true)?;
            let readback =
                std::fs::read_to_string(&target).map_err(|e| format!("写入后回读核对失败: {e}"))?;
            if readback != file.after {
                return Err(format!("写入后回读核对不一致: {}", file.path));
            }
            files_written.push(file.path.clone());
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        for snap in created_snapshots.iter().rev() {
            let _ = restore_snapshot(conn, openclaw_dir, &snap.id);
        }
        return Err(err);
    }

    let prev = get_app_binding_conn(conn, &plan.app_id)?.unwrap_or_default();
    let provider_changed =
        !plan.provider_id.is_empty() && plan.provider_id != prev.active_provider_id;
    let binding = AppBindingRecord {
        app_id: plan.app_id.clone(),
        route_mode: plan.route_mode.clone(),
        active_provider_id: if !plan.provider_id.is_empty() {
            plan.provider_id.clone()
        } else {
            prev.active_provider_id
        },
        active_model_id: if !plan.model_id.is_empty() {
            plan.model_id.clone()
        } else if provider_changed {
            // 切换了不同渠道且目标线路无默认模型时，绝不用旧渠道模型反向污染 switch.db
            String::new()
        } else {
            prev.active_model_id
        },
        tier_models: if intent.tier_models.is_object() {
            intent.tier_models.clone()
        } else {
            prev.tier_models
        },
        failover_chain: intent.failover_chain.clone().unwrap_or(prev.failover_chain),
        failover_enabled: intent.failover_enabled.unwrap_or(prev.failover_enabled),
        official_fallback: intent.official_fallback.unwrap_or(prev.official_fallback),
        last_synced_hash: created_snapshots
            .first()
            .map(|s| s.sha256_before.clone())
            .unwrap_or(prev.last_synced_hash),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    upsert_app_binding_conn(conn, &binding)?;

    Ok(json!({
        "ok": true,
        "appId": plan.app_id,
        "routeMode": plan.route_mode,
        "snapshots": created_snapshots,
        "filesWritten": files_written,
        "warnings": plan.warnings,
        "binding": binding,
    }))
}

pub fn plan_app_apply(
    conn: &Connection,
    intent: &ApplyIntent,
    active_router_port: Option<u16>,
) -> Result<ApplyPlan, String> {
    plan_app_apply_in(
        conn,
        intent,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        active_router_port,
    )
}

pub fn apply_app_plan(
    conn: &Connection,
    intent: &ApplyIntent,
    active_router_port: Option<u16>,
) -> Result<Value, String> {
    apply_app_plan_in(
        conn,
        intent,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        active_router_port,
    )
}

fn semver_v_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?:^|[^A-Za-z0-9_.-])[vV](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)").unwrap()
    })
}

fn semver_bare_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)").unwrap())
}

fn split_semver(ver: &str) -> ([u64; 3], Vec<String>) {
    let clean = ver.trim().trim_start_matches('v').trim_start_matches('V');
    let (core_str, pre_str) = clean.split_once('-').unwrap_or((clean, ""));
    let mut nums = [0u64; 3];
    for (idx, part) in core_str.split('.').take(3).enumerate() {
        nums[idx] = part.parse::<u64>().unwrap_or(0);
    }
    let pre = if pre_str.is_empty() {
        Vec::new()
    } else {
        pre_str.split('.').map(str::to_string).collect()
    };
    (nums, pre)
}

/// SemVer 2.0 语义比较（返回 `Ordering`）
pub(crate) fn compare_semver(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (ca, pa) = split_semver(a);
    let (cb, pb) = split_semver(b);
    for i in 0..3 {
        if ca[i] != cb[i] {
            return ca[i].cmp(&cb[i]);
        }
    }
    match (pa.is_empty(), pb.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            let len = pa.len().max(pb.len());
            for i in 0..len {
                match (pa.get(i), pb.get(i)) {
                    (None, Some(_)) => return Ordering::Less,
                    (Some(_), None) => return Ordering::Greater,
                    (Some(ia), Some(ib)) => {
                        if ia == ib {
                            continue;
                        }
                        let na = ia.chars().all(|c| c.is_ascii_digit());
                        let nb = ib.chars().all(|c| c.is_ascii_digit());
                        match (na, nb) {
                            (true, true) => {
                                let va = ia.parse::<u64>().unwrap_or(0);
                                let vb = ib.parse::<u64>().unwrap_or(0);
                                if va != vb {
                                    return va.cmp(&vb);
                                }
                            }
                            (true, false) => return Ordering::Less,
                            (false, true) => return Ordering::Greater,
                            (false, false) => return ia.cmp(ib),
                        }
                    }
                    (None, None) => break,
                }
            }
            Ordering::Equal
        }
    }
}

/// 提取语义化版本号（支持要求前置 `v` 以避开 HTML/SVG 坐标误匹配）
pub(crate) fn extract_semver(raw: &str, require_v_prefix: bool) -> String {
    if raw.is_empty() {
        return String::new();
    }
    if require_v_prefix {
        let mut best = String::new();
        for cap in semver_v_regex().captures_iter(raw) {
            if let Some(m) = cap.get(1) {
                let candidate = m.as_str();
                if best.is_empty() || compare_semver(candidate, &best).is_gt() {
                    best = candidate.to_string();
                }
            }
        }
        return best;
    }
    semver_bare_regex()
        .captures(raw)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_default()
}

/// 解析 心甜Claw 运行态与真实客户端版本（与 xtcli 辅助工具版本严格区分）
/// 优先级：1. xtcli health --json -> 2. xtcli version --json -> 3. remote_prompts_cache.json -> 4. Windows PE / xtcli --version 兜底
pub(crate) fn resolve_xintian_client_state(
    paths: &ResolvedAppPaths,
    bin_path: Option<&str>,
    detect_bins: bool,
) -> (bool, String) {
    let debug_file = paths.config_dir.join("runtime").join("debug-server.json");
    let prompts_cache_file = paths.config_dir.join("remote_prompts_cache.json");
    let mut running = false;
    let mut version = String::new();

    if detect_bins {
        if let Some(bin) = bin_path.filter(|s| !s.trim().is_empty()) {
            // 1. 单次 1200ms 快速调用 xtcli health --json 同时拿到 running 与 client_version
            let h = probe_command_output(
                bin,
                &["health", "--json"],
                Duration::from_millis(1200),
                None,
            );
            if h.ok {
                if let Ok(doc) = serde_json::from_str::<Value>(h.stdout.trim()) {
                    running = doc.get("ok").and_then(Value::as_bool).unwrap_or(false);
                    let cv = doc
                        .get("client_version")
                        .or_else(|| doc.get("clientVersion"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    version = extract_semver(cv, false);
                }
            }
            // 2. 若 health 未返回 client_version，尝试 xtcli version --json
            if version.is_empty() {
                let v = probe_command_output(
                    bin,
                    &["version", "--json"],
                    Duration::from_millis(1200),
                    None,
                );
                if v.ok {
                    if let Ok(doc) = serde_json::from_str::<Value>(v.stdout.trim()) {
                        let cv = doc
                            .get("client_version")
                            .or_else(|| doc.get("clientVersion"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        version = extract_semver(cv, false);
                    }
                }
            }
        }
    } else if let Ok(raw) = std::fs::read_to_string(&debug_file) {
        if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
            let port = doc.get("port").and_then(Value::as_u64).unwrap_or(0);
            if port > 0 && port <= 65535 && doc.get("ok").and_then(Value::as_bool) != Some(false) {
                running = true;
            }
        }
    }

    // 3. 未运行或调试服务未响应时，从 ~/.xintian-claw/remote_prompts_cache.json 读取 app_version
    if version.is_empty() && prompts_cache_file.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&prompts_cache_file) {
            if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                let av = doc
                    .get("app_version")
                    .or_else(|| doc.get("appVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                version = extract_semver(av, false);
            }
        }
    }
    if version.is_empty() && running && debug_file.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&debug_file) {
            if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
                let cv = doc
                    .get("client_version")
                    .or_else(|| doc.get("clientVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                version = extract_semver(cv, false);
            }
        }
    }

    // 4. Windows PE ProductVersion/FileVersion 兜底；前三者皆失败时才回退 xtcli --version
    if version.is_empty() && detect_bins {
        if let Some(lp) = paths.launch_path.as_deref() {
            version = read_windows_exe_version_fast(lp);
        }
        if version.is_empty() {
            if let Some(bin) = bin_path.filter(|s| !s.trim().is_empty()) {
                let raw = read_version_fast(bin);
                let parsed = extract_semver(&raw, false);
                version = if parsed.is_empty() { raw } else { parsed };
            }
        }
    }

    (running, version)
}

/// 检查应用最新版本（支持 npm CLI、PyPI CLI 与 心甜Claw 官网下载页版本比对）
pub async fn check_app_update_in(
    isolated_openclaw_dir: Option<&Path>,
    home_dir: &Path,
    app_id: String,
    current_version_override: Option<String>,
    url_override: Option<String>,
) -> Result<Value, String> {
    let id = app_id.trim().to_string();
    let meta = find_catalog_app(&id).ok_or_else(|| format!("未知工具: {id}"))?;

    let real_dir = isolated_openclaw_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(crate::commands::openclaw_dir);
    let home_buf = home_dir.to_path_buf();
    let id_for_ver = id.clone();
    let dir_for_ver = real_dir.clone();

    let current_version = if let Some(ref ov) = current_version_override {
        extract_semver(ov, false)
    } else {
        tokio::task::spawn_blocking(move || {
            let conn = super::db::open_db_at(&dir_for_ver).ok();
            let pref = conn
                .as_ref()
                .and_then(|c| get_app_preference_conn(c, &id_for_ver).ok().flatten());
            let paths = resolve_app_paths(&id_for_ver, &home_buf, &dir_for_ver, pref.as_ref()).ok();
            let mut bin_path = if !meta.binary.is_empty() {
                find_binary_in(&meta.binary, &home_buf)
            } else {
                None
            };
            if bin_path.is_none() {
                if let Some(cli_p) = paths
                    .as_ref()
                    .and_then(|p| p.cli_path.as_ref())
                    .filter(|p| p.is_file())
                {
                    bin_path = Some(cli_p.to_string_lossy().into_owned());
                }
            }
            if let Some(bp) = bin_path.as_deref() {
                if is_broken_cli_stub(&id_for_ver, bp) {
                    bin_path = None;
                }
            }
            if id_for_ver == "xintian-claw" {
                if let Some(p) = paths.as_ref() {
                    let (_, ver) = resolve_xintian_client_state(p, bin_path.as_deref(), true);
                    ver
                } else {
                    String::new()
                }
            } else {
                let raw = bin_path
                    .as_deref()
                    .map(|bp| {
                        let v = read_version_fast(bp);
                        if v.is_empty() {
                            read_npm_package_version_fallback(bp, meta)
                        } else {
                            v
                        }
                    })
                    .unwrap_or_default();
                extract_semver(&raw, false)
            }
        })
        .await
        .map_err(|e| format!("读取本地版本失败: {e}"))?
    };

    // PyPI 包元数据体量较大（如 aider-chat 约 300KB+），弱网下将超时放宽至 10 秒
    let http_timeout_secs = if meta.install_method() == InstallMethod::Pip {
        10
    } else {
        6
    };
    let client = {
        let conn = super::db::open_db_at(&real_dir)?;
        get_cached_http_client(&conn, Some(http_timeout_secs))?
    };

    if id == "xintian-claw" {
        let download_url = url_override
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if meta.download_url.is_empty() {
                    "https://xtclaw.xtnet.cc/download".to_string()
                } else {
                    meta.download_url.clone()
                }
            });
        validate_outbound_url(&download_url)?;
        let resp = client
            .get(&download_url)
            .header("accept", "text/html,application/xhtml+xml,*/*")
            .send()
            .await
            .map_err(|e| format!("获取 心甜Claw 最新版本失败: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        if status >= 400 {
            return Err(format!("获取 心甜Claw 最新版本失败: HTTP {status}"));
        }
        let latest_version = extract_semver(&body, true);
        if latest_version.is_empty() {
            return Err("未能从下载页解析 心甜Claw 最新版本号".into());
        }
        let has_update = !current_version.is_empty()
            && compare_semver(&current_version, &latest_version).is_lt();
        return Ok(json!({
            "ok": true,
            "appId": id,
            "currentVersion": current_version,
            "latestVersion": latest_version,
            "hasUpdate": has_update,
            "packageName": "",
            "installMethod": meta.install_method().as_str(),
            "canAutoUpgrade": false,
            "downloadUrl": if meta.download_url.is_empty() { "https://xtclaw.xtnet.cc/download" } else { meta.download_url.as_str() },
        }));
    }

    if meta.install_pkg.is_empty() {
        return Err(format!("{} 未配置自动版本检查源", meta.name));
    }

    if meta.install_method() == InstallMethod::Pip {
        let base = url_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("https://pypi.org")
            .trim_end_matches('/')
            .to_string();
        let url = format!("{base}/pypi/{}/json", meta.install_pkg);
        let fetched: Result<String, String> = async {
            validate_outbound_url(&url)?;
            let resp = client
                .get(&url)
                .header("accept", "application/json")
                .send()
                .await
                .map_err(|e| {
                    if e.is_timeout() {
                        "请求超时".to_string()
                    } else {
                        e.to_string()
                    }
                })?;
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            if status >= 400 {
                return Err(format!("HTTP {status}"));
            }
            let doc: Value =
                serde_json::from_str(&text).map_err(|_| "响应非有效 JSON".to_string())?;
            let ver = extract_semver(
                doc.pointer("/info/version")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                false,
            );
            if ver.is_empty() {
                Err("响应缺少 info.version 字段".to_string())
            } else {
                Ok(ver)
            }
        }
        .await;
        let latest_version =
            fetched.map_err(|e| format!("检查 {} 最新版本失败: {e}", meta.name))?;
        let has_update = !current_version.is_empty()
            && compare_semver(&current_version, &latest_version).is_lt();
        return Ok(json!({
            "ok": true,
            "appId": id,
            "currentVersion": current_version,
            "latestVersion": latest_version,
            "hasUpdate": has_update,
            "packageName": meta.install_pkg,
            "installMethod": "pip",
            "canAutoUpgrade": true,
            "downloadUrl": "",
        }));
    }

    let mut registries: Vec<String> = Vec::new();
    if let Some(ov_reg) = url_override.filter(|s| !s.trim().is_empty()) {
        registries.push(ov_reg.trim().trim_end_matches('/').to_string());
    } else {
        if let Ok(cfg_reg) = crate::commands::config::get_npm_registry() {
            let clean = cfg_reg.trim().trim_end_matches('/').to_string();
            if !clean.is_empty() {
                registries.push(clean);
            }
        }
        for r in [
            "https://registry.npmmirror.com",
            "https://registry.npmjs.org",
        ] {
            if !registries.iter().any(|x| x == r) {
                registries.push(r.to_string());
            }
        }
    }

    let target_npm_pkg = if id == "openclaw"
        && (current_version.to_ascii_lowercase().contains("-zh")
            || current_version_override
                .as_deref()
                .is_some_and(|s| s.to_ascii_lowercase().contains("-zh")))
    {
        "@qingchencloud/openclaw-zh"
    } else {
        meta.install_pkg.as_str()
    };

    let mut latest_version = String::new();
    let mut last_err = String::new();
    for reg in &registries {
        let url = format!("{reg}/{target_npm_pkg}/latest");
        if let Err(err) = validate_outbound_url(&url) {
            last_err = err;
            continue;
        }
        match client
            .get(&url)
            .header("accept", "application/json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                if status >= 400 {
                    last_err = format!("HTTP {status}");
                    continue;
                }
                if let Ok(doc) = serde_json::from_str::<Value>(&text) {
                    let ver = extract_semver(
                        doc.get("version").and_then(Value::as_str).unwrap_or(""),
                        false,
                    );
                    if !ver.is_empty() {
                        latest_version = ver;
                        break;
                    }
                    last_err = "响应缺少 version 字段".into();
                } else {
                    last_err = "响应非有效 JSON".into();
                }
            }
            Err(err) => {
                last_err = if err.is_timeout() {
                    "请求超时".into()
                } else {
                    err.to_string()
                };
            }
        }
    }
    if latest_version.is_empty() {
        return Err(format!(
            "检查 {} 最新版本失败: {}",
            meta.name,
            if last_err.is_empty() {
                "上游不可达"
            } else {
                &last_err
            }
        ));
    }

    let has_update =
        !current_version.is_empty() && compare_semver(&current_version, &latest_version).is_lt();
    Ok(json!({
        "ok": true,
        "appId": id,
        "currentVersion": current_version,
        "latestVersion": latest_version,
        "hasUpdate": has_update,
        "packageName": target_npm_pkg,
        "installMethod": "npm",
        "canAutoUpgrade": true,
        "downloadUrl": "",
    }))
}

pub async fn check_app_update(app_id: String) -> Result<Value, String> {
    check_app_update_in(None, &default_home_dir(), app_id, None, None).await
}

/// 独立拉起可启动的桌面端应用（如 心甜Claw）
pub fn launch_app_in(
    conn: &Connection,
    home_dir: &Path,
    openclaw_dir: &Path,
    app_id: &str,
) -> Result<Value, String> {
    let id = app_id.trim();
    let meta = find_catalog_app(id).ok_or_else(|| format!("未知工具: {id}"))?;
    let pref = get_app_preference_conn(conn, id)?;
    let paths = resolve_app_paths(id, home_dir, openclaw_dir, pref.as_ref())?;
    let candidate = paths
        .launch_path
        .filter(|p| p.exists())
        .ok_or_else(|| format!("未检测到 {} 客户端可执行文件，请先下载安装", meta.name))?;
    let launched_str = candidate.to_string_lossy().into_owned();

    #[cfg(target_os = "macos")]
    {
        if launched_str.ends_with(".app") {
            Command::new("open")
                .args(["-a", &launched_str])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("启动 {} 失败: {e}", meta.name))?;
        } else {
            Command::new(&candidate)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("启动 {} 失败: {e}", meta.name))?;
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        Command::new(&candidate)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x00000200)
            .spawn()
            .map_err(|e| format!("启动 {} 失败: {e}", meta.name))?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Command::new(&candidate)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("启动 {} 失败: {e}", meta.name))?;
    }

    Ok(json!({
        "ok": true,
        "appId": id,
        "launchedPath": launched_str,
    }))
}

pub fn launch_app(app_id: &str) -> Result<Value, String> {
    let conn = super::db::open_default_db()?;
    launch_app_in(
        &conn,
        &default_home_dir(),
        &crate::commands::openclaw_dir(),
        app_id,
    )
}

fn nearest_existing_dir(target: &Path) -> Option<PathBuf> {
    let mut cur = target.to_path_buf();
    loop {
        if cur.exists() {
            return Some(cur);
        }
        if !cur.pop() {
            return None;
        }
    }
}

fn validate_config_syntax_and_writability(
    file_opt: Option<&PathBuf>,
    config_dir: &Path,
) -> Result<String, String> {
    let Some(file_path) = file_opt else {
        let base = nearest_existing_dir(config_dir)
            .ok_or_else(|| format!("配置目录不存在且无法定位上级目录: {}", config_dir.display()))?;
        let meta = std::fs::metadata(&base).map_err(|e| format!("无法读取目录权限: {e}"))?;
        if meta.permissions().readonly() {
            return Err(format!("配置目录只读不可写: {}", base.display()));
        }
        return Ok(format!("配置目录可写 ({})", config_dir.display()));
    };

    if !file_path.exists() {
        let parent = file_path.parent().unwrap_or(config_dir);
        let base = nearest_existing_dir(parent)
            .ok_or_else(|| format!("无法创建配置目录: {}", parent.display()))?;
        let meta = std::fs::metadata(&base).map_err(|e| format!("无法读取目录权限: {e}"))?;
        if meta.permissions().readonly() {
            return Err(format!("配置目录只读不可写: {}", base.display()));
        }
        let fname = file_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config");
        return Ok(format!(
            "配置文件尚未创建，目录可写（应用后自动生成: {fname}）"
        ));
    }

    let meta = std::fs::metadata(file_path).map_err(|e| format!("读取配置权限失败: {e}"))?;
    if !meta.is_file() {
        return Err(format!("目标路径不是普通文件: {}", file_path.display()));
    }
    if meta.permissions().readonly() {
        return Err(format!("配置文件只读不可写: {}", file_path.display()));
    }
    let raw = std::fs::read_to_string(file_path)
        .map_err(|e| format!("读取配置文件失败 ({}): {e}", file_path.display()))?;
    let lower = file_path.to_string_lossy().to_ascii_lowercase();
    if lower.ends_with(".json") || lower.ends_with(".jsonc") {
        parse_jsonc_object(&raw, &file_path.to_string_lossy())?;
    } else if lower.ends_with(".toml") {
        raw.parse::<toml_edit::DocumentMut>()
            .map_err(|e| format!("TOML 配置文件语法无效 ({}): {e}", file_path.display()))?;
    } else if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        validate_yaml_mapping_strict(&raw, &file_path.to_string_lossy())?;
    }
    let fname = file_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    Ok(format!("配置文件语法合法且可读写 ({fname})"))
}

/// 4 步结构化兼容性体检（支持隔离目录与测试环境变量开关）
pub async fn app_compat_check_in(
    isolated_openclaw_dir: Option<&Path>,
    home_dir: &Path,
    app_id: String,
    provider_id: String,
    model_id: String,
    route_mode: String,
    include_process_env: bool,
) -> Result<Value, String> {
    let id = app_id.trim().to_string();
    let meta = find_catalog_app(&id).ok_or_else(|| format!("未知工具: {id}"))?;
    let real_dir = isolated_openclaw_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(crate::commands::openclaw_dir);

    let (paths, eff_route_mode, eff_provider_id, eff_model_id, resolved_prov) = {
        let conn = super::db::open_db_at(&real_dir)?;
        let pref = get_app_preference_conn(&conn, &id)?;
        let paths = resolve_app_paths(&id, home_dir, &real_dir, pref.as_ref())?;
        let binding = get_app_binding_conn(&conn, &id)?;
        let eff_route = if !route_mode.trim().is_empty() {
            route_mode.trim().to_string()
        } else if let Some(ref b) = binding {
            b.route_mode.clone()
        } else {
            "direct".to_string()
        };
        let eff_prov = if !provider_id.trim().is_empty() {
            provider_id.trim().to_string()
        } else if let Some(ref b) = binding {
            b.active_provider_id.clone()
        } else {
            String::new()
        };
        let eff_model = if !model_id.trim().is_empty() {
            model_id.trim().to_string()
        } else if let Some(ref b) = binding {
            b.active_model_id.clone()
        } else {
            String::new()
        };
        let prov = if !eff_prov.is_empty() && eff_prov != "clawpanel-official" {
            get_provider_private_conn(&conn, &eff_prov)?
        } else {
            None
        };
        (paths, eff_route, eff_prov, eff_model, prov)
    };

    let uses_router = eff_route_mode == "router" || eff_route_mode == "aggregate";
    let mut checks: Vec<Value> = Vec::with_capacity(4);

    // 1. config
    let primary_res =
        validate_config_syntax_and_writability(paths.primary_config.as_ref(), &paths.config_dir);
    let config_check = match primary_res {
        Ok(detail) => {
            if let Some(sec) = paths.secondary_file.as_ref().filter(|p| p.exists()) {
                match validate_config_syntax_and_writability(Some(sec), &paths.config_dir) {
                    Ok(_) => {
                        json!({ "id": "config", "label": "配置文件检查", "status": "pass", "detail": detail, "fixAction": "" })
                    }
                    Err(e) => {
                        json!({ "id": "config", "label": "配置文件检查", "status": "fail", "detail": e, "fixAction": "" })
                    }
                }
            } else {
                json!({ "id": "config", "label": "配置文件检查", "status": "pass", "detail": detail, "fixAction": "" })
            }
        }
        Err(e) => {
            json!({ "id": "config", "label": "配置文件检查", "status": "fail", "detail": e, "fixAction": "" })
        }
    };
    checks.push(config_check);

    // 2. env
    let env_scan = scan_env_conflicts_in(home_dir, include_process_env);
    let relevant_vars: Vec<String> = env_scan
        .get("conflicts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|c| {
                    c.get("affectedApps")
                        .and_then(Value::as_array)
                        .is_some_and(|apps| apps.iter().any(|a| a.as_str() == Some(id.as_str())))
                })
                .filter_map(|c| c.get("varName").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if !relevant_vars.is_empty() {
        let count = relevant_vars.len();
        let mut unique_vars = Vec::new();
        for v in relevant_vars {
            if !unique_vars.contains(&v) {
                unique_vars.push(v);
            }
        }
        checks.push(json!({
            "id": "env",
            "label": "环境变量冲突",
            "status": "warn",
            "detail": format!("检测到 {count} 处可能覆盖 {} 的环境变量（{}），建议在「状态体检」中注释清理", meta.name, unique_vars.join(", ")),
            "fixAction": "",
        }));
    } else {
        checks.push(json!({
            "id": "env",
            "label": "环境变量冲突",
            "status": "pass",
            "detail": format!("未检测到影响 {} 的外部环境变量冲突", meta.name),
            "fixAction": "",
        }));
    }

    // 3. protocol
    if !meta.capabilities.provider {
        checks.push(json!({
            "id": "protocol",
            "label": "协议兼容性",
            "status": "pass",
            "detail": format!("{} 由客户端自身管理模型接口，无需协议互转", meta.name),
            "fixAction": "",
        }));
    } else if eff_provider_id == "clawpanel-official" {
        if !uses_router {
            checks.push(json!({
                "id": "protocol",
                "label": "协议兼容性",
                "status": "warn",
                "detail": "ClawPanel 官方通道受本机保险库保护，需切换为本地路由模式接入（将自动启用协议互转与纠偏）",
                "fixAction": "switch_to_router",
            }));
        } else {
            checks.push(json!({
                "id": "protocol",
                "label": "协议兼容性",
                "status": "pass",
                "detail": format!("已开启本地路由，ClawPanel 官方通道自动适配 {}", meta.native_protocol),
                "fixAction": "",
            }));
        }
    } else if eff_provider_id.is_empty() {
        checks.push(json!({
            "id": "protocol",
            "label": "协议兼容性",
            "status": "warn",
            "detail": "尚未选择模型渠道，请先选择渠道后再检查协议兼容性",
            "fixAction": "",
        }));
    } else if let Some(ref prov) = resolved_prov {
        if prov.protocol != meta.native_protocol {
            if uses_router {
                checks.push(json!({
                    "id": "protocol",
                    "label": "协议兼容性",
                    "status": "pass",
                    "detail": format!("已启用本地智能路由，将自动完成 {} <-> {} 协议互转与请求纠偏", meta.native_protocol, prov.protocol),
                    "fixAction": "",
                }));
            } else {
                checks.push(json!({
                    "id": "protocol",
                    "label": "协议兼容性",
                    "status": "warn",
                    "detail": format!("协议不匹配：{} 原生使用 {}，所选渠道「{}」为 {}；建议切换至本地路由以自动协议互转与纠偏", meta.name, meta.native_protocol, prov.name, prov.protocol),
                    "fixAction": "switch_to_router",
                }));
            }
        } else {
            checks.push(json!({
                "id": "protocol",
                "label": "协议兼容性",
                "status": "pass",
                "detail": format!("原生协议完全匹配（{}）", meta.native_protocol),
                "fixAction": "",
            }));
        }
    } else {
        checks.push(json!({
            "id": "protocol",
            "label": "协议兼容性",
            "status": "fail",
            "detail": format!("未找到指定的模型渠道: {eff_provider_id}"),
            "fixAction": "",
        }));
    }

    // 4. stream
    if !meta.capabilities.provider {
        checks.push(json!({
            "id": "stream",
            "label": "1-Token 流式测活",
            "status": "pass",
            "detail": "非模型接入类工具，无需执行流式测活",
            "fixAction": "",
        }));
    } else if eff_provider_id.is_empty() {
        checks.push(json!({
            "id": "stream",
            "label": "1-Token 流式测活",
            "status": "warn",
            "detail": "尚未指定渠道，跳过流式连通性测试",
            "fixAction": "",
        }));
    } else if eff_provider_id == "clawpanel-official" {
        match resolve_official_provider(isolated_openclaw_dir).await {
            Ok(off) if !off.base_url.is_empty() && !off.api_key.is_empty() => {
                let m_label = if !eff_model_id.is_empty() {
                    eff_model_id.as_str()
                } else if !off.default_model.is_empty() {
                    off.default_model.as_str()
                } else {
                    "默认模型"
                };
                checks.push(json!({
                    "id": "stream",
                    "label": "1-Token 流式测活",
                    "status": "pass",
                    "detail": format!("ClawPanel 官方通道账号与凭证就绪（目标模型: {m_label}）"),
                    "fixAction": "",
                }));
            }
            _ => {
                checks.push(json!({
                    "id": "stream",
                    "label": "1-Token 流式测活",
                    "status": "warn",
                    "detail": "ClawPanel 官方通道尚未登录或凭证未同步，请先登录官方账号",
                    "fixAction": "",
                }));
            }
        }
    } else if resolved_prov.is_none() {
        checks.push(json!({
            "id": "stream",
            "label": "1-Token 流式测活",
            "status": "fail",
            "detail": format!("未找到渠道 {eff_provider_id}，无法执行流式测活"),
            "fixAction": "",
        }));
    } else {
        let model_arg = if eff_model_id.is_empty() {
            None
        } else {
            Some(eff_model_id.clone())
        };
        match stream_check_provider_in(isolated_openclaw_dir, eff_provider_id.clone(), model_arg)
            .await
        {
            Ok(sc) if sc.get("ok").and_then(Value::as_bool).unwrap_or(false) => {
                let mid = sc.get("modelId").and_then(Value::as_str).unwrap_or("");
                let ttfb = sc.get("ttfbMs").and_then(Value::as_u64).unwrap_or(0);
                checks.push(json!({
                    "id": "stream",
                    "label": "1-Token 流式测活",
                    "status": "pass",
                    "detail": format!("流式响应正常（模型 {mid}，TTFB {ttfb}ms）"),
                    "fixAction": "",
                }));
            }
            Ok(sc) => {
                let err = sc
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("流式检查失败");
                checks.push(json!({
                    "id": "stream",
                    "label": "1-Token 流式测活",
                    "status": "fail",
                    "detail": format!("流式测活失败: {err}"),
                    "fixAction": "",
                }));
            }
            Err(e) => {
                checks.push(json!({
                    "id": "stream",
                    "label": "1-Token 流式测活",
                    "status": "fail",
                    "detail": format!("流式测活异常: {e}"),
                    "fixAction": "",
                }));
            }
        }
    }

    let overall = if checks.iter().any(|c| c["status"] == "fail") {
        "fail"
    } else if checks.iter().any(|c| c["status"] == "warn") {
        "warn"
    } else {
        "pass"
    };

    Ok(json!({
        "ok": true,
        "appId": id,
        "providerId": eff_provider_id,
        "modelId": eff_model_id,
        "overall": overall,
        "checks": checks,
    }))
}

pub async fn app_compat_check(
    app_id: String,
    provider_id: String,
    model_id: String,
    route_mode: String,
) -> Result<Value, String> {
    app_compat_check_in(
        None,
        &default_home_dir(),
        app_id,
        provider_id,
        model_id,
        route_mode,
        true,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::switch::db::{normalize_provider_input, open_db_at, upsert_provider_conn};

    #[test]
    fn codex_toml_edit_matches_shared_golden_fixture() {
        let raw = include_str!("../../../../tests/fixtures/switch/toml-cases.json");
        let fixtures: Value = serde_json::from_str(raw).unwrap();
        let tc = &fixtures["preserveCommentsAndUpdateExisting"];
        let patched = patch_codex_toml(
            tc["source"].as_str().unwrap(),
            "clawpanel",
            "ClawPanel Router",
            "http://127.0.0.1:18799/app/codex/v1",
            "responses",
            "gpt-5-codex",
        )
        .unwrap();
        for expected in tc["mustContain"].as_array().unwrap() {
            let needle = expected.as_str().unwrap();
            assert!(
                patched.contains(needle),
                "toml_edit 输出缺少预期片段 {needle:?}\n实际输出:\n{patched}"
            );
        }
    }

    #[test]
    fn applies_and_restores_claude_code_codex_and_gemini() {
        let home = std::env::temp_dir().join(format!("clawpanel-rs-adp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-1","name":"DeepSeek","presetKey":"deepseek",
                    "protocol":"openai-completions","baseUrl":"https://api.deepseek.com/v1",
                    "apiKey":"sk-ds-99999","models":[{"id":"deepseek-chat"}],"defaultModel":"deepseek-chat"
                }),
                None,
                10,
            )
            .unwrap(),
        )
        .unwrap();

        let cc_dir = home.join(".claude");
        std::fs::create_dir_all(&cc_dir).unwrap();
        let cc_orig = "{\"permissions\":{\"allow\":[\"Read\"]},\"env\":{\"KEEP\":\"yes\"}}\n";
        std::fs::write(cc_dir.join("settings.json"), cc_orig).unwrap();

        let receipt = apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                provider_id: "p-1".into(),
                model_id: "deepseek-chat".into(),
                tier_models: json!({"sonnet": "deepseek-chat"}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let cc_after: Value =
            serde_json::from_str(&std::fs::read_to_string(cc_dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(cc_after["env"]["KEEP"], "yes");
        assert_eq!(
            cc_after["env"]["ANTHROPIC_BASE_URL"],
            "http://127.0.0.1:18799/app/claude-code"
        );
        let snap_id = receipt["snapshots"][0]["id"].as_str().unwrap();
        restore_snapshot(&conn, &openclaw_dir, snap_id).unwrap();
        assert_eq!(
            std::fs::read_to_string(cc_dir.join("settings.json")).unwrap(),
            cc_orig
        );

        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        assert_eq!(apps.len(), 32);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn jsonc_strict_guard_common_config_and_multi_app_adapters_work() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-adp2-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id":"p-anth","name":"Anthropic","presetKey":"anthropic",
                    "protocol":"anthropic-messages","baseUrl":"https://api.anthropic.com",
                    "apiKey":"sk-ant-key-1234","models":[{"id":"claude-sonnet-4-5"}],
                    "defaultModel":"claude-sonnet-4-5",
                    "providerConfig":{"apiKeyField":"ANTHROPIC_API_KEY","disableNonessentialTraffic":true}
                }),
                None,
                10,
            )
            .unwrap(),
        )
        .unwrap();

        // 1. JSONC 合法注释+尾逗号无损解析；恶意损坏 JSON 必须拒绝写入防清零
        let cc_dir = home.join(".claude");
        std::fs::create_dir_all(&cc_dir).unwrap();
        std::fs::write(
            cc_dir.join("settings.json"),
            "// user comment\n{\n  \"permissions\": { \"allow\": [\"Read\",], },\n  /* block */\n  \"env\": { \"ANTHROPIC_AUTH_TOKEN\": \"stale-token\", \"ANTHROPIC_MODEL\": \"stale-model\", \"ANTHROPIC_DEFAULT_OPUS_MODEL\": \"old-opus\", },\n}\n",
        )
        .unwrap();
        save_common_config_in(
            &conn,
            Some("claude-code"),
            Some(json!({ "includeCoAuthoredBy": false, "env": { "COMMON_ENV": "yes" } })),
            None,
            None,
        )
        .unwrap();
        // 先以 router 无默认模型模式验证清除过期 ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_OPUS_MODEL
        apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "router".into(),
                provider_id: String::new(),
                model_id: String::new(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let cc_router: Value =
            serde_json::from_str(&std::fs::read_to_string(cc_dir.join("settings.json")).unwrap())
                .unwrap();
        assert!(cc_router["env"].get("ANTHROPIC_MODEL").is_none());
        assert!(cc_router["env"]
            .get("ANTHROPIC_DEFAULT_OPUS_MODEL")
            .is_none());

        let receipt = apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "direct".into(),
                provider_id: "p-anth".into(),
                model_id: String::new(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        assert_eq!(receipt["ok"], true);
        let cc_after: Value =
            serde_json::from_str(&std::fs::read_to_string(cc_dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(cc_after["includeCoAuthoredBy"], false);
        assert_eq!(cc_after["env"]["COMMON_ENV"], "yes");
        assert_eq!(cc_after["env"]["ANTHROPIC_API_KEY"], "sk-ant-key-1234");
        assert!(cc_after["env"].get("ANTHROPIC_AUTH_TOKEN").is_none());
        assert_eq!(cc_after["env"]["ANTHROPIC_MODEL"], "claude-sonnet-4-5");
        assert!(cc_after["env"]
            .get("ANTHROPIC_DEFAULT_OPUS_MODEL")
            .is_none());
        assert_eq!(
            cc_after["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"],
            "1"
        );
        let onboarding_doc: Value =
            serde_json::from_str(&std::fs::read_to_string(home.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(onboarding_doc["hasCompletedOnboarding"], true);

        // 损坏的 settings.json 必须报显式错误，绝不回落 `{}` 覆盖
        std::fs::write(cc_dir.join("settings.json"), "{ broken json !!!").unwrap();
        assert!(plan_app_apply_in(
            &conn,
            &ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "direct".into(),
                provider_id: "p-anth".into(),
                model_id: "m1".into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .is_err());

        // 2. Aider 保留注释 + 避免 openai/openai/ 双前缀 + 坏 YAML 拒写
        let aider_cfg = home.join(".aider.conf.yml");
        std::fs::write(&aider_cfg, "# keep aider comment\nauto-commits: false\n").unwrap();
        apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "aider".into(),
                route_mode: "direct".into(),
                provider_id: "p-anth".into(),
                model_id: "openai/gpt-4o".into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let aider_text = std::fs::read_to_string(&aider_cfg).unwrap();
        assert!(aider_text.contains("# keep aider comment"));
        assert!(aider_text.contains("model: \"openai/gpt-4o\""));
        assert!(!aider_text.contains("openai/openai/"));

        std::fs::write(&aider_cfg, "key: [unclosed").unwrap();
        assert!(plan_app_apply_in(
            &conn,
            &ApplyIntent {
                app_id: "aider".into(),
                route_mode: "direct".into(),
                provider_id: "p-anth".into(),
                model_id: "gpt-4o".into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .is_err());

        // 3. Hermes 切 Anthropic 时清理过期 OPENAI_BASE_URL；DeepSeek Harness 落盘 switch-provider.json
        let hermes_dir = home.join(".hermes");
        std::fs::create_dir_all(&hermes_dir).unwrap();
        std::fs::write(
            hermes_dir.join(".env"),
            "OPENAI_BASE_URL=https://old.example/v1\nOPENAI_API_KEY=old-k\n",
        )
        .unwrap();
        apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "hermes".into(),
                route_mode: "direct".into(),
                provider_id: "p-anth".into(),
                model_id: "claude-sonnet-4-5".into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let hermes_env = std::fs::read_to_string(hermes_dir.join(".env")).unwrap();
        assert!(!hermes_env.contains("OPENAI_BASE_URL="));
        assert!(hermes_env.contains("ANTHROPIC_API_KEY=sk-ant-key-1234"));

        apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "deepseek-harness".into(),
                route_mode: "router".into(),
                provider_id: "p-anth".into(),
                model_id: "deepseek-chat".into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let dsh_json: Value = serde_json::from_str(
            &std::fs::read_to_string(
                openclaw_dir
                    .join("clawpanel")
                    .join("deepseek-harness")
                    .join("switch-provider.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            dsh_json["baseURL"],
            "http://127.0.0.1:18799/app/deepseek-harness/v1"
        );

        // 4. Gemini CLI 存在 `~/.gemini/.env` 时不应误判 antigravity 已安装
        std::fs::create_dir_all(home.join(".gemini")).unwrap();
        std::fs::write(home.join(".gemini").join(".env"), "GEMINI_API_KEY=test\n").unwrap();
        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        let ag = apps.iter().find(|a| a["id"] == "antigravity").unwrap();
        assert_eq!(ag["installed"], false);
        let dsh = apps.iter().find(|a| a["id"] == "deepseek-harness").unwrap();
        assert_eq!(dsh["liveMode"], "router");

        // 5. 直连模式下选中官方通道必须自动提升为本地路由模式并携带提示警告
        std::fs::write(home.join(".claude").join("settings.json"), "{}\n").unwrap();
        let official_plan = plan_app_apply_in(
            &conn,
            &ApplyIntent {
                app_id: "claude-code".into(),
                route_mode: "direct".into(),
                provider_id: "clawpanel-official".into(),
                model_id: "claude-sonnet-4-5".into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        assert_eq!(official_plan.route_mode, "router");
        assert!(official_plan
            .warnings
            .iter()
            .any(|w| w.contains("本地路由模式")));

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn windows_binary_priority_native_assets_prompts_and_chatgpt_guard() {
        use crate::commands::switch::db::{
            upsert_mcp_server_conn, upsert_prompt_preset_conn, upsert_skill_registry_conn,
            McpServerRecord, PromptPresetRecord, SkillRegistryRecord,
        };

        assert_eq!(
            select_windows_binary(&[
                r"D:\AIData\Dev\npm-global\claude",
                r"D:\AIData\Dev\npm-global\claude.cmd",
                r"C:\Users\keh5\AppData\Local\Microsoft\WinGet\Links\claude.exe",
            ])
            .as_deref(),
            Some(r"C:\Users\keh5\AppData\Local\Microsoft\WinGet\Links\claude.exe")
        );
        assert_eq!(
            select_windows_binary(&[
                r"D:\AIData\Dev\npm-global\codex",
                r"D:\AIData\Dev\npm-global\codex.cmd",
            ])
            .as_deref(),
            Some(r"D:\AIData\Dev\npm-global\codex.cmd")
        );
        assert_eq!(
            select_windows_binary(&[r"D:\AIData\Dev\npm-global\only-sh"]),
            None
        );

        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-status-det-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();

        // 1. Codex config.toml 含子表（http_headers/env）但不含 [desktop]
        let codex_dir = home.join(".codex");
        std::fs::create_dir_all(codex_dir.join("skills").join("skill-a")).unwrap();
        std::fs::create_dir_all(codex_dir.join("skills").join(".hidden")).unwrap();
        std::fs::write(
            codex_dir.join("skills").join("skill-a").join("SKILL.md"),
            "# A\n",
        )
        .unwrap();
        std::fs::write(
            codex_dir.join("skills").join(".hidden").join("SKILL.md"),
            "# Hidden\n",
        )
        .unwrap();
        std::fs::write(
            codex_dir.join("config.toml"),
            r#"
model = "gpt-5-codex"

[mcp_servers.stitch]
url = "https://stitch.googleapis.com/mcp"

[mcp_servers.stitch.http_headers]
X-Key = "secret"

[mcp_servers.node_repl]
command = "node_repl.exe"

[mcp_servers.node_repl.env]
NODE_ENV = "prod"
"#,
        )
        .unwrap();

        // 2. Claude Code model 字段回退与管理态 Prompt 名称
        let claude_dir = home.join(".claude");
        std::fs::create_dir_all(&claude_dir).unwrap();
        std::fs::write(
            claude_dir.join("settings.json"),
            r#"{"model":"claude-opus-4-1","env":{"ANTHROPIC_SMALL_FAST_MODEL":"claude-haiku"}}"#,
        )
        .unwrap();
        upsert_prompt_preset_conn(
            &conn,
            &PromptPresetRecord {
                id: "p-active".into(),
                name: "工程准则".into(),
                description: String::new(),
                content: "# Rules\n".into(),
                target_apps: vec!["claude-code".into()],
                active_apps: vec!["claude-code".into()],
                updated_at: String::new(),
            },
        )
        .unwrap();

        // 3. Antigravity 插件 MCP 目录 + extraSkillsDirs + config/AGENTS.md
        let ag_mcp = home.join(".gemini").join("antigravity").join("mcp");
        std::fs::create_dir_all(ag_mcp.join("context7_context7")).unwrap();
        std::fs::create_dir_all(ag_mcp.join("Stitch")).unwrap();
        std::fs::write(ag_mcp.join("instructions.md"), "not a dir").unwrap();
        std::fs::create_dir_all(
            home.join(".gemini")
                .join("config")
                .join("skills")
                .join("s2"),
        )
        .unwrap();
        std::fs::write(
            home.join(".gemini")
                .join("config")
                .join("skills")
                .join("s2")
                .join("SKILL.md"),
            "# S2\n",
        )
        .unwrap();
        std::fs::write(
            home.join(".gemini").join("config").join("AGENTS.md"),
            "# Antigravity Global Agents\n",
        )
        .unwrap();
        std::fs::write(
            home.join(".gemini").join("config").join("mcp_config.json"),
            r#"{"mcpServers":{"stitch":{"url":"https://stitch.example"}}}"#,
        )
        .unwrap();

        // 4. Hermes 分类子目录 Skill + DB 托管并集去重
        std::fs::create_dir_all(
            home.join(".hermes")
                .join("skills")
                .join("testing")
                .join("playwright"),
        )
        .unwrap();
        std::fs::write(
            home.join(".hermes")
                .join("skills")
                .join("testing")
                .join("playwright")
                .join("SKILL.md"),
            "# PW\n",
        )
        .unwrap();
        upsert_mcp_server_conn(
            &conn,
            &McpServerRecord {
                id: "stitch".into(),
                name: "stitch".into(),
                enabled_apps: vec!["codex".into()],
                ..Default::default()
            },
        )
        .unwrap();
        upsert_mcp_server_conn(
            &conn,
            &McpServerRecord {
                id: "extra-db-mcp".into(),
                name: "extra".into(),
                enabled_apps: vec!["codex".into()],
                ..Default::default()
            },
        )
        .unwrap();
        upsert_skill_registry_conn(
            &conn,
            &SkillRegistryRecord {
                id: "sk-skill-a".into(),
                slug: "skill-a".into(),
                name: "Skill A".into(),
                enabled_apps: vec!["codex".into()],
                ..Default::default()
            },
        )
        .unwrap();

        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        let codex = apps.iter().find(|a| a["id"] == "codex").unwrap();
        assert_eq!(codex["nativeMcpCount"], 2);
        assert_eq!(codex["mcpEnabledCount"], 2);
        assert_eq!(codex["mcpTotalCount"], 3);
        assert_eq!(codex["nativeSkillsCount"], 1);
        assert_eq!(codex["skillsEnabledCount"], 1);
        assert_eq!(codex["skillsTotalCount"], 1);
        assert_eq!(codex["promptExists"], false);

        let chatgpt = apps.iter().find(|a| a["id"] == "chatgpt").unwrap();
        assert_eq!(chatgpt["installed"], false);
        assert_eq!(chatgpt["configExists"], false);

        let claude = apps.iter().find(|a| a["id"] == "claude-code").unwrap();
        assert_eq!(claude["detectedModel"], "claude-opus-4-1");
        assert_eq!(claude["activePromptName"], "工程准则");
        assert_eq!(claude["promptExists"], false);

        let ag = apps.iter().find(|a| a["id"] == "antigravity").unwrap();
        assert_eq!(ag["nativeMcpCount"], 2);
        assert_eq!(ag["nativeSkillsCount"], 1);
        assert_eq!(ag["promptExists"], true);

        let hermes = apps.iter().find(|a| a["id"] == "hermes").unwrap();
        assert_eq!(hermes["nativeSkillsCount"], 1);

        // 写入 [desktop] 节后，ChatGPT Desktop 应识别为已安装
        std::fs::write(
            codex_dir.join("config.toml"),
            "[desktop]\nappearanceTheme = \"dark\"\n",
        )
        .unwrap();
        let apps_with_desktop = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        let chatgpt_on = apps_with_desktop
            .iter()
            .find(|a| a["id"] == "chatgpt")
            .unwrap();
        assert_eq!(chatgpt_on["installed"], true);
        assert_eq!(chatgpt_on["configExists"], true);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn xintian_claw_updater_and_compat_check_work() {
        use axum::{
            routing::{get, post},
            Router,
        };
        use std::net::Ipv4Addr;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new()
            .route(
                "/@anthropic-ai/claude-code/latest",
                get(|| async { axum::Json(json!({ "version": "2.1.358" })) }),
            )
            .route(
                "/download",
                get(|| async {
                    "<svg d=\"M1.34.03 L225.563.363\"></svg><span>v1.2.103</span>"
                }),
            )
            .route(
                "/v1/chat/completions",
                post(|| async {
                    axum::response::Response::builder()
                        .status(200)
                        .header("content-type", "text/event-stream")
                        .body(axum::body::Body::from(
                            "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n",
                        ))
                        .unwrap()
                }),
            );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-xt-compat-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let xt_dir = home.join(".xintian-claw").join("runtime");
        std::fs::create_dir_all(&xt_dir).unwrap();
        std::fs::write(
            home.join(".xintian-claw").join(".claw-edition.json"),
            "{\"edition\":\"consumer\"}\n",
        )
        .unwrap();
        std::fs::write(
            home.join(".xintian-claw").join("remote_prompts_cache.json"),
            "{\"app_version\":\"1.2.103\"}\n",
        )
        .unwrap();
        std::fs::write(
            xt_dir.join("debug-server.json"),
            "{\"port\":50974,\"pid\":999}\n",
        )
        .unwrap();

        let conn = open_db_at(&openclaw_dir).unwrap();
        upsert_provider_conn(
            &conn,
            &normalize_provider_input(
                &json!({
                    "id": "p-oa",
                    "name": "OpenAI Mock",
                    "protocol": "openai-completions",
                    "baseUrl": format!("http://127.0.0.1:{port}/v1"),
                    "apiKey": "sk-mock",
                    "models": ["gpt-4o"],
                    "defaultModel": "gpt-4o",
                }),
                None,
                10,
            )
            .unwrap(),
        )
        .unwrap();

        let apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        assert_eq!(apps[0]["id"], "xintian-claw");
        let xt = apps.iter().find(|a| a["id"] == "xintian-claw").unwrap();
        assert_eq!(xt["installed"], true);
        assert_eq!(xt["running"], true);
        assert_eq!(xt["version"], "1.2.103");
        assert_eq!(xt["downloadUrl"], "https://xtclaw.xtnet.cc/download");

        // 严格安装态：空目录 ~/.copilot / ~/.zcode / ~/.qoder / ~/.pi 与空壳 package.json 均不得误判为已安装
        std::fs::create_dir_all(home.join(".copilot")).unwrap();
        std::fs::write(
            home.join(".copilot").join("mcp-config.json"),
            "{\"mcpServers\":{}}\n",
        )
        .unwrap();
        std::fs::create_dir_all(home.join(".zcode")).unwrap();
        std::fs::create_dir_all(home.join(".qoder")).unwrap();
        std::fs::create_dir_all(home.join(".pi").join("agent")).unwrap();
        let dsh_root = openclaw_dir.join("clawpanel").join("deepseek-harness");
        std::fs::create_dir_all(&dsh_root).unwrap();
        std::fs::write(dsh_root.join("package.json"), "{}\n").unwrap();
        let strict_apps = detect_all_apps_in(&conn, &home, &openclaw_dir, false).unwrap();
        for id in [
            "copilot-cli",
            "zcode",
            "qoder-cli",
            "pi",
            "deepseek-harness",
        ] {
            assert_eq!(
                strict_apps.iter().find(|a| a["id"] == id).unwrap()["installed"],
                false,
                "{id} 不应误报 installed=true"
            );
        }
        drop(conn);

        assert_eq!(extract_semver("xtcli 1.2.80", false), "1.2.80");
        assert!(compare_semver("1.2.80", "1.2.103").is_lt());

        let base = format!("http://127.0.0.1:{port}");
        let xt_upd = check_app_update_in(
            Some(&openclaw_dir),
            &home,
            "xintian-claw".into(),
            Some("xtcli 1.2.80".into()),
            Some(format!("{base}/download")),
        )
        .await
        .unwrap();
        assert_eq!(xt_upd["latestVersion"], "1.2.103");
        assert_eq!(xt_upd["hasUpdate"], true);
        assert_eq!(xt_upd["canAutoUpgrade"], false);

        let cc_upd = check_app_update_in(
            Some(&openclaw_dir),
            &home,
            "claude-code".into(),
            Some("2.1.178".into()),
            Some(base.clone()),
        )
        .await
        .unwrap();
        assert_eq!(cc_upd["latestVersion"], "2.1.358");
        assert_eq!(cc_upd["hasUpdate"], true);
        assert_eq!(cc_upd["canAutoUpgrade"], true);

        let cc_dir = home.join(".claude");
        std::fs::create_dir_all(&cc_dir).unwrap();
        std::fs::write(cc_dir.join("settings.json"), "{\"env\":{}}\n").unwrap();
        let compat = app_compat_check_in(
            Some(&openclaw_dir),
            &home,
            "claude-code".into(),
            "p-oa".into(),
            "gpt-4o".into(),
            String::new(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(compat["overall"], "warn");
        let checks = compat["checks"].as_array().unwrap();
        let proto = checks.iter().find(|c| c["id"] == "protocol").unwrap();
        assert_eq!(proto["status"], "warn");
        assert_eq!(proto["fixAction"], "switch_to_router");
        assert_eq!(
            checks.iter().find(|c| c["id"] == "stream").unwrap()["status"],
            "pass"
        );

        #[cfg(windows)]
        {
            let stub_cmd = home.join("qoder-stub.cmd");
            std::fs::write(
                &stub_cmd,
                "@echo off\r\necho Qoder CLI is not installed\r\nexit /b 127\r\n",
            )
            .unwrap();
            assert!(is_broken_cli_stub("qoder-cli", &stub_cmd.to_string_lossy()));

            let ok_cmd = home.join("qoder-ok.cmd");
            std::fs::write(&ok_cmd, "@echo off\r\necho 1.5.0\r\nexit /b 0\r\n").unwrap();
            assert!(!is_broken_cli_stub("qoder-cli", &ok_cmd.to_string_lossy()));

            let xt_cmd = home.join("xtcli-mock.cmd");
            let xt_cfg = home.join("xt-cfg");
            std::fs::create_dir_all(&xt_cfg).unwrap();
            std::fs::write(
                xt_cfg.join("remote_prompts_cache.json"),
                "{\"app_version\":\"1.2.101\"}\n",
            )
            .unwrap();
            std::fs::write(
                &xt_cmd,
                "@echo off\r\nif \"%1\"==\"health\" (echo {\"ok\":true,\"client_version\":\"1.2.103\"}& exit /b 0)\r\nif \"%1\"==\"version\" (echo {\"client_version\":\"1.2.102\"}& exit /b 0)\r\necho xtcli 1.2.80\r\nexit /b 0\r\n",
            )
            .unwrap();
            let xt_paths = ResolvedAppPaths {
                config_dir: xt_cfg,
                ..Default::default()
            };
            assert_eq!(
                resolve_xintian_client_state(&xt_paths, Some(&xt_cmd.to_string_lossy()), true),
                (true, "1.2.103".to_string())
            );
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn zero_dataloss_toml_inline_upgrade_yaml_jsonc_and_model_bleed_guards() {
        use crate::commands::switch::db::{
            normalize_provider_input, open_db_at, upsert_provider_conn,
        };

        // 1. Codex/Kimi InlineTable 自动升级、CRLF 保留与 commonDoc.global 合并
        let codex_inline = "model = \"old-model\"\r\nmodel_providers = { openai = { name = \"OpenAI\", base_url = \"https://api.openai.com/v1\" }, clawpanel = { name = \"Old\", extra = \"keep\" } }\r\n";
        let codex_after = patch_codex_toml(
            codex_inline,
            "clawpanel",
            "ClawPanel Router",
            "http://127.0.0.1:18799/app/codex/v1",
            "responses",
            "",
        )
        .unwrap();
        assert!(codex_after.contains("\r\n"));
        assert!(!codex_after.contains("model = \"old-model\""));
        let parsed_codex: toml_edit::DocumentMut = codex_after.parse().unwrap();
        assert!(parsed_codex["model_providers"].is_table());
        assert_eq!(
            parsed_codex["model_providers"]["clawpanel"]["extra"].as_str(),
            Some("keep")
        );
        assert_eq!(
            parsed_codex["model_providers"]["openai"]["base_url"].as_str(),
            Some("https://api.openai.com/v1")
        );

        let common_applied = apply_common_toml_snippets(
            "existing = 1\r\n",
            &json!({ "global": { "approval_policy": "never" }, "apps": { "codex": "sandbox_mode = \"workspace-write\"\n" } }),
            "codex",
        )
        .unwrap();
        assert!(common_applied.contains("approval_policy = \"never\""));
        assert!(common_applied.contains("sandbox_mode = \"workspace-write\""));

        // 2. patch_yaml_section: 标量行展开、双空格注释、严格直接子缩进、删键
        let yaml_src = "model: \"gpt-4o\"\nother: 1\n";
        let yaml_expanded = patch_hermes_model_yaml(yaml_src, "custom", "");
        assert!(!yaml_expanded.contains("gpt-4o"));
        assert!(yaml_expanded.contains("model:\n  provider: \"custom\""));

        let yaml_nested = "model:  # keep\n  provider: \"openai\"\n  default: \"old\"\n  nested:\n    default: \"keep-nested\"\n";
        let yaml_patched = patch_hermes_model_yaml(yaml_nested, "anthropic", "");
        assert!(yaml_patched.contains("default: \"keep-nested\""));
        assert!(!yaml_patched.contains("  default: \"old\""));

        // 3. JSONC 保留注释局部修补（Grok Build / Devin / VS Code / Gemini / OpenCode）
        let jsonc_src = "{\n  // 保留顶层注释\n  \"theme\": \"dark\", // 保留行尾注释\n  \"nested\": {\n    /* 保留块注释 */\n    \"keep\": 1,\n    \"target\": \"old\"\n  }\n}\n";
        let jsonc_out = patch_jsonc_text(
            jsonc_src,
            &json!({ "nested": { "target": "new" }, "added": true }),
            "vscode",
        )
        .unwrap();
        assert!(jsonc_out.contains("// 保留顶层注释"));
        assert!(jsonc_out.contains("// 保留行尾注释"));
        assert!(jsonc_out.contains("/* 保留块注释 */"));
        let parsed_jsonc = parse_jsonc_object(&jsonc_out, "vscode").unwrap();
        assert_eq!(parsed_jsonc["nested"]["target"], "new");
        assert_eq!(parsed_jsonc["nested"]["keep"], 1);
        assert_eq!(parsed_jsonc["added"], true);

        // 4. WSL 双斜杠路径 & 空模型清除 & OpenClaw/OpenCode 指针清理 & apply_app_plan_in 防反向污染
        assert!(is_wsl_unc_path(
            "//wsl.localhost/Ubuntu/home/u/.codex/config.toml"
        ));
        assert!(is_wsl_unc_path("//wsl$/Debian/home/u/.codex/config.toml"));

        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-zeroloss-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        let p_with_models = normalize_provider_input(
            &json!({
                "id": "p-with-models",
                "name": "WithModels",
                "presetKey": "withmodels",
                "protocol": "openai-completions",
                "baseUrl": "https://api.withmodels.example/v1",
                "apiKey": "sk-wm-1",
                "models": [{"id": "wm-model-1"}],
                "defaultModel": ""
            }),
            None,
            100,
        )
        .unwrap();
        upsert_provider_conn(&conn, &p_with_models).unwrap();

        let p_nomodel = normalize_provider_input(
            &json!({
                "id": "p-nomodel",
                "name": "NoModel",
                "presetKey": "nomodel",
                "protocol": "openai-completions",
                "baseUrl": "https://api.nomodel.example/v1",
                "apiKey": "sk-nm-1",
                "models": [],
                "defaultModel": ""
            }),
            None,
            110,
        )
        .unwrap();
        upsert_provider_conn(&conn, &p_nomodel).unwrap();

        // 先切到 p-with-models（验证从 models[0].id 自动解析）
        apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "openclaw".into(),
                route_mode: "direct".into(),
                provider_id: "p-with-models".into(),
                model_id: String::new(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let oc1: Value = serde_json::from_str(
            &std::fs::read_to_string(openclaw_dir.join("openclaw.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            oc1["agents"]["defaults"]["model"]["primary"],
            "withmodels/wm-model-1"
        );

        // 再切到无模型线路 p-nomodel：不得保留旧指针，也不得将旧 modelId 写回 switch.db
        let res2 = apply_app_plan_in(
            &conn,
            &ApplyIntent {
                app_id: "openclaw".into(),
                route_mode: "direct".into(),
                provider_id: "p-nomodel".into(),
                model_id: String::new(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            &home,
            &openclaw_dir,
            Some(18799),
        )
        .unwrap();
        assert!(res2["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap_or("").contains("清除旧模型指针")));
        let oc2: Value = serde_json::from_str(
            &std::fs::read_to_string(openclaw_dir.join("openclaw.json")).unwrap(),
        )
        .unwrap();
        assert!(oc2.pointer("/agents/defaults/model/primary").is_none());
        assert_eq!(
            get_app_binding_conn(&conn, "openclaw")
                .unwrap()
                .unwrap()
                .active_model_id,
            ""
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    // 生成 OpenClaw 应用计划并解析目标 openclaw.json 的预期内容，供官方通道相关用例复用。
    fn openclaw_plan_after(
        conn: &Connection,
        home: &Path,
        openclaw_dir: &Path,
        route_mode: &str,
        provider_id: &str,
        model_id: &str,
    ) -> (ApplyPlan, Value) {
        let plan = plan_app_apply_in(
            conn,
            &ApplyIntent {
                app_id: "openclaw".into(),
                route_mode: route_mode.into(),
                provider_id: provider_id.into(),
                model_id: model_id.into(),
                tier_models: json!({}),
                failover_chain: None,
                failover_enabled: None,
                official_fallback: None,
            },
            home,
            openclaw_dir,
            Some(18799),
        )
        .unwrap();
        let file = plan
            .files
            .iter()
            .find(|file| {
                Path::new(&file.path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    == Some("openclaw.json")
            })
            .expect("OpenClaw 计划必须包含 openclaw.json");
        let after = serde_json::from_str::<Value>(&file.after).unwrap();
        (plan, after)
    }

    fn expected_official_compat() -> Value {
        json!({
            "supportsStore": false,
            "supportsDeveloperRole": false,
            "supportsReasoningEffort": false,
            "supportsPromptCacheKey": false,
            "maxTokensField": "max_tokens",
        })
    }

    #[test]
    fn openclaw_official_target_enriches_router_models_with_compat() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-oc-official-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        std::fs::write(
            openclaw_dir.join("openclaw.json"),
            serde_json::to_string_pretty(&json!({
                "models": {"providers": {"clawpanel-official": {
                    "baseUrl": "http://127.0.0.1:18789/engine/placeholder/v1",
                    "api": "openai-completions",
                    "apiKey": "clawpanel-local",
                    "models": [
                        {"id": "official/deepseek-flash", "name": "DeepSeek Flash", "reasoning": false, "input": ["text"], "contextWindow": 128000, "maxTokens": 4096},
                        {"id": "official/oversized", "name": "Oversized", "contextWindow": 64000, "maxTokens": 16384},
                        {"id": "official/no-meta", "name": "NoMeta"}
                    ]
                }}}
            }))
            .unwrap(),
        )
        .unwrap();

        // 官方通道接入路由：复用 clawpanel-official 的上下文窗口与输出上限
        let (plan, after) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/deepseek-flash",
        );
        assert_eq!(plan.route_mode, "router");
        let router = &after["models"]["providers"]["clawpanel-router"];
        assert_eq!(router["baseUrl"], "http://127.0.0.1:18799/app/openclaw/v1");
        assert_eq!(router["api"], "openai-completions");
        let models = router["models"].as_array().unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["id"], "official/deepseek-flash");
        assert_eq!(models[0]["name"], "official/deepseek-flash");
        assert_eq!(models[0]["contextWindow"], 128000);
        assert_eq!(models[0]["maxTokens"], 4096);
        assert_eq!(models[0]["reasoning"], false);
        assert_eq!(models[0]["input"], json!(["text"]));
        assert_eq!(models[0]["compat"], expected_official_compat());
        assert_eq!(models[0]["compat"].as_object().unwrap().len(), 5);
        assert_eq!(
            after["agents"]["defaults"]["model"]["primary"],
            "clawpanel-router/official/deepseek-flash"
        );
        // 既有官方通道条目保持不变
        assert_eq!(
            after.pointer("/models/providers/clawpanel-official/models/0/contextWindow"),
            Some(&json!(128000))
        );

        // 官方 maxTokens 超过 8192 时强制封顶
        let (_, capped) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/oversized",
        );
        let capped_model = &capped["models"]["providers"]["clawpanel-router"]["models"][0];
        assert_eq!(capped_model["contextWindow"], 64000);
        assert_eq!(capped_model["maxTokens"], 8192);
        assert_eq!(capped_model["compat"], expected_official_compat());

        // 官方条目缺少元数据时回落默认值 200000 / 2048
        let (_, defaulted) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/no-meta",
        );
        let defaulted_model = &defaulted["models"]["providers"]["clawpanel-router"]["models"][0];
        assert_eq!(defaulted_model["contextWindow"], 200000);
        assert_eq!(defaulted_model["maxTokens"], 2048);
        assert_eq!(defaulted_model["reasoning"], false);
        assert_eq!(defaulted_model["input"], json!(["text"]));
        assert_eq!(defaulted_model["compat"], expected_official_compat());

        // 直连模式选中官方通道会自动升级为 router，同样写入默认 maxTokens 2048 与 compat
        let (direct_plan, direct_after) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "direct",
            "clawpanel-official",
            "official/unknown-model",
        );
        assert_eq!(direct_plan.route_mode, "router");
        let direct_model = &direct_after["models"]["providers"]["clawpanel-router"]["models"][0];
        assert_eq!(direct_model["id"], "official/unknown-model");
        assert_eq!(direct_model["contextWindow"], 200000);
        assert_eq!(direct_model["maxTokens"], 2048);
        assert_eq!(direct_model["compat"], expected_official_compat());

        // 未选渠道但模型带 official/ 前缀时同样识别为官方目标
        let (_, prefix_after) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "",
            "official/prefix-only",
        );
        let prefix_model = &prefix_after["models"]["providers"]["clawpanel-router"]["models"][0];
        assert_eq!(prefix_model["contextWindow"], 200000);
        assert_eq!(prefix_model["maxTokens"], 2048);
        assert_eq!(prefix_model["compat"], expected_official_compat());

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn openclaw_apply_preserves_existing_defaults_models_and_syncs_allowlist() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-oc-models-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();
        let initial = json!({
            "agents": {
                "defaults": {
                    "models": {
                        "qtcool/gpt-5.5": {},
                        "vendor/custom": {"alias": "keep-me"}
                    },
                    "modelPolicy": {"allow": ["qtcool/gpt-5.5"]}
                }
            }
        });
        std::fs::write(
            openclaw_dir.join("openclaw.json"),
            serde_json::to_string_pretty(&initial).unwrap(),
        )
        .unwrap();

        let primary = "clawpanel-router/official/deepseek-flash";
        let (_, after) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/deepseek-flash",
        );
        assert_eq!(after["agents"]["defaults"]["model"]["primary"], primary);
        let models = after["agents"]["defaults"]["models"].as_object().unwrap();
        assert_eq!(models.len(), 3);
        assert_eq!(models.get("qtcool/gpt-5.5"), Some(&json!({})));
        assert_eq!(
            models.get("vendor/custom"),
            Some(&json!({"alias": "keep-me"}))
        );
        assert_eq!(models.get(primary), Some(&json!({})));
        let allow = after["agents"]["defaults"]["modelPolicy"]["allow"]
            .as_array()
            .unwrap();
        assert_eq!(allow, &vec![json!("qtcool/gpt-5.5"), json!(primary)]);

        // 幂等：将结果写回后再次应用，不重复追加主模型或 allow 条目
        std::fs::write(
            openclaw_dir.join("openclaw.json"),
            serde_json::to_string_pretty(&after).unwrap(),
        )
        .unwrap();
        let (_, again) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/deepseek-flash",
        );
        let models_again = again["agents"]["defaults"]["models"].as_object().unwrap();
        assert_eq!(models_again.len(), 3);
        assert_eq!(models_again.get("qtcool/gpt-5.5"), Some(&json!({})));
        assert_eq!(models_again.get(primary), Some(&json!({})));
        let allow_again = again["agents"]["defaults"]["modelPolicy"]["allow"]
            .as_array()
            .unwrap();
        assert_eq!(allow_again, &vec![json!("qtcool/gpt-5.5"), json!(primary)]);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn openclaw_apply_never_creates_defaults_models_when_absent_or_empty() {
        let home = std::env::temp_dir().join(format!(
            "clawpanel-rs-oc-allowany-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1)
        ));
        let _ = std::fs::remove_dir_all(&home);
        let openclaw_dir = home.join(".openclaw");
        std::fs::create_dir_all(&openclaw_dir).unwrap();
        let conn = open_db_at(&openclaw_dir).unwrap();

        // 缺失 agents.defaults.models：不得创建，保留 OpenClaw 2026.8.1 默认放行任意模型的行为
        std::fs::write(
            openclaw_dir.join("openclaw.json"),
            "{\"agents\":{\"defaults\":{\"model\":{\"primary\":\"old/old\"}}}}\n",
        )
        .unwrap();
        let (_, after) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/deepseek-flash",
        );
        assert_eq!(
            after["agents"]["defaults"]["model"]["primary"],
            "clawpanel-router/official/deepseek-flash"
        );
        assert!(
            after.pointer("/agents/defaults/models").is_none(),
            "不得凭空创建 agents.defaults.models"
        );
        assert!(
            after.pointer("/agents/defaults/modelPolicy").is_none(),
            "不得凭空创建 modelPolicy"
        );

        // 空白名单已存在时也不登记主模型，且保持为空对象
        std::fs::write(
            openclaw_dir.join("openclaw.json"),
            "{\"agents\":{\"defaults\":{\"models\":{}}}}\n",
        )
        .unwrap();
        let (_, empty) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/deepseek-flash",
        );
        assert_eq!(
            empty["agents"]["defaults"]["model"]["primary"],
            "clawpanel-router/official/deepseek-flash"
        );
        let empty_models = empty
            .pointer("/agents/defaults/models")
            .and_then(Value::as_object)
            .unwrap();
        assert!(empty_models.is_empty(), "空 models 不得被插入主模型");
        assert!(empty.pointer("/agents/defaults/modelPolicy").is_none());

        // 连 agents 都不存在时同样不创建 models
        std::fs::write(openclaw_dir.join("openclaw.json"), "{}\n").unwrap();
        let (_, bare) = openclaw_plan_after(
            &conn,
            &home,
            &openclaw_dir,
            "router",
            "clawpanel-official",
            "official/deepseek-flash",
        );
        assert_eq!(
            bare["agents"]["defaults"]["model"]["primary"],
            "clawpanel-router/official/deepseek-flash"
        );
        assert!(bare.pointer("/agents/defaults/models").is_none());
        assert!(bare.pointer("/agents/defaults/modelPolicy").is_none());

        let _ = std::fs::remove_dir_all(&home);
    }
}
