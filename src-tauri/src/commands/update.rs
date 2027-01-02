use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read as _, Write as _};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

/// 前端热更新目录 (~/.openclaw/clawpanel/web-update/)
pub fn update_dir() -> PathBuf {
    super::openclaw_dir().join("clawpanel").join("web-update")
}

/// 官网提供的桌面前端热更新清单。
const LATEST_JSON_URL: &str = "https://claw.qt.cool/update/latest.json";

/// 检查前端是否有新版本可用
#[tauri::command]
pub async fn check_frontend_update() -> Result<Value, String> {
    // 仅显式隔离 debug 场景跳过外部自动更新，避免本地 E2E 出网或安装新版。
    if super::platform::isolated_debug_enabled() {
        return Ok(
            serde_json::json!({"currentVersion":env!("CARGO_PKG_VERSION"),"latestVersion":env!("CARGO_PKG_VERSION"),"hasUpdate":false,"compatible":true,"updateReady":false,"manifest":{}}),
        );
    }
    let client = super::build_http_client(std::time::Duration::from_secs(10), Some("ClawPanel"))
        .map_err(|e| format!("HTTP 客户端错误: {e}"))?;

    let url = format!(
        "{}?_t={}",
        LATEST_JSON_URL,
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    );

    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("请求失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("服务器返回 {}", resp.status()));
    }

    let mut manifest: Value = resp.json().await.map_err(|e| format!("解析失败: {e}"))?;
    normalize_manifest_url(&mut manifest);

    let latest = manifest
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    // 优先读取已热更新的版本，避免 macOS/Linux 用户安装旧包后永远提示有更新
    let frontend_current = {
        let version_file = update_dir().join(".version");
        update_dir()
            .join("index.html")
            .is_file()
            .then(|| fs::read_to_string(version_file).ok())
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
    };

    // 检查最低兼容的 app 版本（前端可能依赖较新的 Rust 后端命令）
    let min_app = manifest
        .get("minAppVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0");

    let app_version = env!("CARGO_PKG_VERSION");
    let compatible = version_ge(app_version, min_app);
    let remote_newer = !latest.is_empty() && compatible && version_gt(&latest, &frontend_current);
    let update_ready = compatible
        && frontend_current == latest
        && version_gt(&latest, app_version)
        && update_dir().join("index.html").is_file();
    let has_update = remote_newer;

    Ok(serde_json::json!({
        "currentVersion": frontend_current,
        "latestVersion": latest,
        "hasUpdate": has_update,
        "compatible": compatible,
        "updateReady": update_ready,
        "manifest": manifest
    }))
}

/// 下载并解压前端更新包
#[tauri::command]
pub async fn download_frontend_update(
    url: String,
    expected_hash: String,
    version: String,
) -> Result<Value, String> {
    if super::platform::isolated_debug_enabled() {
        return Err("隔离联调不下载或应用外部更新".into());
    }
    let client = super::build_http_client(std::time::Duration::from_secs(120), Some("ClawPanel"))
        .map_err(|e| format!("HTTP 客户端错误: {e}"))?;

    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("下载失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("下载失败: HTTP {}", resp.status()));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取数据失败: {e}"))?;

    // 校验 SHA-256
    if !expected_hash.is_empty() {
        let mut hasher = Sha256::new();
        hasher.update(&bytes);
        let hash = format!("{:x}", hasher.finalize());
        let expected = expected_hash
            .strip_prefix("sha256:")
            .unwrap_or(&expected_hash);
        if hash != expected {
            return Err(format!("哈希校验失败: 期望 {}，实际 {}", expected, hash));
        }
    }

    let dir = update_dir();
    let files = install_frontend_archive(&dir, &bytes, &version)?;
    Ok(serde_json::json!({"success": true, "files": files, "path": dir.to_string_lossy()}))
}

fn lock_updates(dir: &Path) -> Result<fs::File, String> {
    let parent = dir.parent().ok_or("热更新目录无效")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.with_file_name("web-update.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock()
        .map_err(|e| format!("锁定热更新目录失败: {e}"))?;
    Ok(lock)
}

fn remove_dir_if_present(dir: &Path) -> std::io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

// 目录替换中断时，优先恢复上一次已验证的资源。
fn recover_previous(dir: &Path) -> Result<(), String> {
    let previous = dir.with_file_name("web-update.previous");
    if previous.is_dir() {
        if dir.join("index.html").is_file() {
            remove_dir_if_present(&previous).map_err(|e| e.to_string())?;
        } else {
            remove_dir_if_present(dir).map_err(|e| e.to_string())?;
            fs::rename(previous, dir).map_err(|e| format!("恢复热更新目录失败: {e}"))?;
        }
    }
    Ok(())
}

pub(crate) fn recover_frontend_update(dir: &Path) -> Result<(), String> {
    if dir.with_file_name("web-update.previous").is_dir() {
        let _lock = lock_updates(dir)?;
        recover_previous(dir)?;
    }
    Ok(())
}

fn install_frontend_archive(dir: &Path, bytes: &[u8], version: &str) -> Result<usize, String> {
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("解压失败: {e}"))?;
    let index = archive
        .by_name("index.html")
        .map_err(|_| "桌面前端包缺少根目录 index.html")?;
    if !index.is_file() || index.size() == 0 {
        return Err("桌面入口为空".into());
    }
    drop(index);

    let _lock = lock_updates(dir)?;
    recover_previous(dir)?;
    let next = dir.with_file_name("web-update.next");
    let previous = dir.with_file_name("web-update.previous");
    remove_dir_if_present(&next).map_err(|e| e.to_string())?;
    fs::create_dir(&next).map_err(|e| e.to_string())?;
    let staged = (|| -> Result<(), String> {
        for i in 0..archive.len() {
            let mut file = archive.by_index(i).map_err(|e| e.to_string())?;
            let name = file.enclosed_name().ok_or("桌面包内路径无效")?;
            if name
                .components()
                .any(|p| matches!(p, std::path::Component::ParentDir))
                || file.is_symlink()
            {
                return Err("桌面包包含无效路径".into());
            }
            let target = next.join(name);
            if file.is_dir() {
                fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            } else {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut dest = fs::File::create_new(&target).map_err(|e| e.to_string())?;
                std::io::copy(&mut file, &mut dest).map_err(|e| e.to_string())?;
            }
        }
        if !version.is_empty() {
            fs::write(next.join(".version"), version).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(e) = staged {
        let _ = remove_dir_if_present(&next);
        return Err(e);
    }
    if dir.exists() {
        fs::rename(dir, &previous).map_err(|e| format!("备份热更新目录失败: {e}"))?;
    }
    if let Err(e) = fs::rename(&next, dir) {
        recover_previous(dir)?;
        return Err(format!("切换热更新目录失败: {e}"));
    }
    // 当前资源已切换成功，旧目录占用时在下次启动重试清理。
    let _ = remove_dir_if_present(&previous);
    Ok(archive.len())
}

/// 回退前端更新（删除热更新目录，下次启动使用内嵌资源）
#[tauri::command]
pub fn rollback_frontend_update() -> Result<Value, String> {
    let dir = update_dir();
    let _lock = lock_updates(&dir)?;
    for item in [
        dir.with_file_name("web-update.previous"),
        dir.with_file_name("web-update.next"),
        dir,
    ] {
        remove_dir_if_present(&item).map_err(|e| format!("回退失败: {e}"))?;
    }
    Ok(serde_json::json!({ "success": true }))
}

/// 获取当前热更新状态
#[tauri::command]
pub fn get_update_status() -> Result<Value, String> {
    let dir = update_dir();
    let ready = dir.join("index.html").exists();

    // 尝试读取已下载更新的版本信息
    let update_version = if ready {
        dir.join(".version")
            .exists()
            .then(|| fs::read_to_string(dir.join(".version")).ok())
            .flatten()
            .unwrap_or_default()
    } else {
        String::new()
    };

    Ok(serde_json::json!({
        "currentVersion": env!("CARGO_PKG_VERSION"),
        "updateReady": ready,
        "updateVersion": update_version,
        "updateDir": dir.to_string_lossy()
    }))
}

/// 简单的语义化版本比较：current >= required
pub fn version_ge(current: &str, required: &str) -> bool {
    let parse = |s: &str| -> Vec<u32> {
        s.trim_start_matches('v')
            .split('.')
            .filter_map(|p| p.parse().ok())
            .collect()
    };
    let c = parse(current);
    let r = parse(required);
    for i in 0..r.len().max(c.len()) {
        let cv = c.get(i).copied().unwrap_or(0);
        let rv = r.get(i).copied().unwrap_or(0);
        if cv > rv {
            return true;
        }
        if cv < rv {
            return false;
        }
    }
    true
}

fn version_gt(left: &str, right: &str) -> bool {
    version_ge(left, right) && !version_ge(right, left)
}

fn normalize_manifest_url(manifest: &mut Value) {
    let download_url = manifest
        .get("downloadUrl")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .map(String::from)
        .or_else(|| {
            manifest
                .get("url")
                .and_then(Value::as_str)
                .filter(|v| !v.trim().is_empty())
                .map(String::from)
        });

    if let Some(raw) = download_url {
        if let Some(normalized) = super::site_api::normalize_public_url(&raw) {
            if let Some(obj) = manifest.as_object_mut() {
                obj.insert("downloadUrl".into(), Value::String(normalized.clone()));
                obj.insert("url".into(), Value::String(normalized));
            }
        }
    }
}

/// 根据文件扩展名推断 MIME 类型
pub fn mime_from_path(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html",
        "js" | "mjs" => "application/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// 桌面端安装包受管下载目录 (~/.openclaw/clawpanel/installer-updates/)
pub fn installer_updates_dir() -> PathBuf {
    super::openclaw_dir()
        .join("clawpanel")
        .join("installer-updates")
}

/// 桌面端安装包下载体积上限（512 MiB）
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;

/// 安装包下载允许跟随的最大 HTTPS 重定向跳数
const MAX_INSTALLER_REDIRECTS: usize = 5;

/// 桌面端安装包下载进度事件名
const INSTALLER_PROGRESS_EVENT: &str = "app-installer-progress";

/// 允许的桌面安装包扩展名（小写）
const INSTALLER_EXTENSIONS: [&str; 6] = ["exe", "msi", "dmg", "appimage", "deb", "rpm"];

/// 当前活动安装包下载代次；0 表示没有活动下载。
static ACTIVE_INSTALLER_DOWNLOAD_GEN: AtomicU64 = AtomicU64::new(0);

/// 当前活动安装包下载是否被用户取消。
static INSTALLER_DOWNLOAD_CANCELLED: AtomicBool = AtomicBool::new(false);

/// 串行化开始/取消下载的状态切换，避免取消标志与代次更新交错。
static INSTALLER_DOWNLOAD_STATE_LOCK: Mutex<()> = Mutex::new(());

/// 下载被停止的原因：用户取消或被更新的下载任务取代。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstallerDownloadStop {
    Cancelled,
    Superseded,
}

/// 复用已下载安装包时返回的校验信息。
#[derive(Debug, Clone)]
struct CachedInstaller {
    size: u64,
    sha256: String,
}

/// 下载代次守卫：无论成功、失败或取消，退出时清理当前代次的活动标记。
struct InstallerDownloadGuard {
    generation: u64,
}

impl InstallerDownloadGuard {
    fn new(generation: u64) -> Self {
        Self { generation }
    }
}

impl Drop for InstallerDownloadGuard {
    fn drop(&mut self) {
        let _ = ACTIVE_INSTALLER_DOWNLOAD_GEN.compare_exchange(
            self.generation,
            0,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }
}

/// 临时安装包文件守卫：未被正式接管时自动删除，避免失败下载遗留半成品。
struct InstallerPartGuard {
    path: PathBuf,
    keep: bool,
}

impl InstallerPartGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, keep: false }
    }

    /// 立即删除临时文件并解除守卫（用于取消、校验失败、替换失败等场景）。
    fn remove_now(&mut self) {
        let _ = fs::remove_file(&self.path);
        self.keep = true;
    }

    /// 临时文件已重命名为正式文件后调用，避免被误删。
    fn disarm(&mut self) {
        self.keep = true;
    }
}

impl Drop for InstallerPartGuard {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn lock_installer_download_state() -> std::sync::MutexGuard<'static, ()> {
    INSTALLER_DOWNLOAD_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 开始一次新的安装包下载：递增代次使旧下载失效，并为新下载重置取消标记。
fn begin_installer_download() -> u64 {
    let _lock = lock_installer_download_state();
    INSTALLER_DOWNLOAD_CANCELLED.store(false, Ordering::SeqCst);
    let mut generation = ACTIVE_INSTALLER_DOWNLOAD_GEN
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1);
    // 0 保留给“无活动下载”，绕回时再前进一代。
    if generation == 0 {
        generation = ACTIVE_INSTALLER_DOWNLOAD_GEN
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);
    }
    generation
}

/// 请求取消当前下载；仅当确有活动下载时返回 true 并设置取消标记。
fn request_cancel_installer_download() -> bool {
    let _lock = lock_installer_download_state();
    let was_active = ACTIVE_INSTALLER_DOWNLOAD_GEN.load(Ordering::SeqCst) != 0;
    if was_active {
        INSTALLER_DOWNLOAD_CANCELLED.store(true, Ordering::SeqCst);
    }
    was_active
}

/// 检查当前代次是否应停止：被新代次取代优先于用户取消。
fn installer_download_stop_reason(generation: u64) -> Option<InstallerDownloadStop> {
    if ACTIVE_INSTALLER_DOWNLOAD_GEN.load(Ordering::SeqCst) != generation {
        Some(InstallerDownloadStop::Superseded)
    } else if INSTALLER_DOWNLOAD_CANCELLED.load(Ordering::SeqCst) {
        Some(InstallerDownloadStop::Cancelled)
    } else {
        None
    }
}

/// 等待异步操作期间持续检查取消/取代状态，使网络阻塞时也能尽快中止下载。
async fn wait_for_installer_operation<T, F>(
    generation: u64,
    future: F,
) -> Result<T, InstallerDownloadStop>
where
    F: std::future::Future<Output = T>,
{
    tokio::pin!(future);
    loop {
        if let Some(reason) = installer_download_stop_reason(generation) {
            return Err(reason);
        }
        match tokio::time::timeout(Duration::from_millis(100), &mut future).await {
            Ok(value) => return Ok(value),
            Err(_) => continue,
        }
    }
}

/// 计算下载百分比；总大小未知时返回 None 交由前端展示不确定进度。
fn installer_progress_percent(downloaded: u64, total: Option<u64>) -> Option<f64> {
    total.map(|total| {
        if total == 0 {
            100.0
        } else {
            (downloaded as f64 / total as f64 * 100.0).min(100.0)
        }
    })
}

/// 构造下载停止错误；用户取消时同步发送 cancelled 进度事件，被取代时静默中止。
fn installer_download_stop_error(
    app: &AppHandle,
    reason: InstallerDownloadStop,
    downloaded: u64,
    total: Option<u64>,
    file_name: &str,
    version: Option<&str>,
) -> String {
    match reason {
        InstallerDownloadStop::Cancelled => {
            let _ = app.emit(
                INSTALLER_PROGRESS_EVENT,
                json!({
                    "stage": "cancelled",
                    "downloaded": downloaded,
                    "total": total,
                    "percent": installer_progress_percent(downloaded, total),
                    "speedBps": 0,
                    "fileName": file_name,
                    "version": version,
                }),
            );
            "已取消下载".into()
        }
        InstallerDownloadStop::Superseded => "下载已被新的下载任务取代".into(),
    }
}

/// 校验下载重定向目标：仅允许 HTTPS 公网主机，拒绝内网/回环/凭据等危险地址。
fn validate_redirect_url(url: &reqwest::Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err("仅允许 HTTPS 下载地址".into());
    }
    // 拒绝 URL 内嵌用户名/密码（包括仅有 "@" 的形式）。
    let authority = url
        .as_str()
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or("")
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if authority.is_empty() {
        return Err("下载地址缺少主机名".into());
    }
    if authority.contains('@') || !url.username().is_empty() || url.password().is_some() {
        return Err("下载地址不允许包含用户名或密码".into());
    }
    let Some(raw_host) = url.host_str() else {
        return Err("下载地址缺少主机名".into());
    };
    let host = raw_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return Err("下载地址缺少主机名".into());
    }
    let ip_host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host.as_str());
    if ip_host.contains('%') {
        return Err("下载地址主机名不安全".into());
    }
    if let Ok(ip) = ip_host.parse::<IpAddr>() {
        let blocked = match ip {
            IpAddr::V4(v4) => is_non_public_ipv4(v4),
            IpAddr::V6(v6) => is_non_public_ipv6(v6),
        };
        if blocked {
            return Err("下载地址指向非公网 IP 地址".into());
        }
        return Ok(());
    }
    if is_local_hostname(&host) {
        return Err("下载地址指向本机或内网主机名".into());
    }
    Ok(())
}

/// 解析并校验重定向目标 URL 字符串。
fn validate_download_redirect_url(raw: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "下载地址格式无效".to_string())?;
    validate_redirect_url(&url)
}

/// 规范化并校验安装包的初始下载地址：仅允许官网与 GitHub 主机，且必须通过公网 HTTPS 安全校验。
fn normalize_initial_download_url(raw: &str) -> Result<String, String> {
    let normalized =
        super::site_api::normalize_public_url(raw).ok_or_else(|| "下载地址无效".to_string())?;
    validate_download_redirect_url(&normalized)?;
    // normalize_public_url 对斜杠开头输入走 Url::join，协议相对地址（//host/path）会解析到外部主机，
    // 因此再核对一次规范化后的主机，确保初始地址只能来自官网或 GitHub。
    let host = reqwest::Url::parse(&normalized)
        .ok()
        .and_then(|url| {
            url.host_str()
                .map(|value| value.trim_end_matches('.').to_ascii_lowercase())
        })
        .unwrap_or_default();
    if !matches!(
        host.as_str(),
        "claw.qt.cool" | "github.com" | "api.github.com"
    ) {
        return Err("下载地址无效".into());
    }
    Ok(normalized)
}

/// 判断主机名是否属于本机或内网名称，禁止公网下载跳转到这里。
fn is_local_hostname(host: &str) -> bool {
    // 单标签主机名通常由本地 DNS/搜索域解析，不属于公网主机。
    if !host.contains('.') {
        return true;
    }
    [
        ".localhost",
        ".local",
        ".localdomain",
        ".internal",
        ".home.arpa",
    ]
    .iter()
    .any(|suffix| host.ends_with(suffix))
}

/// IPv4 非公网地址判断：回环、私网、链路本地、未指定、CGNAT、文档/基准/组播/保留段等。
fn is_non_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let value = u32::from(ip);
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || octets[0] == 0 // 0.0.0.0/8
        || (value & 0xffc0_0000) == 0x6440_0000 // 100.64.0.0/10 CGNAT
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0) // 192.0.0.0/24
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 2) // 192.0.2.0/24 文档
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)) // 198.18.0.0/15 基准测试
        || (octets[0] == 198 && octets[1] == 51 && octets[2] == 100) // 198.51.100.0/24 文档
        || (octets[0] == 203 && octets[1] == 0 && octets[2] == 113) // 203.0.113.0/24 文档
        || octets[0] >= 240 // 240.0.0.0/4 保留段
}

/// IPv6 非公网地址判断：回环、未指定、ULA、链路本地、组播、文档、IPv4 映射/兼容地址等。
fn is_non_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4() {
        return is_non_public_ipv4(v4);
    }
    let segments = ip.segments();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_unique_local()
        || ip.is_unicast_link_local()
        || ip.is_multicast()
        || (segments[0] == 0x2001 && segments[1] == 0x0db8) // 2001:db8::/32 文档
        || (segments[0] == 0x0100 && segments[1] == 0 && segments[2] == 0 && segments[3] == 0) // 100::/64
        || (segments[0] & 0xffc0) == 0xfec0 // fec0::/10 已废弃站点本地
}

/// 构建安装包下载客户端：自定义重定向策略允许最多 5 跳 HTTPS 公网跳转。
fn build_installer_http_client() -> Result<reqwest::Client, String> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        // reqwest 的 previous() 包含初始请求地址，因此 > 5 表示已是第 6 次跳转。
        if attempt.previous().len() > MAX_INSTALLER_REDIRECTS {
            return attempt.error("下载重定向次数过多");
        }
        match validate_redirect_url(attempt.url()) {
            Ok(()) => attempt.follow(),
            Err(reason) => attempt.error(reason),
        }
    });
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .user_agent("ClawPanel")
        // 安装包需按原始字节校验，关闭自动解压，避免 Content-Length 与 SHA-256 偏移。
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .redirect(policy)
        .build()
        .map_err(|e| format!("HTTP 客户端错误: {e}"))
}

/// 校验安装包文件名：仅接受受支持扩展名的安全文件名，拒绝路径分隔符、上级目录、隐藏文件与系统设备名。
fn sanitize_installer_filename(raw: &str) -> Result<String, String> {
    if raw.is_empty()
        || raw.trim() != raw
        || raw.contains('\0')
        || raw.contains('/')
        || raw.contains('\\')
        || raw.contains("..")
        || raw.starts_with('.')
    {
        return Err("安装包文件名无效".into());
    }
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err("安装包文件名无效".into());
    }
    let lower = raw.to_ascii_lowercase();
    let Some((stem, extension)) = lower.rsplit_once('.') else {
        return Err("不支持的安装包类型".into());
    };
    if stem.is_empty() || !INSTALLER_EXTENSIONS.contains(&extension) {
        return Err("不支持的安装包类型".into());
    }
    if is_windows_reserved_device_name(&lower) {
        return Err("安装包文件名使用了系统保留设备名".into());
    }
    Ok(raw.to_string())
}

/// 拒绝 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9），避免写入设备而非普通文件。
fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let bytes = stem.as_bytes();
    bytes.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(bytes[3], b'1'..=b'9')
}

/// 提取小写扩展名，便于跨平台比较安装包类型。
fn installer_extension(path: &Path) -> String {
    path.extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// 判断扩展名是否属于受支持的安装包类型。
fn is_allowed_installer_extension(extension: &str) -> bool {
    INSTALLER_EXTENSIONS
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(extension))
}

/// 解析期望的 SHA-256：接受 "sha256:<hex>" 或 "<hex>"，空值表示不校验。
fn parse_expected_sha256(raw: Option<&str>) -> Result<String, String> {
    let Some(raw) = raw else {
        return Ok(String::new());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let hex = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .trim();
    if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("期望的 SHA-256 格式无效".into());
    }
    Ok(hex.to_ascii_lowercase())
}

/// 流式计算文件 SHA-256（小写十六进制），避免整文件读入内存。
fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("读取安装包失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("读取安装包失败: {e}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// 查找可复用的本地安装包缓存：仅接受 SHA-256 与大小均匹配的普通文件（拒绝符号链接）。
fn find_cached_installer(
    final_path: &Path,
    expected_sha256: &str,
    expected_size: Option<u64>,
) -> Option<CachedInstaller> {
    if expected_sha256.is_empty() {
        return None;
    }
    let metadata = fs::symlink_metadata(final_path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
        return None;
    }
    if let Some(expected_size) = expected_size {
        if metadata.len() != expected_size {
            return None;
        }
    }
    let sha256 = sha256_file(final_path).ok()?;
    if !sha256.eq_ignore_ascii_case(expected_sha256) {
        return None;
    }
    Some(CachedInstaller {
        size: metadata.len(),
        sha256,
    })
}

/// 确保安装包受管目录存在，并确认受管子目录不是符号链接或普通文件。
fn ensure_installer_updates_dir() -> Result<PathBuf, String> {
    let dir = installer_updates_dir();
    let clawpanel_dir = dir
        .parent()
        .ok_or_else(|| "安装包目录无效".to_string())?
        .to_path_buf();
    for path in [clawpanel_dir.as_path(), dir.as_path()] {
        match fs::symlink_metadata(path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err("安装包目录不安全（不接受符号链接或文件）".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("检查安装包目录失败: {error}")),
        }
    }
    fs::create_dir_all(&dir).map_err(|e| format!("创建安装包目录失败: {e}"))?;
    // 创建后再次核对受管目录，缩小目录被替换的竞态窗口。
    for path in [clawpanel_dir.as_path(), dir.as_path()] {
        let metadata =
            fs::symlink_metadata(path).map_err(|e| format!("检查安装包目录失败: {e}"))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err("安装包目录不安全（不接受符号链接或文件）".into());
        }
    }
    Ok(dir)
}

/// 校验待安装/展示文件位于受管安装包目录内，且为扩展名受支持的普通文件（拒绝符号链接）。
fn validate_installed_path(raw: &str, installer_dir: &Path) -> Result<PathBuf, String> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err("安装包路径无效".into());
    }
    let root_metadata =
        fs::symlink_metadata(installer_dir).map_err(|_| "安装包目录不存在".to_string())?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err("安装包目录不安全（不接受符号链接或文件）".into());
    }
    let root = fs::canonicalize(installer_dir).map_err(|e| format!("安装包目录无效: {e}"))?;
    let input = Path::new(raw);
    // 先做非符号链接与普通文件检查，避免 canonicalize 跟随链接越界后仍按目标放行。
    let metadata = fs::symlink_metadata(input).map_err(|_| "安装包不存在或无法访问".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("安装包不是有效的普通文件".into());
    }
    let canonical = fs::canonicalize(input).map_err(|e| format!("安装包路径无效: {e}"))?;
    if !canonical.starts_with(&root) {
        return Err("安装包路径超出受管目录".into());
    }
    let extension = installer_extension(&canonical);
    if !is_allowed_installer_extension(&extension) {
        return Err("不支持的安装包类型".into());
    }
    Ok(canonical)
}

/// 清理同名安装包遗留的 .part 临时文件（包括旧版本固定的 <file_name>.part 与代次隔离文件）。
fn cleanup_stale_installer_parts(dir: &Path, file_name: &str) {
    let exact = format!("{file_name}.part");
    let prefix = format!("{file_name}.");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == exact || (name.starts_with(&prefix) && name.ends_with(".part")) {
            let path = entry.path();
            if let Ok(metadata) = fs::symlink_metadata(&path) {
                // 仅删除普通文件或符号链接本身；remove_file 不会跟随符号链接。
                if metadata.file_type().is_file() || metadata.file_type().is_symlink() {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
}

/// 下载桌面端在线安装包到受管目录，校验 SHA-256 与文件大小；支持缓存复用、取消与进度事件。
#[tauri::command]
pub async fn download_app_installer(
    app: AppHandle,
    url: String,
    file_name: String,
    expected_hash: Option<String>,
    expected_size: Option<u64>,
    version: Option<String>,
) -> Result<Value, String> {
    if super::platform::isolated_debug_enabled() {
        return Err("隔离联调不下载或应用外部更新".into());
    }
    let expected_hex = parse_expected_sha256(expected_hash.as_deref())?;
    if let Some(size) = expected_size {
        if size > MAX_INSTALLER_BYTES {
            return Err("安装包超过 512 MiB 上限".into());
        }
    }
    // 规范化初始地址并执行公网 HTTPS 安全校验，拒绝凭据等危险形式。
    let normalized_url = normalize_initial_download_url(&url)?;
    let file_name = sanitize_installer_filename(&file_name)?;
    let dir = ensure_installer_updates_dir()?;
    let final_path = dir.join(&file_name);

    // 每次调用都进入新代次：即便命中本地缓存，也会让先前仍在进行的下载失效，避免旧进度事件干扰。
    let generation = begin_installer_download();
    let _download_guard = InstallerDownloadGuard::new(generation);

    // 快速路径：本地已有同名校验通过的安装包时直接复用，不重新下载。
    if let Some(cached) = find_cached_installer(&final_path, &expected_hex, expected_size) {
        let path = final_path.to_string_lossy().to_string();
        let _ = app.emit(
            INSTALLER_PROGRESS_EVENT,
            json!({
                "stage": "ready",
                "downloaded": cached.size,
                "total": cached.size,
                "percent": 100.0,
                "speedBps": 0,
                "fileName": &file_name,
                "path": &path,
                "sha256": &cached.sha256,
                "cached": true,
                "version": &version,
            }),
        );
        return Ok(json!({
            "ok": true,
            "path": &path,
            "fileName": &file_name,
            "size": cached.size,
            "sha256": &cached.sha256,
            "verified": true,
            "cached": true
        }));
    }

    let client = build_installer_http_client()?;
    // 代次隔离的 .part 临时文件，避免被取代的旧下载误删新下载的临时文件。
    let part_path = dir.join(format!("{file_name}.{generation}.part"));
    cleanup_stale_installer_parts(&dir, &file_name);

    let response =
        match wait_for_installer_operation(generation, client.get(normalized_url.as_str()).send())
            .await
        {
            Ok(result) => result.map_err(|e| format!("下载失败: {e}"))?,
            Err(reason) => {
                return Err(installer_download_stop_error(
                    &app,
                    reason,
                    0,
                    expected_size,
                    &file_name,
                    version.as_deref(),
                ));
            }
        };
    let status = response.status();
    if !status.is_success() {
        return Err(format!("下载失败: HTTP {status}"));
    }
    let content_length = response.content_length();
    if let Some(length) = content_length {
        if length > MAX_INSTALLER_BYTES {
            return Err("安装包超过 512 MiB 上限".into());
        }
    }
    if let (Some(length), Some(expected)) = (content_length, expected_size) {
        if length != expected {
            return Err(format!(
                "安装包大小与期望不符: 服务器返回 {length} 字节，期望 {expected} 字节"
            ));
        }
    }
    let total = content_length.or(expected_size);

    // 仅创建全新临时文件：create_new 不会跟随已存在的符号链接。
    let mut part_guard = InstallerPartGuard::new(part_path.clone());
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part_path)
        .map_err(|e| format!("创建临时安装包文件失败: {e}"))?;

    let mut stream = response.bytes_stream();
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let started_at = Instant::now();
    let mut last_progress_at: Option<Instant> = None;

    loop {
        let chunk = match wait_for_installer_operation(generation, stream.next()).await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(reason) => {
                drop(file);
                part_guard.remove_now();
                return Err(installer_download_stop_error(
                    &app,
                    reason,
                    downloaded,
                    total,
                    &file_name,
                    version.as_deref(),
                ));
            }
        };
        let chunk = chunk.map_err(|e| format!("下载中断: {e}"))?;
        let next_downloaded = downloaded.saturating_add(chunk.len() as u64);
        if next_downloaded > MAX_INSTALLER_BYTES {
            drop(file);
            part_guard.remove_now();
            return Err("安装包超过 512 MiB 上限".into());
        }
        if let Some(expected) = expected_size {
            if next_downloaded > expected {
                drop(file);
                part_guard.remove_now();
                return Err(format!("安装包大小超过期望值: 期望 {expected} 字节"));
            }
        }
        file.write_all(&chunk)
            .map_err(|e| format!("写入临时安装包失败: {e}"))?;
        hasher.update(&chunk);
        downloaded = next_downloaded;

        // 首个数据块立即推送，之后按约 100ms 间隔节流，避免事件洪泛。
        let now = Instant::now();
        if last_progress_at.is_none_or(|at| now.duration_since(at) >= Duration::from_millis(100)) {
            last_progress_at = Some(now);
            let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
            let speed_bps = (downloaded as f64 / elapsed).round() as u64;
            let _ = app.emit(
                INSTALLER_PROGRESS_EVENT,
                json!({
                    "stage": "downloading",
                    "downloaded": downloaded,
                    "total": total,
                    "percent": installer_progress_percent(downloaded, total),
                    "speedBps": speed_bps,
                    "fileName": &file_name,
                    "version": &version,
                }),
            );
        }
    }

    file.flush()
        .map_err(|e| format!("写入临时安装包失败: {e}"))?;
    drop(file);
    if let Some(reason) = installer_download_stop_reason(generation) {
        part_guard.remove_now();
        return Err(installer_download_stop_error(
            &app,
            reason,
            downloaded,
            total,
            &file_name,
            version.as_deref(),
        ));
    }
    let computed_hex = format!("{:x}", hasher.finalize());

    let _ = app.emit(
        INSTALLER_PROGRESS_EVENT,
        json!({
            "stage": "verifying",
            "downloaded": downloaded,
            "total": total.unwrap_or(downloaded),
            "percent": 100.0,
            "speedBps": 0,
            "fileName": &file_name,
            "version": &version,
        }),
    );

    if !expected_hex.is_empty() && computed_hex != expected_hex {
        part_guard.remove_now();
        return Err(format!(
            "SHA-256 校验失败: 期望 {expected_hex}，实际 {computed_hex}"
        ));
    }
    if let Some(expected) = expected_size {
        if downloaded != expected {
            part_guard.remove_now();
            return Err(format!(
                "安装包大小校验失败: 期望 {expected} 字节，实际 {downloaded} 字节"
            ));
        }
    }
    if let Some(reason) = installer_download_stop_reason(generation) {
        part_guard.remove_now();
        return Err(installer_download_stop_error(
            &app,
            reason,
            downloaded,
            Some(downloaded),
            &file_name,
            version.as_deref(),
        ));
    }

    // 目标文件若已存在必须是普通文件（拒绝符号链接/目录），随后用已校验的临时文件替换。
    match fs::symlink_metadata(&final_path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
                part_guard.remove_now();
                return Err("目标安装包路径不安全（不接受符号链接或目录）".into());
            }
            #[cfg(windows)]
            {
                if let Err(error) = fs::remove_file(&final_path) {
                    part_guard.remove_now();
                    return Err(format!("替换旧安装包失败: {error}"));
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            part_guard.remove_now();
            return Err(format!("检查目标安装包路径失败: {error}"));
        }
    }
    if let Err(error) = fs::rename(&part_path, &final_path) {
        part_guard.remove_now();
        return Err(format!("保存安装包失败: {error}"));
    }
    part_guard.disarm();

    #[cfg(unix)]
    if installer_extension(&final_path) == "appimage" {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(&final_path, fs::Permissions::from_mode(0o755)) {
            return Err(format!("设置 AppImage 可执行权限失败: {error}"));
        }
    }

    let final_path_string = final_path.to_string_lossy().to_string();
    let verified = !expected_hex.is_empty();
    let _ = app.emit(
        INSTALLER_PROGRESS_EVENT,
        json!({
            "stage": "ready",
            "downloaded": downloaded,
            "total": downloaded,
            "percent": 100.0,
            "speedBps": 0,
            "fileName": &file_name,
            "path": &final_path_string,
            "sha256": &computed_hex,
            "cached": false,
            "version": &version,
        }),
    );
    Ok(json!({
        "ok": true,
        "path": &final_path_string,
        "fileName": &file_name,
        "size": downloaded,
        "sha256": &computed_hex,
        "verified": verified,
        "cached": false
    }))
}

/// 取消当前正在进行的安装包下载；无可取消任务时返回 cancelled=false。
#[tauri::command]
pub fn cancel_app_installer_download() -> Result<Value, String> {
    let cancelled = request_cancel_installer_download();
    Ok(json!({ "ok": true, "cancelled": cancelled }))
}

/// 发送 launching 进度事件，通知前端安装程序即将启动并退出。
#[cfg(any(target_os = "windows", target_os = "linux"))]
fn emit_installer_launching(app: &AppHandle, path: &str) {
    let _ = app.emit(
        INSTALLER_PROGRESS_EVENT,
        json!({
            "stage": "launching",
            "percent": 100.0,
            "path": path,
        }),
    );
}

/// 延迟 700ms 后以显式退出方式结束 ClawPanel，为安装程序让出文件锁并保留托盘退出语义。
#[cfg(any(target_os = "windows", target_os = "linux"))]
fn schedule_explicit_quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(700)).await;
        crate::tray::explicit_quit(&app);
    });
}

/// Windows：通过系统外壳分离启动 .exe/.msi（由系统处理 UAC 提权）。
#[cfg(target_os = "windows")]
fn launch_installer_impl(
    app: &AppHandle,
    canonical: &Path,
    _extension: &str,
    auto_exit: Option<bool>,
) -> Result<Value, String> {
    let path = canonical.to_string_lossy().to_string();
    // open::that_detached 交给系统外壳启动 .exe/.msi，可触发 UAC 提权且不阻塞当前进程。
    open::that_detached(canonical).map_err(|e| format!("启动安装包失败: {e}"))?;
    let will_exit = auto_exit.unwrap_or(true);
    if will_exit {
        emit_installer_launching(app, &path);
        schedule_explicit_quit(app);
    }
    Ok(json!({
        "ok": true,
        "launched": true,
        "willExit": will_exit,
        "action": "launched_installer",
        "path": path
    }))
}

/// macOS：用系统默认程序打开 .dmg 挂载镜像，保持 ClawPanel 运行。
#[cfg(target_os = "macos")]
fn launch_installer_impl(
    _app: &AppHandle,
    canonical: &Path,
    _extension: &str,
    _auto_exit: Option<bool>,
) -> Result<Value, String> {
    let path = canonical.to_string_lossy().to_string();
    open::that_detached(canonical).map_err(|e| format!("打开安装包失败: {e}"))?;
    Ok(json!({
        "ok": true,
        "launched": true,
        "willExit": false,
        "action": "opened_dmg",
        "path": path
    }))
}

/// Linux：.AppImage 赋权后以独立进程组分离启动并可按需退出；.deb/.rpm 交给系统包管理器打开。
#[cfg(target_os = "linux")]
fn launch_installer_impl(
    app: &AppHandle,
    canonical: &Path,
    extension: &str,
    auto_exit: Option<bool>,
) -> Result<Value, String> {
    let path = canonical.to_string_lossy().to_string();
    if extension == "appimage" {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt as _;
        fs::set_permissions(canonical, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("设置 AppImage 可执行权限失败: {e}"))?;
        let _child = std::process::Command::new(canonical)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            // 放入独立进程组，ClawPanel 退出后安装程序继续运行。
            .process_group(0)
            .spawn()
            .map_err(|e| format!("启动 AppImage 失败: {e}"))?;
        let will_exit = auto_exit.unwrap_or(true);
        if will_exit {
            emit_installer_launching(app, &path);
            schedule_explicit_quit(app);
        }
        return Ok(json!({
            "ok": true,
            "launched": true,
            "willExit": will_exit,
            "action": "launched_installer",
            "path": path
        }));
    }
    open::that_detached(canonical).map_err(|e| format!("打开安装包失败: {e}"))?;
    Ok(json!({
        "ok": true,
        "launched": true,
        "willExit": false,
        "action": "opened_package",
        "path": path
    }))
}

/// 其他平台：无原生安装包启动实现时明确报错。
#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn launch_installer_impl(
    _app: &AppHandle,
    _canonical: &Path,
    _extension: &str,
    _auto_exit: Option<bool>,
) -> Result<Value, String> {
    Err("当前平台不支持启动安装包".into())
}

/// 启动受管目录中已校验的安装包；隔离联调模式下拒绝执行。
#[tauri::command]
pub fn install_downloaded_app_installer(
    app: AppHandle,
    path: String,
    auto_exit: Option<bool>,
) -> Result<Value, String> {
    if super::platform::isolated_debug_enabled() {
        return Err("隔离联调不下载或应用外部更新".into());
    }
    let canonical = validate_installed_path(&path, &installer_updates_dir())?;
    let extension = installer_extension(&canonical);
    launch_installer_impl(&app, &canonical, &extension, auto_exit)
}

/// 在系统文件管理器中显示已下载安装包所在目录；仅接受受管目录内的普通安装包文件。
#[tauri::command]
pub fn reveal_downloaded_installer(path: String) -> Result<Value, String> {
    let canonical = validate_installed_path(&path, &installer_updates_dir())?;
    let parent = canonical
        .parent()
        .ok_or_else(|| "安装包目录无效".to_string())?;
    open::that_detached(parent).map_err(|e| format!("打开安装包目录失败: {e}"))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for &(name, bytes) in files {
            writer
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    // 模拟旧客户端升级，校验服务端包、损坏下载和未完成切换都可回到可用前端。
    #[test]
    fn replaces_only_a_complete_desktop_archive() {
        let root = std::env::temp_dir().join(format!(
            "clawpanel-update-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let dir = root.join("web-update");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("index.html"), b"old").unwrap();
        for bad in [
            archive(&[("dist/index.html", b"server")]),
            b"incomplete".to_vec(),
        ] {
            assert!(install_frontend_archive(&dir, &bad, "1.2.3").is_err());
            assert_eq!(fs::read(dir.join("index.html")).unwrap(), b"old");
        }
        fs::rename(&dir, dir.with_file_name("web-update.previous")).unwrap();
        recover_frontend_update(&dir).unwrap();
        assert_eq!(fs::read(dir.join("index.html")).unwrap(), b"old");
        let good = archive(&[("index.html", b"new"), ("assets/app.js", b"ready")]);
        assert_eq!(install_frontend_archive(&dir, &good, "1.2.3").unwrap(), 2);
        assert_eq!(fs::read(dir.join("index.html")).unwrap(), b"new");
        assert_eq!(fs::read_to_string(dir.join(".version")).unwrap(), "1.2.3");
        fs::remove_dir_all(root).unwrap();
    }

    fn temp_test_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "clawpanel-{prefix}-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn hex_sha256(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        format!("{:x}", hasher.finalize())
    }

    fn try_symlink_file(src: &Path, dst: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(src, dst).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(src, dst).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (src, dst);
            false
        }
    }

    fn try_symlink_dir(src: &Path, dst: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(src, dst).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(src, dst).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (src, dst);
            false
        }
    }

    #[test]
    fn installer_filename_sanitizer_accepts_only_installer_names() {
        for name in [
            "ClawPanel_1.0.2_x64-setup.exe",
            "ClawPanel_1.0.2_aarch64.dmg",
            "ClawPanel_1.0.2_amd64.AppImage",
            "ClawPanel_1.0.2_amd64.deb",
            "ClawPanel_1.0.2_x86_64.rpm",
            "ClawPanel_1.0.2_x64.msi",
            "ClawPanel_1.0.2_X64-SETUP.EXE",
        ] {
            assert_eq!(
                sanitize_installer_filename(name).unwrap(),
                name,
                "应接受合法文件名: {name}"
            );
        }
        for name in [
            "",
            "..",
            "../ClawPanel.exe",
            "dir/ClawPanel.exe",
            "dir\\ClawPanel.exe",
            ".exe",
            ".hidden.exe",
            "ClawPanel.ps1",
            "ClawPanel.bat",
            "ClawPanel.exe.txt",
            "ClawPanel",
            "ClawPanel_1.0.2_x64-setup.exe\0",
            "ClawPanel 1.0.2.exe",
            "a..b.exe",
            "C:\\ClawPanel.exe",
            "CON.exe",
            "com1.msi",
        ] {
            assert!(
                sanitize_installer_filename(name).is_err(),
                "应拒绝非法文件名: {name:?}"
            );
        }
    }

    #[test]
    fn download_redirect_validation_allows_public_https_only() {
        for allowed in [
            "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123/456?download=1",
            "https://github-releases.githubusercontent.com/123/456",
            "https://pub-123456.r2.cloudflarestorage.com/clawpanel/ClawPanel_1.0.2_x64-setup.exe",
            "https://claw.qt.cool/api/v1/download/1",
            "https://github.com/qingchencloud/clawpanel/releases/download/v1.0.2/ClawPanel_1.0.2_x64-setup.exe",
            "https://api.github.com/repos/qingchencloud/clawpanel/releases/assets/1",
            "https://8.8.8.8/ClawPanel.exe",
            "https://[2606:4700:4700::1111]/ClawPanel.exe",
        ] {
            assert!(
                validate_download_redirect_url(allowed).is_ok(),
                "应允许公网 HTTPS 地址: {allowed}"
            );
        }
        for blocked in [
            "",
            "not a url",
            "http://objects.githubusercontent.com/file.exe",
            "ftp://example.com/file.exe",
            "file:///etc/passwd",
            "https://",
            "https://127.0.0.1/file.exe",
            "https://192.168.1.1/file.exe",
            "https://10.0.0.1/file.exe",
            "https://172.16.0.1/file.exe",
            "https://169.254.169.254/latest/meta-data",
            "https://100.64.0.1/file.exe",
            "https://0.0.0.0/file.exe",
            "https://224.0.0.1/file.exe",
            "https://[::1]/file.exe",
            "https://[fc00::1]/file.exe",
            "https://[fe80::1]/file.exe",
            "https://[::ffff:127.0.0.1]/file.exe",
            "https://localhost/file.exe",
            "https://download.localhost/file.exe",
            "https://intranet/file.exe",
            "https://user:pass@example.com/file.exe",
            "https://user@example.com/file.exe",
        ] {
            assert!(
                validate_download_redirect_url(blocked).is_err(),
                "应拒绝危险或非 HTTPS 地址: {blocked}"
            );
        }
    }

    #[test]
    fn initial_download_url_accepts_only_official_hosts() {
        for allowed in [
            "https://claw.qt.cool/api/v1/download/1",
            "http://claw.qt.cool/api/v1/download/1",
            "/api/v1/download/1",
            "https://github.com/qingchencloud/clawpanel/releases/download/v1.0.2/ClawPanel_1.0.2_x64-setup.exe",
            "https://api.github.com/repos/qingchencloud/clawpanel/releases/assets/1",
        ] {
            assert!(
                normalize_initial_download_url(allowed).is_ok(),
                "应允许初始下载地址: {allowed}"
            );
        }
        for blocked in [
            "",
            "not a url",
            "https://evil.example/ClawPanel.exe",
            "//evil.example/ClawPanel.exe",
            "https://claw.qt.cool.evil.example/ClawPanel.exe",
            "https://user:pass@claw.qt.cool/api/v1/download/1",
            "http://github.com/qingchencloud/clawpanel/releases",
            "file:///etc/passwd",
            "https://127.0.0.1/ClawPanel.exe",
        ] {
            assert!(
                normalize_initial_download_url(blocked).is_err(),
                "应拒绝初始下载地址: {blocked}"
            );
        }
    }

    #[test]
    fn expected_sha256_parser_normalizes_and_rejects_malformed() {
        let hex = hex_sha256(b"clawpanel-installer");
        assert_eq!(parse_expected_sha256(None).unwrap(), "");
        assert_eq!(parse_expected_sha256(Some("")).unwrap(), "");
        assert_eq!(parse_expected_sha256(Some("   ")).unwrap(), "");
        assert_eq!(parse_expected_sha256(Some(&hex)).unwrap(), hex);
        assert_eq!(
            parse_expected_sha256(Some(&format!("sha256:{hex}"))).unwrap(),
            hex
        );
        assert_eq!(
            parse_expected_sha256(Some(&hex.to_ascii_uppercase())).unwrap(),
            hex
        );
        assert_eq!(
            parse_expected_sha256(Some(&format!("SHA256:{}", hex.to_ascii_uppercase()))).unwrap(),
            hex
        );
        for bad in [
            "abc".to_string(),
            "z".repeat(64),
            format!("sha256:{}", &hex[..63]),
            format!("{hex}00"),
            format!("{}g", &hex[..63]),
        ] {
            assert!(
                parse_expected_sha256(Some(&bad)).is_err(),
                "应拒绝格式错误的期望哈希: {bad}"
            );
        }
    }

    #[test]
    fn cached_installer_requires_matching_sha256_size_and_regular_file() {
        let dir = temp_test_dir("installer-cache");
        let file = dir.join("ClawPanel_1.0.2_x64-setup.exe");
        let bytes = b"clawpanel-installer-cache-payload";
        fs::write(&file, bytes).unwrap();
        let hash = hex_sha256(bytes);
        assert_eq!(sha256_file(&file).unwrap(), hash);

        let hit =
            find_cached_installer(&file, &hash, Some(bytes.len() as u64)).expect("应命中缓存");
        assert_eq!(hit.size, bytes.len() as u64);
        assert_eq!(hit.sha256, hash);
        assert!(find_cached_installer(&file, &hash, None).is_some());
        assert!(
            find_cached_installer(&file, &hash.to_ascii_uppercase(), Some(bytes.len() as u64))
                .is_some()
        );
        assert!(
            find_cached_installer(&file, &hex_sha256(b"other"), Some(bytes.len() as u64)).is_none()
        );
        assert!(find_cached_installer(&file, &hash, Some(bytes.len() as u64 + 1)).is_none());
        assert!(find_cached_installer(&file, "", Some(bytes.len() as u64)).is_none());
        assert!(find_cached_installer(&dir.join("missing.exe"), &hash, None).is_none());
        assert!(find_cached_installer(&dir, &hash, None).is_none());

        // 符号链接即使指向内容正确的文件也不能作为缓存命中。
        let link = dir.join("linked.exe");
        if try_symlink_file(&file, &link) {
            assert!(find_cached_installer(&link, &hash, Some(bytes.len() as u64)).is_none());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn validate_installed_path_enforces_installer_dir_boundary() {
        let root = temp_test_dir("installer-path");
        let installer_dir = root.join("installer-updates");
        fs::create_dir_all(&installer_dir).unwrap();
        let valid = installer_dir.join("ClawPanel_1.0.2_x64-setup.exe");
        fs::write(&valid, b"installer").unwrap();

        let canonical = validate_installed_path(valid.to_str().unwrap(), &installer_dir).unwrap();
        assert_eq!(canonical, fs::canonicalize(&valid).unwrap());

        let outside = root.join("outside.exe");
        fs::write(&outside, b"outside").unwrap();
        assert!(validate_installed_path(outside.to_str().unwrap(), &installer_dir).is_err());
        let traversal = installer_dir.join("..").join("outside.exe");
        assert!(validate_installed_path(traversal.to_str().unwrap(), &installer_dir).is_err());

        let wrong_extension = installer_dir.join("ClawPanel.ps1");
        fs::write(&wrong_extension, b"script").unwrap();
        assert!(
            validate_installed_path(wrong_extension.to_str().unwrap(), &installer_dir).is_err()
        );

        let directory = installer_dir.join("folder.exe");
        fs::create_dir_all(&directory).unwrap();
        assert!(validate_installed_path(directory.to_str().unwrap(), &installer_dir).is_err());

        let link = installer_dir.join("linked.exe");
        if try_symlink_file(&valid, &link) {
            assert!(validate_installed_path(link.to_str().unwrap(), &installer_dir).is_err());
        }
        let outside_link = installer_dir.join("outside-link.exe");
        if try_symlink_file(&outside, &outside_link) {
            assert!(
                validate_installed_path(outside_link.to_str().unwrap(), &installer_dir).is_err()
            );
        }
        let symlink_dir = root.join("installer-link");
        if try_symlink_dir(&installer_dir, &symlink_dir) {
            assert!(validate_installed_path(valid.to_str().unwrap(), &symlink_dir).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn installer_download_generation_supersedes_previous_and_cancel_targets_current() {
        let first = begin_installer_download();
        let first_guard = InstallerDownloadGuard::new(first);
        assert_eq!(installer_download_stop_reason(first), None);
        assert!(request_cancel_installer_download());
        assert_eq!(
            installer_download_stop_reason(first),
            Some(InstallerDownloadStop::Cancelled)
        );

        let second = begin_installer_download();
        assert_ne!(first, second);
        assert_eq!(
            installer_download_stop_reason(first),
            Some(InstallerDownloadStop::Superseded)
        );
        assert_eq!(installer_download_stop_reason(second), None);
        assert!(request_cancel_installer_download());
        assert_eq!(
            installer_download_stop_reason(second),
            Some(InstallerDownloadStop::Cancelled)
        );

        let second_guard = InstallerDownloadGuard::new(second);
        drop(second_guard);
        assert!(!request_cancel_installer_download());
        drop(first_guard);
    }
}
